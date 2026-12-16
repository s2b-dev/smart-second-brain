import type { BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { Notice, normalizePath, TFile, type WorkspaceLeaf } from "obsidian";
import { installObsidianFetch } from "../lib/obsidianFetch";
import { invalidateProviderState } from "../lib/query";
import type SecondBrainPlugin from "../main";
import type { ChatModel } from "../stores/chatTimeline";
import { getData } from "../stores/dataStore.svelte";
import { getPendingChangesStore } from "../stores/pendingChangesStore.svelte";
import { BUILT_IN_TOOL_IDS, type BuiltInToolId, type AgentConfig, type SkillMetadata } from "../types/plugin";
import { hydrateChatModel } from "../lib/modelMetadataNormalizer";
import { fetchOllamaModelsInfo } from "../providers/ollamaModels";
import { hasLmStudioModels } from "../providers/lmstudioModels";
import { clampLmStudioContextWindows, withinDeadline } from "./lmStudioContextWindow";
import { SystemPromptModal } from "../components/modal/SystemPromptModal";
import {
	extractCapabilities as extractOpenRouterCapabilities,
	fetchOpenRouterModels,
} from "../providers/openrouterModels";
import type { VisibleNoteRef } from "../hooks/useVisibleNotes.svelte";
import type { SelectionRef } from "../hooks/useSelection.svelte";
import type { GraphNoteRef } from "../stores/chatTimeline";

import { ProviderRegistry } from "../providers/registry";
import {
	ProviderAuthError,
	ProviderEndpointError,
	ProviderNotFoundError,
	ProviderRegistryError,
	type AuthObject,
	getProviderDefinition,
} from "../providers/index";
import type { ChatAttachment, ReviewStatusRef } from "../types/shared";
import { gzipString, toArrayBuffer } from "../utils/gzip";
import { Logger } from "../utils/logging";
import { agentDefinitionPath, memoriesDir } from "../utils/agentPaths";
import { isAgentFilePath } from "../utils/fileFiltering";
import { chatLeavesByRecency, findChatLeafShowing, pickChatLeaf, recordFocusedChat } from "../utils/chatLocation";
import {
	editProviderAction,
	openNoteAction,
	selectChatModelAction,
	settingsAction,
	showActionNotice,
} from "../utils/actionNotice";
import { StartupProfiler } from "../utils/startupProfiler";
import {
	Agent,
	supportsNativePdf,
	type AgentStreamChunk,
	type CheckpointHistoryItem,
	type ChooseModelParams,
	type ResolvedRun,
	type SubAgentSpec,
	type ThreadHistory,
} from "./Agent";
import { ObsidianChatManager } from "./ObsidianChatManager";
import type { ThreadSnapshot } from "./memory/ThreadStore";
import {
	DEFAULT_AGENT_PROMPT,
	MEMORY_FOLDER_PLACEHOLDER,
	NO_WRITE_TOOLS_GUARD,
	currentDateValue,
	localIsoDate,
	substitutePromptPlaceholders,
	usesVaultOverview,
} from "./prompts";
import {
	type MemoryIndexEntry,
	collectMemoryIndex,
	memoryAlwaysBudget,
	renderMemoryIndex,
	selectAlwaysLoaded,
} from "./memoryNotes";
import { type VaultOverviewText, collectVaultOverview, renderVaultOverview } from "./vaultOverview";
import { collectVaultSettings, redactVaultSettings, renderVaultSettings, windowMomentFormatter } from "./vaultSettings";
import { fingerprint } from "../utils/shippedDefaults";
import { getBundledSkill } from "../skills/defaults";
import { extractErrorMessage } from "../utils/errorMessage";
import { LangSmithTelemetry, type Telemetry } from "./telemetry";
import type { InterruptResponse } from "./toolInterrupts";
import { createAskQuestionTool } from "./tools/askQuestion";
import { createExecuteJavaScriptTool } from "./tools/executeJavaScript";
import { createPluginApiExecTool } from "./tools/executePluginApi";
import { createFetchUrlTool } from "./tools/fetchUrl";
import { createGetAllTagsTool } from "./tools/getAllTags";
import { createWebSearchTool } from "./tools/webSearch";
import { createGetPropertiesTool } from "./tools/getProperties";
import { createGrepNotesTool } from "./tools/grepNotes";
import { createLoadSkillTool } from "./tools/loadSkill";
import { createWriteTodosTool } from "./tools/writeTodos";
import { ALWAYS_ATTACHED_TOOL_IDS } from "./tools/builtInToolDefaults";
import { createListDirectoryTool } from "./tools/listDirectory";
import { createManageNotesTool } from "./tools/manageNotes";
import { createManageSkillsTool } from "./tools/manageSkills";
import { createReadContentTool } from "./tools/readContent";
import { createSearchNotesTool } from "./tools/searchNotes";
import {
	CURATED_PLUGIN_INTEGRATIONS,
	type PluginIntegration,
	pluginExposesApi,
	isCommunityPluginEnabled,
	communityPluginDisplayName,
	communityPluginStatus,
	isInternalPluginEnabled,
	getPluginIcon,
	skillIcon,
	coreSkillRank,
	toExecToolId,
	toRuntimeToolName,
} from "./integrations/pluginIntegrations";

import { getRegistry } from "../providers/registry";
import { ensureProviderRegistered } from "../providers/registrySync";
import { DEFAULT_CHAT_TITLE, FAILED_CHAT_TITLE } from "../utils/chatTitle";

import type { StructuredToolInterface } from "@langchain/core/tools";
import { t } from "../i18n";

const URL_REGEX = /https?:\/\/[^\s]+/g;
const LANGCHAIN_TROUBLESHOOT_REGEX = /\n*Troubleshooting URL: https:\/\/docs\.langchain\.com\S*/g;

/** Create a DocumentFragment with clickable links for any URLs in the text. */
function createNoticeFragment(text: string): DocumentFragment {
	const cleaned = text.replace(LANGCHAIN_TROUBLESHOOT_REGEX, "").trim();
	const frag = createFragment();
	let lastIndex = 0;
	for (const match of cleaned.matchAll(URL_REGEX)) {
		const url = match[0];
		const index = match.index;
		if (index > lastIndex) frag.appendText(cleaned.slice(lastIndex, index));
		const link = frag.createEl("a", { text: url, href: url });
		link.setAttr("target", "_blank");
		lastIndex = index + url.length;
	}
	if (lastIndex < cleaned.length) frag.appendText(cleaned.slice(lastIndex));
	return frag;
}

/** Result of provider authentication validation */
export type AuthValidationResult = { success: true } | { success: false; message: string };

/**
 * Chunk type yielded by AgentManager generator methods.
 * Derived from the canonical AgentStreamChunk to stay in sync automatically.
 */
export type AgentManagerStreamChunk =
	| { type: "token"; token: string; aiMessageId?: string }
	| Pick<
			Extract<AgentStreamChunk, { type: "tool_pending" }>,
			"type" | "toolCallId" | "toolName" | "preamble" | "aiMessageId" | "subAgentName" | "parentToolCallId"
	  >
	| Pick<
			Extract<AgentStreamChunk, { type: "tool_start" }>,
			| "type"
			| "toolCallId"
			| "toolName"
			| "input"
			| "preamble"
			| "aiMessageId"
			| "subAgentName"
			| "parentToolCallId"
	  >
	| Pick<
			Extract<AgentStreamChunk, { type: "tool_end" }>,
			"type" | "toolCallId" | "toolName" | "output" | "aiMessageId" | "subAgentName" | "parentToolCallId"
	  >
	| Pick<Extract<AgentStreamChunk, { type: "checkpoint_message" }>, "type" | "message">
	| { type: "result"; result: unknown };

const resolvedVisionSupportCache = new Map<string, boolean>();
const inflightVisionSupportRequests = new Map<string, Promise<boolean | undefined>>();

function getVisionSupportCacheKey(providerId: string, modelId: string): string {
	return `${providerId}::${modelId}`;
}

function persistResolvedVisionSupport(model: ChatModel, supportsVision: boolean): void {
	const data = getData();
	const selectedAgent = data.getSelectedAgent();
	const selectedModel = selectedAgent.chatModel;

	if (
		selectedModel?.provider === model.provider &&
		selectedModel.model === model.model &&
		selectedModel.modelConfig.supportsVision === undefined
	) {
		data.updateAgent(selectedAgent.id, {
			chatModel: {
				...selectedModel,
				modelConfig: {
					...selectedModel.modelConfig,
					supportsVision,
				},
			},
		});
	}
}

/**
 * The query's result, or undefined as soon as the turn is cancelled. Lets Stop end a turn still
 * waiting on a provider lookup; the lookup itself carries on and caches its answer for later.
 */
function untilAborted<T>(query: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
	if (!signal) return query;
	if (signal.aborted) return Promise.resolve(undefined);
	return new Promise((resolve, reject) => {
		const onAbort = () => resolve(undefined);
		signal.addEventListener("abort", onAbort, { once: true });
		query.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/**
 * Maps the UI ChatModel type to papa-ts ChooseModelParams.
 * Enriches supportsVision from what the model's provider reports. When it reports nothing,
 * this run treats the model as text-only and nothing is persisted, so the answer can still
 * arrive later or come from the user (the Agent editor's image-input toggle).
 */
async function toChooseModelParams(model: ChatModel, signal?: AbortSignal): Promise<ChooseModelParams> {
	const options = { ...model.modelConfig };
	const cacheKey = getVisionSupportCacheKey(model.provider, model.model);

	if (options.supportsVision !== undefined) {
		resolvedVisionSupportCache.set(cacheKey, options.supportsVision);
	}

	// If supportsVision is not explicitly set, resolve it from provider APIs
	if (options.supportsVision === undefined) {
		try {
			const resolvedSupportsVision = await untilAborted(
				resolveVisionSupportCached(model.provider, model.model),
				signal,
			);
			options.supportsVision = resolvedSupportsVision ?? false;
			// Persist resolved capability via store update helper (avoid mutating model reference directly).
			if (resolvedSupportsVision !== undefined) persistResolvedVisionSupport(model, resolvedSupportsVision);
		} catch {
			// Non-critical: default to false if all lookups fail
		}
	}

	return {
		provider: model.provider,
		chatModel: model.model,
		options,
	};
}

function resolveSummarizationChatModel(chatModel: ChatModel, summarizationModel: ChatModel | null): ChatModel {
	return summarizationModel ?? withoutReasoningEffort(chatModel);
}

function resolveTitleChatModel(chatModel: ChatModel, titleModel: ChatModel | null): ChatModel {
	return titleModel ?? withoutReasoningEffort(chatModel);
}

/**
 * When summarization or titling falls back to the chat model, it runs at the provider's
 * default effort: the user raised the effort for answering, and a "High" title would
 * only make every new chat slower to name.
 */
function withoutReasoningEffort(model: ChatModel): ChatModel {
	if (model.modelConfig?.reasoningEffort === undefined) return model;
	const { reasoningEffort: _, ...modelConfig } = model.modelConfig;
	return { ...model, modelConfig };
}

async function resolveVisionSupportCached(providerId: string, modelId: string): Promise<boolean | undefined> {
	const cacheKey = getVisionSupportCacheKey(providerId, modelId);

	const cached = resolvedVisionSupportCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	const inflight = inflightVisionSupportRequests.get(cacheKey);
	if (inflight) {
		return inflight;
	}

	const request = resolveVisionSupport(providerId, modelId)
		.then((supportsVision) => {
			if (supportsVision !== undefined) resolvedVisionSupportCache.set(cacheKey, supportsVision);
			return supportsVision;
		})
		.finally(() => {
			inflightVisionSupportRequests.delete(cacheKey);
		});

	inflightVisionSupportRequests.set(cacheKey, request);
	return request;
}

/**
 * Resolves vision support from what the model's provider reports: Ollama's /api/show and
 * OpenRouter's catalogue are fetched here; everything else (Anthropic, ChatGPT sign-in,
 * Hugging Face, OpenAI-compatible endpoints) comes from the caches model discovery fills.
 * Undefined when the provider doesn't say.
 */
async function resolveVisionSupport(providerId: string, modelId: string): Promise<boolean | undefined> {
	const data = getData();
	// 1. Ollama: use /api/show capabilities (cached)
	if (providerId === "ollama") {
		const auth = data.getResolvedAuthState("ollama");
		if (auth?.baseUrl) {
			const models = await fetchOllamaModelsInfo(auth.baseUrl, [modelId]);
			const info = models.get(modelId);
			if (info) return info.supportsVision;
		}
	}

	// LM Studio: discovery fills the cache step 3 reads; run it if this session hasn't yet. Bounded
	// like the context-window check, so a stalled server leaves vision unknown instead of holding the turn.
	if (data.getProviderTemplateId(providerId) === "lmstudio" && !hasLmStudioModels(providerId)) {
		const auth = data.getResolvedAuthState(providerId);
		const discovery = auth && getProviderDefinition(providerId, data.getAllProviderMeta())?.discoverModels(auth);
		if (discovery) await withinDeadline(discovery);
	}

	// 2. OpenRouter: derive vision from architecture.input_modalities (cached)
	if (providerId === "openrouter") {
		const models = await fetchOpenRouterModels();
		if (models) {
			const info = models.get(modelId);
			if (info) return extractOpenRouterCapabilities(info).supportsVision;
		}
	}

	// 3. The per-instance catalogues discovery filled.
	return hydrateChatModel(providerId, modelId, { templateId: data.getProviderTemplateId(providerId) }).capabilities
		.vision;
}

export class AgentManager {
	private readonly plugin: SecondBrainPlugin;
	private agent: Agent | null = null;
	private deferredSetup: Promise<void> | null = null;
	/**
	 * In-flight `initialize()` run, if any. `ensureAgent()` (lazy init on first
	 * chat open) and the deferred `initialize()` in main.ts's `onLayoutReady` can
	 * fire concurrently on a cold start; without this guard both would run the
	 * full teardown-and-rebuild (`this.agent = null` + `registry.clear()`)
	 * interleaved, clobbering each other and possibly leaving a half-configured
	 * agent. Concurrent callers share this promise instead. */
	private initPromise: Promise<void> | null = null;
	/** Long-lived ref-counted global-fetch patch for MCP tool transport, held for
	 * the manager's lifetime and released in cleanup(). */
	private mcpFetchPatch: { release: () => void } | null = null;
	/** MCP tools memoized per agent id (network handshake — see ensureMCPToolsForAgent). */
	private readonly mcpToolsByAgent = new Map<string, StructuredToolInterface[]>();
	/** In-flight MCP handshake promises — deduplicates concurrent callers for the same agent. */
	private readonly mcpToolsInflight = new Map<string, Promise<StructuredToolInterface[]>>();
	/** Callbacks to invoke once after the next `initialize()` completes. Used to
	 *  reload chat sessions that opened before the deferred init finished. */
	private postInitCallbacks: Array<() => void> = [];
	private readonly chatManager: ObsidianChatManager;

	private sanitizeThreadFileName(threadId: string): string {
		return threadId
			.replace(/[<>:"/\\|?*]/g, "-")
			.replace(/\s+/g, " ")
			.trim()
			.substring(0, 100);
	}

	private normalizeThreadId(threadId: string): string {
		const normalized = normalizePath(threadId.trim() || "default-thread");
		if (normalized.endsWith(".chat")) {
			return normalized;
		}

		const fileName = `${this.sanitizeThreadFileName(normalized) || "default-thread"}.chat`;
		return normalizePath(`${getData().targetFolder}/${fileName}`);
	}

	constructor(plugin: SecondBrainPlugin) {
		this.plugin = plugin;
		this.chatManager = new ObsidianChatManager(plugin);
	}

	/** Get the singleton registry instance */
	private get registry(): ProviderRegistry {
		return getRegistry();
	}

	/**
	 * Check if an Obsidian plugin is installed (may or may not be enabled).
	 */
	isPluginInstalled(pluginId: string): boolean {
		// @ts-ignore - Obsidian plugin API
		// manifests contains all installed plugins, plugins only contains enabled ones
		return Boolean(this.plugin.app.plugins?.manifests?.[pluginId]);
	}

	/**
	 * Check if an Obsidian community plugin is enabled (installed and active).
	 */
	isPluginEnabled(pluginId: string): boolean {
		return isCommunityPluginEnabled(this.plugin.app, pluginId);
	}

	/**
	 * Check if an Obsidian core (internal) plugin is enabled.
	 * @param pluginId - Core plugin ID (e.g., "canvas", "bases")
	 */
	isInternalPluginEnabled(pluginId: string): boolean {
		return isInternalPluginEnabled(this.plugin.app, pluginId);
	}

	/**
	 * Get list of enabled plugins from the supported skills.
	 */
	getEnabledPluginIds(): string[] {
		const pluginData = getData();
		const selectedAgent = pluginData.getSelectedAgent();
		return Object.keys(selectedAgent.skills)
			.filter((id) => selectedAgent.skills[id]?.enabled)
			.filter((id) => this.isPluginEnabled(id));
	}

	/**
	 * Assembles the full system prompt from base prompt + enabled skills.
	 * Uses the currently selected agent's configuration.
	 * Only includes skills for plugins that are both enabled AND installed.
	 */
	/**
	 * The memory index rendered by the last {@link assembleSystemPrompt}. Memory is global, so
	 * the same text serves every agent; subagent specs are resolved synchronously right after
	 * the parent's assembly (see `resolveSubAgentSpecs`) and reuse it rather than collecting
	 * again.
	 */
	private memoryIndexSnapshot = "";

	/**
	 * The memory entries collected by the last {@link assembleSystemPrompt}. Subagents run on
	 * their own model, so `resolveSubAgentSpecs` re-renders the index from these against each
	 * child's context window instead of reusing the parent's rendering.
	 */
	private memoryEntriesSnapshot: MemoryIndexEntry[] = [];

	/**
	 * Always-loaded memory notes the last notice was about, so the user hears once that a note
	 * was too large for the model, not on every assembly. Reset when every note fits again.
	 */
	private omittedMemoryNoticeSignature = "";

	/**
	 * The vault overview substituted for the `# Vault` placeholders, as the agent's provider may
	 * see it: files private for that provider are left out, exactly as the read tools leave them
	 * out. Read from the metadata cache, so it is cheap enough to build per assembly. Bodies that
	 * carry none of the placeholders skip the scan.
	 */
	private buildVaultOverview(agentCfg: AgentConfig, body: string): VaultOverviewText & { vaultSettings: string } {
		if (!usesVaultOverview(body)) return { vaultSettings: "", folders: "", tags: "", properties: "" };
		const data = getData();
		const store = getPendingChangesStore();
		const provider = agentCfg.chatModel?.provider;
		const isPrivate = provider && !data.isProviderTrusted(provider) ? data.privacyPredicate() : () => false;
		const overviewData = collectVaultOverview(this.plugin.app, {
			isExcluded: (path) => isAgentFilePath(path) || !store.isPathAllowed(path),
			isPrivate,
		});
		// The configured folders and files are names too: a folder is hidden only when it holds
		// private files and none this model can see. A missing or empty folder has nothing private
		// to reveal, and is just where the first note should go.
		const visibleFolders = new Set(overviewData.folders);
		const isFolderVisible = (folder: string) => {
			if (visibleFolders.has(folder)) return true;
			const prefix = `${normalizePath(folder)}/`;
			return !this.plugin.app.vault
				.getFiles()
				.some((file) => file.path.startsWith(prefix) && isPrivate(file.path));
		};
		const vaultSettings = renderVaultSettings(
			redactVaultSettings(collectVaultSettings(this.plugin.app, windowMomentFormatter()), {
				isFolderVisible,
				isPrivate,
			}),
		);
		return { vaultSettings, ...renderVaultOverview(overviewData) };
	}

	/**
	 * Tell the user when always-loaded memory notes were too large to load for this agent's model.
	 * The model still sees them listed and reads them on demand; the notice is for the user, who
	 * otherwise has no way to learn why the agent seems to have forgotten a note.
	 */
	private noticeOmittedMemory(omittedPaths: string[], contextWindow: number | undefined): void {
		const signature = omittedPaths.join("\n");
		if (signature === this.omittedMemoryNoticeSignature) return;
		this.omittedMemoryNoticeSignature = signature;
		if (omittedPaths.length === 0) return;
		const names = omittedPaths.map((path) => path.split("/").pop()?.replace(/\.md$/i, "") ?? path).join(", ");
		const window = contextWindow
			? ` ${t("plugin.agent.memory_window", { k: Math.round(contextWindow / 1000) })}`
			: "";
		showActionNotice(
			t("plugin.agent.memory_too_large", { count: omittedPaths.length, window, names }),
			openNoteAction(omittedPaths[0], t("plugin.actions.open_note")),
			15000,
		);
	}

	async assembleSystemPrompt(agent?: AgentConfig): Promise<string> {
		const pluginData = getData();
		const selectedAgent = agent ?? pluginData.getSelectedAgent();

		// The agent's AGENT.md body IS the prompt: base instructions, the `# Current Date`
		// section and the `# Memory` section all live in that one editable note. Only the
		// irreducibly dynamic parts are appended below (skills, and the no-write-tools guard).
		const body = this.plugin.promptFilesService?.getAgentPrompt(selectedAgent.id) ?? DEFAULT_AGENT_PROMPT;

		const memoryFolder = normalizePath(memoriesDir());

		// The memory index is read fresh on every assembly (metadata cache only, no disk) —
		// unconditionally, not just when this body carries the placeholder: memory is global,
		// and a referenced subagent whose note still has its `# Memory` section reuses this
		// snapshot even when the parent opted out. It needs no cache-key term: any change under
		// the agent folder — memory notes included — invalidates every cached runnable (see the
		// vault watcher in main.ts), so the next turn re-assembles and the model sees the note
		// it just wrote.
		//
		// Always-loaded notes go in whole; the only limit is a share of this agent's context
		// window (see memoryNotes.memoryAlwaysBudget), so a small local model is not swamped.
		const memoryEntries = await collectMemoryIndex(this.plugin.app, memoryFolder);
		this.memoryEntriesSnapshot = memoryEntries;
		const contextWindow = selectedAgent.chatModel?.modelConfig?.contextWindow;
		const alwaysBudget = memoryAlwaysBudget(contextWindow);
		this.memoryIndexSnapshot = renderMemoryIndex(memoryEntries, alwaysBudget);
		if (body.includes(MEMORY_FOLDER_PLACEHOLDER)) {
			const { omitted } = selectAlwaysLoaded(memoryEntries, alwaysBudget);
			this.noticeOmittedMemory(
				omitted.map((entry) => entry.path),
				contextWindow,
			);
		}

		const vault = this.buildVaultOverview(selectedAgent, body);

		// The model has no reliable notion of "now", and the memory folder is user-configurable;
		// both are written into the note as placeholders and substituted here, so nothing stale
		// is ever baked into stored text. The runnable cache key carries the same local date (see
		// buildRunnableCacheKey), so a cached runnable is rebuilt at most once per day.
		let prompt = substitutePromptPlaceholders(body, {
			memoryFolder,
			date: currentDateValue(),
			memoryIndex: this.memoryIndexSnapshot,
			vaultSettings: vault.vaultSettings,
			vaultFolders: vault.folders,
			vaultTags: vault.tags,
			vaultProperties: vault.properties,
		});

		// Best-effort ensure the memory folder exists so list_directory has somewhere to look
		// before the first memory is written. Only for agents that actually reference it — the
		// placeholder is the signal that this agent's prompt still has its `# Memory` section
		// (deleting that section is how a user opts out of memory).
		if (body.includes(MEMORY_FOLDER_PLACEHOLDER)) {
			try {
				if (!this.plugin.app.vault.getFolderByPath(memoryFolder)) {
					void this.plugin.app.vault.createFolder(memoryFolder).catch(() => {});
				}
			} catch {
				// ignore — folder is created on first write anyway
			}
		}

		// Must test actual binding, not just the per-tool toggle: `manage_notes` also needs an
		// enabled skill to attach it.
		const hasWriteTools = this.isToolBound(selectedAgent, "manage_notes");

		// Note: tool how-to and skill guidance are no longer injected eagerly here.
		// Every former capability is now a core *skill* (a SKILL.md with tools attached via
		// `allowed-tools`); its guidance is the skill body, advertised by description in
		// the `# Skills` section below and loaded on demand via `load_skill`. Anything that
		// must always be in front of the model belongs in the skill's description.

		// Honesty guard when no write tool is enabled (the write policy otherwise lives
		// inside the "manage-notes" core skill's body, loaded on demand).
		if (!hasWriteTools) {
			prompt += NO_WRITE_TOOLS_GUARD;
		}

		// Note: per-plugin code-exec integrations need no prompt block here — each enabled
		// `exec_<plugin>` tool already carries its usage guidance in the tool description
		// (see createPluginApiExecTool), and the linked skill is advertised in `# Skills`
		// with its api shape in the skill body, loaded on demand via `load_skill`.

		const skillsService = this.plugin.skillsService;
		if (!skillsService?.isDiscovered()) {
			return prompt;
		}

		// Build enable state from agent's skill configuration
		// Skills default to enabled unless explicitly disabled by the agent
		const agentSkills = selectedAgent.skills;
		const enableState: Record<string, boolean> = {};
		for (const [name, meta] of skillsService.getCachedSkills()) {
			// Check agent's skill settings, default to enabled if not specified. A skill
			// whose declared tools are ALL vetoed by the per-tool overrides is also hidden:
			// advertising it (e.g. manage-skills while the manage_skills tool is disabled)
			// teaches the model to call a tool that was never bound.
			enableState[name] = (agentSkills[name]?.enabled ?? true) && this.skillHasUsableTools(selectedAgent, meta);
		}

		// Add available skills context XML (for skill discovery via load_skill tool).
		// Gate on plugin availability so skills for not-enabled plugins aren't advertised.
		const contextXml = skillsService.generateContextXml(
			enableState,
			(id) => this.isPluginEnabled(id),
			(id) => this.isInternalPluginEnabled(id),
		);
		if (contextXml) {
			prompt +=
				"\n\n# Skills\nThe following available_skills section lists skills that can help you with specific tasks. Skills carry the user's conventions and verified procedures for a kind of task, so load a skill with the `load_skill` tool whenever one matches or partly matches what you are doing, even for tasks you already know how to do. Load each skill once per conversation: if its instructions are still in this conversation from an earlier `load_skill` call, they still apply, so do not load it again. Do not load skills that are unrelated to the task.";
			// Only when the tool is actually bound: teaching the model to revise skills with a
			// tool it cannot call would just produce failed calls.
			if (this.isToolBound(selectedAgent, "manage_skills")) {
				prompt +=
					" If a skill you loaded was missing a step, wrong, or outdated, revise it with `manage_skills` before you finish, so the next run does not repeat the discovery.";
			}
			prompt += `\n\n${contextXml}`;
		}

		Logger.log(`[AgentManager] Final system prompt length: ${prompt.length} chars`);
		return prompt;
	}

	/**
	 * Invalidates cached runnables after a change to a global prompt input
	 * (e.g. loaded/unloaded skills). The system prompt is reassembled per-agent
	 * at stream time, so this only needs to drop stale cached runnables; also
	 * clears per-agent MCP tool caches so they are re-fetched next run.
	 */
	invalidateSystemPromptCaches(): void {
		this.mcpToolsByAgent.clear();
		this.mcpToolsInflight.clear();
		this.agent?.invalidateAllRunnables();
	}

	/**
	 * Two-way diff (yours vs the current default) over the agent's AGENT.md body, with reset
	 * and a link to the note for merging by hand.
	 * Lives here rather than only in AgentEditorModal so the stale-guidance notice can open it
	 * directly from the chat recommendations surface.
	 */
	openSystemPromptDiff(agentId: string): void {
		const pluginData = getData();
		const agent = pluginData.agents[agentId];
		if (!agent) return;
		const promptFiles = this.plugin.promptFilesService;
		new SystemPromptModal(
			this.plugin,
			{
				getPrompt: () => promptFiles?.getAgentPrompt(agentId) ?? DEFAULT_AGENT_PROMPT,
				// The factory default this agent's AGENT.md body was written from.
				defaultPrompt: DEFAULT_AGENT_PROMPT,
				notePath: agentDefinitionPath(agentId),
				// The modal closes synchronously after "Use default", so a rejected write would
				// read as a success (and leave an unhandled rejection) — say so rather than
				// letting the user believe it landed. Same contract as `openSkillDiff`.
				setPrompt: (prompt: string) => {
					void promptFiles
						?.writeAgentPrompt(agentId, prompt)
						.then(() => {
							this.invalidateSystemPromptCaches();
						})
						.catch((error) => {
							Logger.error(`Failed to save the system prompt for ${agent.name}:`, error);
							// The link shows what is actually on disk.
							showActionNotice(
								t("plugin.agent.save_prompt_failed", { error: extractErrorMessage(error) }),
								openNoteAction(agentDefinitionPath(agentId), t("plugin.agent.open_agent_note")),
							);
						});
				},
			},
			{ title: t("plugin.agent.prompt_modal_title", { name: agent.name }) },
		).open();
	}

	/**
	 * Diff a bundled skill's on-disk body against the version we currently ship, so a user
	 * whose customization blocked the auto-update can see what moved and merge it by hand in
	 * the note (or replace it with the default).
	 *
	 * The prompt surfaces get this from their factory constants; a skill's "default" is the
	 * bundled `SKILL.md` content, which is available at runtime for exactly this reason.
	 * "Use default" writes the file back and re-discovers, so the body reaches the next agent
	 * run without a reload. Returns false when the skill isn't bundled (user-created
	 * skills have no shipped default to diff against) so the caller can fall back to just
	 * opening the note.
	 */
	async openSkillDiff(skillName: string): Promise<boolean> {
		const bundled = getBundledSkill(skillName);
		const skills = this.plugin.skillsService;
		if (!bundled || !skills) return false;

		let current: string;
		try {
			current = await skills.readSkillFile(skillName);
		} catch (error) {
			Logger.error(`Could not read skill ${skillName} for diff:`, error);
			return false;
		}

		new SystemPromptModal(
			this.plugin,
			{
				getPrompt: () => current,
				// The shipped body this skill was seeded from. Without it the modal falls back
				// to DEFAULT_AGENT_PROMPT and diffs the skill against the *agent* system prompt
				// — two unrelated documents, so the whole pane highlights and "Use default"
				// would overwrite the skill with the base prompt.
				defaultPrompt: bundled.content,
				notePath: `${skills.getSkillsDir()}/${skillName}/SKILL.md`,
				// The modal closes synchronously after "Use default", so a rejected write would
				// otherwise read as a success (and leave an unhandled rejection) — say so
				// explicitly rather than letting the user believe it landed.
				setPrompt: (text: string) => {
					void skills
						.writeSkillFile(skillName, text)
						.then(() => {
							this.invalidateSystemPromptCaches();
						})
						.catch((error) => {
							Logger.error(`Failed to save skill ${skillName}:`, error);
							showActionNotice(
								t("plugin.agent.save_skill_failed", {
									skill: skillName,
									error: extractErrorMessage(error),
								}),
								openNoteAction(
									`${skills.getSkillsDir()}/${skillName}/SKILL.md`,
									t("plugin.agent.open_skill_note"),
								),
							);
						});
				},
			},
			{ title: t("plugin.agent.skill_modal_title", { skill: skillName }) },
		).open();
		return true;
	}

	/**
	 * Get available models for a provider by discovering them from the API.
	 * @returns Array of available chat model names
	 */
	async getAvailableModels(providerId: string): Promise<string[]> {
		try {
			if (!providerId) return [];

			const pluginData = getData();
			const providerDef = getProviderDefinition(providerId, pluginData.getAllProviderMeta());

			if (providerDef) {
				const resolvedAuth = pluginData.getResolvedAuthState(providerId);
				if (!resolvedAuth) {
					return [];
				}

				try {
					const discovered = await providerDef.discoverModels(resolvedAuth);
					return discovered;
				} catch (error) {
					Logger.warn(`Model discovery failed for ${providerId}:`, error);
					return [];
				}
			}

			return [];
		} catch (error) {
			Logger.error("Error fetching available models", error);
			return [];
		}
	}

	/**
	 * Registers a provider on the registry with its auth state.
	 */
	private registerProvider(providerId: string, auth: AuthObject): void {
		const pluginData = getData();
		const providerDef = getProviderDefinition(providerId, pluginData.getAllProviderMeta());

		if (!providerDef) {
			throw new Error(`Unknown provider: ${providerId}`);
		}
		this.registry.register(providerId, providerDef, auth);
	}

	private buildRunMetadata(agentId: string, agentName: string, chatModel: ChatModel): Record<string, unknown> {
		return {
			agent_id: agentId,
			agent_name: agentName,
			model_provider: chatModel.provider,
			model: chatModel.model,
		};
	}

	/**
	 * Validates provider authentication using the new provider ID system.
	 *
	 * @param providerId - The provider ID (e.g., "openai", "anthropic", "ollama")
	 * @param auth - The runtime auth state with resolved secrets
	 * @returns AuthValidationResult indicating success or failure
	 */
	async validateProviderAuth(providerId: string, auth: AuthObject): Promise<AuthValidationResult> {
		const pluginData = getData();
		const providerDef = getProviderDefinition(providerId, pluginData.getAllProviderMeta());

		if (!providerDef) {
			return { success: false, message: t("plugin.provider_auth.unknown_provider", { provider: providerId }) };
		}

		try {
			const validationResult = await providerDef.validateAuth(auth);

			if (!validationResult.valid) {
				return { success: false, message: validationResult.error };
			}

			return { success: true };
		} catch (error) {
			if (error instanceof ProviderAuthError) {
				return { success: false, message: t("plugin.provider_auth.invalid_api_key") };
			}
			if (error instanceof ProviderEndpointError) {
				return { success: false, message: t("plugin.provider_auth.invalid_endpoint") };
			}
			if (error instanceof ProviderRegistryError) {
				return { success: false, message: error.message };
			}
			if (error instanceof Error) {
				return { success: false, message: error.message };
			}
			return { success: false, message: t("plugin.provider_auth.configuration_failed") };
		}
	}

	private configureTelemetry(): Telemetry | undefined {
		const data = getData();
		if (data.enableLangSmith && data.langSmithApiKey) {
			try {
				const telemetry = new LangSmithTelemetry({
					projectName: data.langSmithProject || "obsidian-agent",
					apiKey: data.langSmithApiKey,
					endpoint: data.langSmithEndpoint || "https://api.smith.langchain.com",
					flushOnComplete: true,
				});
				Logger.info("LangSmith telemetry enabled");
				return telemetry;
			} catch (e) {
				Logger.error("Failed to initialize LangSmith telemetry", e);
			}
		}
		return undefined;
	}

	/**
	 * Returns the chat model as a processor candidate if it supports the requested capability.
	 * For "image": requires vision support. For "pdf": requires vision + native PDF provider.
	 */
	private autoProcessorFromChatModel(chatModel: ChatModel | null, kind: "image" | "pdf"): ChatModel | null {
		if (!chatModel?.modelConfig?.supportsVision) return null;
		if (kind === "pdf" && !supportsNativePdf(chatModel.provider)) return null;
		return chatModel;
	}

	/**
	 * Assembles the full tool set for an agent config — its built-in tools plus any
	 * MCP tools (cached per agent so we don't re-handshake on every run). Used by
	 * `prepareAgentForStream` to build the per-run tool list handed to `resolveRun`.
	 */
	private async assembleToolsForAgent(agentCfg: AgentConfig): Promise<StructuredToolInterface[]> {
		const tools = this.buildToolsForAgent(agentCfg);
		const mcpTools = await this.ensureMCPToolsForAgent(agentCfg.id);
		return [...tools, ...mcpTools];
	}

	/**
	 * Loads (and memoizes) the MCP tools for a given agent. MCP handshakes are
	 * network round-trips, so the resolved tools are cached per agent id and only
	 * re-fetched after `invalidateAgentRunnable` clears the entry.
	 */
	private async ensureMCPToolsForAgent(agentId: string): Promise<StructuredToolInterface[]> {
		const cached = this.mcpToolsByAgent.get(agentId);
		if (cached) return cached;

		const inflight = this.mcpToolsInflight.get(agentId);
		if (inflight) return inflight;

		const data = getData();
		const mcpServers = data.getAgentMCPServersForClient(agentId);
		const promise = (async () => {
			const tools: StructuredToolInterface[] = [];
			// Only cache a SUCCESSFUL load. A transient handshake failure (server
			// down at warm-up) must NOT persist an empty tool set as success —
			// otherwise the agent runs the whole session with its MCP tools
			// silently missing and never retries. On failure we return the (empty)
			// tools for this run but leave the cache unset so the next call retries.
			const ok =
				!mcpServers || Object.keys(mcpServers).length === 0 || (await this.loadMCPTools(tools, mcpServers));
			if (ok) this.mcpToolsByAgent.set(agentId, tools);
			return tools;
		})();
		this.mcpToolsInflight.set(agentId, promise);
		try {
			return await promise;
		} finally {
			// Clear inflight on every path (success, empty result, or a future
			// throw) so a rejected promise can never poison the map.
			if (this.mcpToolsInflight.get(agentId) === promise) {
				this.mcpToolsInflight.delete(agentId);
			}
		}
	}

	/**
	 * The set of built-in tool ids an agent may use, derived from its *enabled* skills'
	 * `allowed-tools` frontmatter. A built-in tool is only bound if some enabled skill
	 * attaches it — this is what makes `allowed-tools` load-bearing (a "core skill" is a
	 * skill that carries tools). Unknown tool ids (not built-in) are ignored. The
	 * {@link ALWAYS_ATTACHED_TOOL_IDS} start out attached without a skill. `load_skill`
	 * is never attached this way — it is bound unconditionally when any skill exists.
	 */
	private attachedToolIds(agentCfg: AgentConfig): Set<BuiltInToolId> {
		const attached = new Set<BuiltInToolId>(ALWAYS_ATTACHED_TOOL_IDS);
		const cache = this.plugin.skillsService?.getCachedSkills();
		if (!cache) return attached;
		const builtIn = new Set<string>(BUILT_IN_TOOL_IDS);
		for (const [name, meta] of cache) {
			if (!(agentCfg.skills[name]?.enabled ?? true)) continue;
			const spec = meta.frontmatter.allowedTools;
			if (!spec) continue;
			for (const raw of spec.split(/\s+/)) {
				const id = raw.trim();
				if (!id) continue;
				if (builtIn.has(id)) attached.add(id as BuiltInToolId);
				else
					Logger.warn(`[AgentManager] Skill "${name}" lists unknown tool "${id}" in allowed-tools; ignoring`);
			}
		}
		return attached;
	}

	/**
	 * Whether an enabled skill can still do anything for this agent — the single predicate
	 * behind "advertise this skill" in the skills XML, `load_skill`, and the enabled-skill
	 * count. A skill that survives here but whose body calls a tool that was never bound
	 * teaches the model a capability it does not have.
	 *
	 * Two independent gates can strand a skill:
	 *
	 *  - **Per-tool overrides.** A skill declaring `allowed-tools` needs at least one of its
	 *    declared built-in tools to survive the `toolsConfig` veto (e.g. the manage-skills
	 *    core skill while the `manage_skills` tool is vetoed in the Tools modal).
	 *    Unknown (non-built-in) ids don't count as declared tools, matching `attachedToolIds`.
	 *  - **Plugin exec approval.** A skill linked to a plugin that exposes an `api` is backed
	 *    by that plugin's `exec_<plugin>` tool, which is gated *separately* by the per-agent
	 *    `pluginExecTools` approval — and the two can diverge: declining the privacy
	 *    confirmation in the editor leaves the skill enabled with exec approval off (see
	 *    `toggleSkill`). Such a skill is stranded whether or not it declares `allowed-tools`:
	 *    the curated integration skills (dataview, tasknotes) declare none at all, and their
	 *    bodies are entirely about calling `exec_<plugin>`.
	 */
	private skillHasUsableTools(agentCfg: AgentConfig, meta: SkillMetadata): boolean {
		// A plugin-linked skill whose exec tool exists but isn't approved has nothing to run.
		// Only applies when the plugin actually offers an exec tool — a linked plugin with no
		// public `api` backs a guidance-only skill, which stays useful on its own.
		if (meta.linkedPluginId && this.pluginOffersExecTool(meta.linkedPluginId)) {
			if (!(agentCfg.pluginExecTools?.[toExecToolId(meta.linkedPluginId)] ?? false)) return false;
		}

		const spec = meta.frontmatter.allowedTools;
		if (!spec) return true;
		const builtIn = new Set<string>(BUILT_IN_TOOL_IDS);
		let declaresBuiltInTool = false;
		for (const raw of spec.split(/\s+/)) {
			const id = raw.trim();
			if (!id || !builtIn.has(id)) continue;
			declaresBuiltInTool = true;
			if (agentCfg.toolsConfig[id as BuiltInToolId]?.enabled ?? true) return true;
		}
		return !declaresBuiltInTool;
	}

	/**
	 * Whether a skill actually reaches this agent's model: switched on, its backing plugin
	 * enabled, and not stranded by `skillHasUsableTools`. The same three gates the prompt's
	 * `<available_skills>` block applies; the diagnostics report reads it so a bug report
	 * never lists a skill the agent cannot load.
	 */
	isSkillActive(agentCfg: AgentConfig, name: string, meta: SkillMetadata): boolean {
		if (!(agentCfg.skills[name]?.enabled ?? true)) return false;
		if (meta.corePluginId && !this.isInternalPluginEnabled(meta.corePluginId)) return false;
		if (meta.linkedPluginId && !this.isPluginEnabled(meta.linkedPluginId)) return false;
		return this.skillHasUsableTools(agentCfg, meta);
	}

	/** Whether an enabled plugin exposes a public `api`, i.e. gets an `exec_<plugin>` tool. */
	private pluginOffersExecTool(pluginId: string): boolean {
		return this.resolvePluginIntegrations().some((integ) => integ.pluginId === pluginId);
	}

	/**
	 * Whether a built-in tool will actually be bound for this agent: some *enabled* skill
	 * attaches it via `allowed-tools` AND its per-tool `toolsConfig` override hasn't vetoed
	 * it. This conjunction is the single source of truth for "does the agent have this tool"
	 * — callers that gate on tool availability (e.g. the memory block in
	 * `assembleSystemPrompt`, the editor's Memory dependency badge) must use this rather than
	 * reading `toolsConfig[id].enabled` alone, which is only half the condition.
	 */
	isToolBound(agentCfg: AgentConfig, toolId: BuiltInToolId): boolean {
		return this.attachedToolIds(agentCfg).has(toolId) && (agentCfg.toolsConfig[toolId]?.enabled ?? true);
	}

	/**
	 * Builds the built-in tool instances for a given agent config. A built-in tool binds
	 * iff (a) some enabled skill attaches it via `allowed-tools` AND (b) the per-tool
	 * override in `toolsConfig` hasn't disabled it (default enabled). Shared between the
	 * main agent (bindBuiltInTools) and subagent resolution (resolveSubAgentSpecs).
	 */
	private buildToolsForAgent(agentCfg: AgentConfig, { forSubAgent = false } = {}): StructuredToolInterface[] {
		const tools: StructuredToolInterface[] = [];

		// A tool must be attached by an enabled skill AND not vetoed by its per-tool override.
		// Resolved once here rather than via isToolBound per tool, so the skill cache is only
		// walked a single time while building the whole tool list.
		const attached = this.attachedToolIds(agentCfg);
		// A subagent gets no task list and cannot ask the user: its run is one scoped step of
		// the parent's work, and only the top-level run can pause on the chat.
		if (forSubAgent) {
			for (const id of ALWAYS_ATTACHED_TOOL_IDS) attached.delete(id);
		}
		const isToolEnabled = (toolId: BuiltInToolId): boolean => {
			return attached.has(toolId) && (agentCfg.toolsConfig[toolId]?.enabled ?? true);
		};

		// Instantiate vision processor models for read_content.
		// When not explicitly configured, auto-fallback to the chat model if it supports vision.
		let imageProcessorInstance: BaseChatModel | undefined;
		let pdfProcessorInstance: BaseChatModel | undefined;
		const readContentSettings = agentCfg.toolsConfig.read_content?.settings as
			| { imageProcessor?: ChatModel | null; pdfProcessor?: ChatModel | null }
			| undefined;

		// undefined = auto-derive from chat model, null = explicitly disabled, ChatModel = explicitly set
		const explicitImage = readContentSettings?.imageProcessor;
		const explicitPdf = readContentSettings?.pdfProcessor;
		const imageProcessorModel =
			explicitImage !== undefined ? explicitImage : this.autoProcessorFromChatModel(agentCfg.chatModel, "image");
		const pdfProcessorModel =
			explicitPdf !== undefined ? explicitPdf : this.autoProcessorFromChatModel(agentCfg.chatModel, "pdf");

		if (imageProcessorModel) {
			try {
				imageProcessorInstance = this.registry.createChatInstance(
					imageProcessorModel.provider,
					imageProcessorModel.model,
					imageProcessorModel.modelConfig,
				);
				Logger.log(
					"[AgentManager] Image processor initialized:",
					imageProcessorModel.provider,
					imageProcessorModel.model,
				);
			} catch (e) {
				Logger.error("[AgentManager] Failed to initialize image processor", e);
			}
		}
		if (pdfProcessorModel) {
			try {
				pdfProcessorInstance = this.registry.createChatInstance(
					pdfProcessorModel.provider,
					pdfProcessorModel.model,
					pdfProcessorModel.modelConfig,
				);
				Logger.log(
					"[AgentManager] PDF processor initialized:",
					pdfProcessorModel.provider,
					pdfProcessorModel.model,
				);
			} catch (e) {
				Logger.error("[AgentManager] Failed to initialize PDF processor", e);
			}
		}

		// Built-in tool registry: maps tool IDs to their factory functions
		const builtInTools: [BuiltInToolId, () => StructuredToolInterface][] = [
			["search_notes", () => createSearchNotesTool(this.plugin.app, agentCfg.id)],
			["list_directory", () => createListDirectoryTool(this.plugin.app, agentCfg.id)],
			["get_all_tags", () => createGetAllTagsTool(this.plugin.app, agentCfg.id)],
			["execute_javascript", () => createExecuteJavaScriptTool(agentCfg.id)],
			["get_properties", () => createGetPropertiesTool(this.plugin.app, agentCfg.id)],
			[
				"read_content",
				() => createReadContentTool(this.plugin.app, imageProcessorInstance, pdfProcessorInstance, agentCfg.id),
			],
			["grep_notes", () => createGrepNotesTool(this.plugin.app, agentCfg.id)],
			["manage_notes", () => createManageNotesTool(this.plugin.app, agentCfg.id)],
			["fetch_url", () => createFetchUrlTool()],
			["web_search", () => createWebSearchTool(agentCfg.id)],
			["manage_skills", () => createManageSkillsTool(this.plugin.skillsService, this.plugin.app, agentCfg.id)],
			["write_todos", () => createWriteTodosTool(agentCfg.id)],
			["ask_question", () => createAskQuestionTool(agentCfg.id)],
		];

		for (const [toolId, factory] of builtInTools) {
			if (isToolEnabled(toolId)) tools.push(factory());
		}

		// Per-plugin code-exec integrations: one tool per enabled+approved plugin
		// that exposes an `api`. Double-gated — the plugin must be enabled (so its
		// runtime api exists) AND the user must have approved the integration for
		// this agent (defaults off).
		for (const integ of this.resolvePluginIntegrations()) {
			if (!this.isPluginEnabled(integ.pluginId)) continue;
			if (!(agentCfg.pluginExecTools?.[toExecToolId(integ.pluginId)] ?? false)) continue;
			tools.push(createPluginApiExecTool(this.plugin.app, integ.pluginId, integ.displayName));
		}

		// Add load_skill, offering exactly the skills this agent can actually use — the
		// same gating as the `# Skills` XML in assembleSystemPrompt (enabled for the agent,
		// backing plugin available, at least one declared tool bound). Without the filter
		// the enum would advertise skills the prompt deliberately hides.
		if (this.plugin.skillsService?.isDiscovered()) {
			const loadableSkills: string[] = [];
			for (const [name, meta] of this.plugin.skillsService.getCachedSkills()) {
				if (!(agentCfg.skills[name]?.enabled ?? true)) continue;
				if (meta.linkedPluginId && !this.isPluginEnabled(meta.linkedPluginId)) continue;
				if (meta.corePluginId && !this.isInternalPluginEnabled(meta.corePluginId)) continue;
				if (!this.skillHasUsableTools(agentCfg, meta)) continue;
				loadableSkills.push(name);
			}
			if (loadableSkills.length > 0) {
				// A loaded skill body may reference a declared tool that is individually
				// vetoed (e.g. the web skill's fetch_url mention with fetch_url disabled);
				// the availability callback lets load_skill flag those in its output.
				const boundBuiltInTools = new Set<string>();
				for (const id of attached) {
					if (agentCfg.toolsConfig[id]?.enabled ?? true) boundBuiltInTools.add(id);
				}
				// The exec tools bound above, so a body naming an unapproved `exec_<plugin>`
				// is flagged rather than read as callable.
				const boundExecTools = new Set<string>();
				for (const integ of this.resolvePluginIntegrations()) {
					if (!this.isPluginEnabled(integ.pluginId)) continue;
					if (agentCfg.pluginExecTools?.[toExecToolId(integ.pluginId)] ?? false) {
						boundExecTools.add(toRuntimeToolName(integ.pluginId));
					}
				}
				tools.push(
					createLoadSkillTool(this.plugin.skillsService, {
						skillNames: loadableSkills,
						isToolAvailable: (toolId) => {
							if (BUILT_IN_TOOL_IDS.includes(toolId as BuiltInToolId)) {
								return boundBuiltInTools.has(toolId);
							}
							// Only judge ids we actually govern; anything else (MCP tools,
							// unknown names) is reported available rather than wrongly flagged.
							if (toolId.startsWith("exec_")) return boundExecTools.has(toolId);
							return true;
						},
						pluginStatus: (pluginId) => ({
							status: communityPluginStatus(this.plugin.app, pluginId),
							displayName: communityPluginDisplayName(pluginId),
						}),
					}),
				);
			}
		}

		return tools;
	}

	/**
	 * Resolves the list of plugin integrations offered as per-plugin code-exec
	 * tools: curated entries whose plugin is enabled and exposes an `api`, unioned
	 * with auto-discovered enabled plugins that expose an `api` but aren't curated.
	 * De-duped by pluginId. Only enabled plugins are considered — a disabled
	 * plugin has no runtime api to script against.
	 *
	 * Exposed publicly so the settings UI can render the same list users approve.
	 */
	resolvePluginIntegrations(): PluginIntegration[] {
		const app = this.plugin.app;
		const byId = new Map<string, PluginIntegration>();

		for (const integ of CURATED_PLUGIN_INTEGRATIONS) {
			if (this.isPluginEnabled(integ.pluginId) && pluginExposesApi(app, integ.pluginId)) {
				byId.set(integ.pluginId, integ);
			}
		}

		// @ts-ignore - Obsidian plugin API (not in official types)
		const enabledIds: string[] = Array.from(app.plugins?.enabledPlugins ?? []);
		// S2B exposes its own public `api`, so it would otherwise auto-discover itself
		// as a scriptable plugin. Agent self-scripting was removed, so skip our own id.
		const selfId = this.plugin.manifest.id;
		for (const pluginId of enabledIds) {
			if (pluginId === selfId) continue;
			if (byId.has(pluginId)) continue;
			if (!pluginExposesApi(app, pluginId)) continue;
			// @ts-ignore - Obsidian plugin API (not in official types)
			const displayName = app.plugins?.manifests?.[pluginId]?.name ?? pluginId;
			byId.set(pluginId, { pluginId, displayName });
		}

		// Attach a skillId to any integration a discovered skill links to (curated skills,
		// or a per-plugin skill generated when the user enabled an auto-discovered plugin),
		// so the prompt points the agent at the right skill to load.
		const skillsService = this.plugin.skillsService;
		if (skillsService?.isDiscovered()) {
			for (const [skillName, metadata] of skillsService.getCachedSkills()) {
				if (!metadata.linkedPluginId) continue;
				const integ = byId.get(metadata.linkedPluginId);
				if (integ && !integ.skillId) {
					byId.set(metadata.linkedPluginId, { ...integ, skillId: skillName });
				}
			}
		}

		return Array.from(byId.values());
	}

	/**
	 * The skills switched on for an agent, in a stable display order, each with a resolved
	 * icon id. Everything is a skill now, so this is:
	 *   - each enabled, available core / community / auto-discovered plugin skill (the 4 former
	 *     capabilities — explore-vault/manage-notes/web/manage-skills — are core skills here);
	 *   - each api-plugin with no skill covering it yet whose exec tool is enabled;
	 *   - each enabled user-authored custom skill;
	 *   - each enabled MCP server.
	 *
	 * Single source of truth for both the count and the icon strip shown in the agents-list
	 * summary (and the editor's rail badge), so the two never drift.
	 */
	private collectEnabledSkills(agentId: string): { icon: string }[] {
		const agent = getData().agents[agentId];
		if (!agent) return [];

		const skillsService = this.plugin.skillsService;
		const cachedSkills = skillsService?.isDiscovered() ? skillsService.getCachedSkills() : new Map();

		const skillEnabled = (skillId: string) => agent.skills[skillId]?.enabled ?? true;
		const skillAvailable = (metadata: { corePluginId?: string; linkedPluginId?: string }) => {
			if (metadata.corePluginId) return this.isInternalPluginEnabled(metadata.corePluginId);
			if (metadata.linkedPluginId) return this.isPluginEnabled(metadata.linkedPluginId);
			return true;
		};
		const iconFor = (skillId: string, metadata: SkillMetadata) =>
			skillIcon({
				id: skillId,
				icon: metadata.frontmatter.metadata?.icon,
				linkedPluginId: metadata.linkedPluginId,
				corePluginId: metadata.corePluginId,
				category: metadata.category,
			});

		const result: { icon: string }[] = [];

		// Plugin / community / core skills: enabled + available, excluding user-authored custom.
		// Ordered so the S2B built-in core skills come first (fixed order), then core-plugin
		// skills — matching the editor's Core Skills list (see coreSkillRank).
		const coveredPluginIds = new Set<string>();
		const coreEntries: { icon: string; rank: number }[] = [];
		for (const [skillId, metadata] of cachedSkills) {
			if (metadata.linkedPluginId) coveredPluginIds.add(metadata.linkedPluginId);
			if (metadata.category === "custom") continue;
			// Mirror the prompt-side gating: a skill whose declared tools are all vetoed
			// (e.g. manage-skills with the manage_skills tool disabled) isn't advertised
			// to the model, so counting it here would overstate what the agent can do.
			if (skillEnabled(skillId) && skillAvailable(metadata) && this.skillHasUsableTools(agent, metadata))
				coreEntries.push({
					icon: iconFor(skillId, metadata),
					rank: coreSkillRank({ id: skillId, corePluginId: metadata.corePluginId }),
				});
		}
		coreEntries.sort((a, b) => a.rank - b.rank);
		for (const entry of coreEntries) result.push({ icon: entry.icon });

		// Plugin api-integration cards: an api-plugin with no skill covering it yet counts
		// when its exec tool is enabled (enabling it in the editor also seeds a skill). Covered
		// == a discovered skill links it; curated integrations are seeded on first enable, so
		// key off actual coverage rather than the static curated skillId.
		for (const integ of this.resolvePluginIntegrations()) {
			if (coveredPluginIds.has(integ.pluginId)) continue;
			if (agent.pluginExecTools?.[toExecToolId(integ.pluginId)] ?? false)
				result.push({ icon: getPluginIcon(integ.pluginId) });
		}

		// Custom skills.
		for (const [skillId, metadata] of cachedSkills) {
			if (metadata.category === "custom" && skillEnabled(skillId))
				result.push({ icon: iconFor(skillId, metadata) });
		}

		// MCP servers.
		for (const server of Object.values(agent.mcpServers)) {
			if (server.enabled) result.push({ icon: "server" });
		}

		return result;
	}

	/**
	 * Count the skills switched on for an agent (see `collectEnabledSkills`).
	 */
	countEnabledSkills(agentId: string): number {
		return this.collectEnabledSkills(agentId).length;
	}

	/**
	 * Icon ids for the skills switched on for an agent, in display order (see
	 * `collectEnabledSkills`). Used by the agents-list summary strip.
	 */
	getEnabledSkillIcons(agentId: string): string[] {
		return this.collectEnabledSkills(agentId).map((s) => s.icon);
	}

	/**
	 * Resolves an agent's subagent references into fully-built specs (own model,
	 * own tools, own prompt). Referenced agents without a configured chat model
	 * are skipped (they cannot run). Delegation is one level deep — a referenced
	 * subagent's own subAgentIds are ignored.
	 */
	private resolveSubAgentSpecs(parentAgent: AgentConfig): SubAgentSpec[] {
		const data = getData();
		const refs = data.resolveSubAgents(parentAgent.id);
		const specs: SubAgentSpec[] = [];

		for (const ref of refs) {
			if (!ref.chatModel) {
				Logger.log(`[AgentManager] Skipping subagent "${ref.name}" — no chat model configured.`);
				continue;
			}
			try {
				const model = this.registry.createSubAgentChatInstance(
					ref.chatModel.provider,
					ref.chatModel.model,
					ref.chatModel.modelConfig,
				);
				const tools = this.buildToolsForAgent(ref, { forSubAgent: true });
				const isSelf = ref.id === parentAgent.id;
				// A self-reference exposes an isolated-context copy of this agent.
				// Give it a distinct selector name so it never collides with a
				// sibling subagent, and describe it as a clean-context worker.
				const name = isSelf ? `${ref.name} (isolated)` : ref.name;
				// Substituted up front so neither the delegated prompt nor the hint below (which
				// the parent model reads as the tool's description) ever shows a raw placeholder.
				const refBody = this.plugin.promptFilesService?.getAgentPrompt(ref.id) ?? DEFAULT_AGENT_PROMPT;
				// The subagent runs on its own model, so its vault overview honours its own
				// provider's privacy trust, not the parent's.
				const refVault = this.buildVaultOverview(ref, refBody);
				const refValues = {
					memoryFolder: normalizePath(memoriesDir()),
					date: currentDateValue(),
					// Rendered against the child's own context window: a parent with a large window
					// may load a note whole that would swamp a small child model.
					memoryIndex: renderMemoryIndex(
						this.memoryEntriesSnapshot,
						memoryAlwaysBudget(ref.chatModel.modelConfig?.contextWindow),
					),
					vaultSettings: refVault.vaultSettings,
					vaultFolders: refVault.folders,
					vaultTags: refVault.tags,
					vaultProperties: refVault.properties,
				};
				const refBasePrompt = substitutePromptPlaceholders(refBody, refValues);
				// The hint goes to the PARENT's model as the tool description, so it must not carry
				// the child's vault overview: that is filtered by the child's provider trust, and a
				// trusted child would otherwise leak private names to an untrusted parent.
				const promptHint = substitutePromptPlaceholders(refBody, {
					...refValues,
					vaultSettings: "",
					vaultFolders: "",
					vaultTags: "",
					vaultProperties: "",
				})
					.trim()
					.replace(/\s+/g, " ")
					.slice(0, 160);
				let description: string;
				if (isSelf) {
					description = `Delegate a subtask to a fresh isolated-context copy of yourself ("${ref.name}"). Use this to keep the main conversation's context clean while handling a self-contained subtask.`;
				} else {
					description = promptHint
						? `Delegate to the "${ref.name}" agent. ${promptHint}`
						: `Delegate a task to the "${ref.name}" agent.`;
				}
				// Subagents use their own base system prompt. We intentionally omit the
				// parent's skills-context XML — subagents run isolated and load their own
				// skills only if their tools include load_skill. The no-write honesty guard
				// is applied per subagent config: without it a read-only subagent claims to
				// have edited notes, and the parent relays that claim to the user.
				let subSystemPrompt = refBasePrompt;
				if (!this.isToolBound(ref, "manage_notes")) {
					subSystemPrompt += NO_WRITE_TOOLS_GUARD;
				}
				specs.push({
					name,
					description,
					systemPrompt: subSystemPrompt,
					model,
					tools,
				});
			} catch (e) {
				Logger.error(`[AgentManager] Failed to build subagent "${ref.name}"`, e);
			}
		}

		return specs;
	}

	private async loadMCPTools(
		tools: StructuredToolInterface[],
		mcpServers: Record<string, unknown> | undefined,
	): Promise<boolean> {
		if (!mcpServers || Object.keys(mcpServers).length === 0) return true;

		try {
			// Dynamically import so the MCP SDK (and its top-level Node builtin
			// imports) is only evaluated when MCP is actually used — never at plugin
			// load, which would crash the whole plugin. Only HTTP servers exist
			// (the stdio transport is aliased out of the bundle, see vite.config.ts),
			// so this works the same on desktop and mobile.
			const { MultiServerMCPClient } = await import("@langchain/mcp-adapters");
			const mcpConfig = { mcpServers } as ConstructorParameters<typeof MultiServerMCPClient>[0];
			Logger.log("Initializing MCP client...", mcpConfig);

			// Patch global fetch once for the manager's lifetime — MCP tools read
			// `globalThis.fetch` both here (getTools) and later at invocation time,
			// so the patch must outlive this call. Ref-counted so it composes
			// safely with other installers (e.g. the settings modal's probe) and
			// is released exactly once in cleanup().
			if (!this.mcpFetchPatch) {
				this.mcpFetchPatch = installObsidianFetch();
			}

			try {
				const mcpClient = new MultiServerMCPClient(mcpConfig);
				const mcpTools = await mcpClient.getTools();
				Logger.log(`Loaded ${mcpTools.length} MCP tools`);
				tools.push(...mcpTools);
				return true;
			} catch (e) {
				Logger.error("Failed to get MCP tools", e);
				return false;
			}
		} catch (error) {
			Logger.error("Failed to load MCP tools", error);
			return false;
		}
	}

	private async ensureAgent(): Promise<Agent> {
		if (!this.agent) {
			await this.initialize();
		}

		if (!this.agent) {
			throw new Error("Agent initialization failed.");
		}
		return this.agent;
	}

	private registerConfiguredProviders(): string[] {
		const pluginData = getData();
		const configuredProviders = pluginData.getConfiguredProviders();
		const unavailableProviders: string[] = [];
		for (const providerId of configuredProviders) {
			const auth = pluginData.getResolvedAuthState(providerId);
			if (!auth) continue;

			try {
				this.registerProvider(providerId, auth);
			} catch (error) {
				if (error instanceof ProviderEndpointError) {
					unavailableProviders.push(providerId);
					continue;
				}
				throw error;
			}
		}
		return unavailableProviders;
	}

	async initialize(): Promise<void> {
		// Dedupe concurrent callers (lazy `ensureAgent` vs. the deferred
		// onLayoutReady init) onto a single in-flight run. Without this the
		// teardown-and-rebuild below would interleave and corrupt agent/registry
		// state. `reinitialize()` deliberately runs a fresh pass after this one.
		if (this.initPromise) return this.initPromise;
		this.initPromise = this.runInitialize().finally(() => {
			this.initPromise = null;
		});
		return this.initPromise;
	}

	private async runInitialize(): Promise<void> {
		// Load chats
		await StartupProfiler.measure("agent:chatManager.load", () => this.chatManager.load());

		// Guarantee the base-prompt cache is seeded + loaded before we assemble any system
		// prompt. main.ts's deferred startup runs promptFiles:init before agent:init, but a chat
		// opened during cold startup can trigger lazy ensureAgent() → initialize() *first*; without
		// this, getAgentPrompt() would read an empty cache and fall back to DEFAULT_AGENT_PROMPT,
		// dropping the user's file-backed instructions for that request. Both calls are idempotent
		// and cheap (skip-if-exists writes over a bounded file set).
		const promptFiles = this.plugin.promptFilesService;
		if (promptFiles) {
			await promptFiles.seedDefaults(getData().agents);
			await promptFiles.refresh(getData().agents);
		}

		// Cleanup existing agent if any
		this.agent = null;
		this.deferredSetup = null;

		// Clear and re-register all configured providers
		this.registry.clear();

		const unavailableProviders = this.registerConfiguredProviders();

		if (unavailableProviders.length > 0) {
			// One link only, even when several providers failed: a toast is the wrong place for a
			// list of links, and the settings tab shows all of them anyway. A single failure gets
			// taken straight to its own setup modal.
			showActionNotice(
				t("plugin.agent.cannot_connect", { providers: unavailableProviders.join(", ") }),
				unavailableProviders.length === 1
					? editProviderAction(unavailableProviders[0])
					: settingsAction("general", t("plugin.agent.review_providers")),
			);
		}

		Logger.log("[AgentManager] Registry initialized with providers:", this.registry.list());

		// Configure Telemetry (use getData())
		const telemetry = this.configureTelemetry();

		const pluginData = getData();
		const selectedAgent = pluginData.getSelectedAgent();

		this.agent = new Agent({
			registry: this.registry,
			checkpointer: this.chatManager,
			threadStore: this.chatManager.asThreadStore(),
			telemetry,
		});

		// Reset the per-agent MCP-tool cache; runnables are per-run resolved.
		this.mcpToolsByAgent.clear();
		this.mcpToolsInflight.clear();

		// Warm up network-dependent setup (vision resolution + MCP tools) for the
		// default agent in the background so the first run resolves fast. Model,
		// prompt, and tools are no longer eagerly bound — each run resolves its own
		// runnable via prepareAgentForStream, keyed by agent config.
		const chatModel = selectedAgent.chatModel;
		this.deferredSetup = this.performDeferredSetup(selectedAgent, chatModel ?? undefined);

		// Notify any sessions that opened before init completed (e.g. workspace restore).
		const callbacks = this.postInitCallbacks.splice(0);
		for (const cb of callbacks) cb();
	}

	/**
	 * Register a one-shot callback to be invoked once the next `initialize()` completes.
	 * Used by chat sessions that opened before the deferred init finished so they can
	 * reload their checkpoint history once the agent is ready.
	 */
	onNextInitialized(cb: () => void): void {
		this.postInitCallbacks.push(cb);
	}

	/**
	 * Performs network-dependent setup in the background to avoid blocking plugin startup.
	 * - Resolves vision support from what the model's provider reports
	 * - Warms the per-agent MCP tool cache
	 * These are awaited before the first agent invocation via awaitDeferredSetup().
	 */
	private async performDeferredSetup(agentCfg: AgentConfig, chatModel: ChatModel | undefined): Promise<void> {
		const promises: Promise<void>[] = [];

		// Deferred: resolve vision support and persist it
		if (chatModel && chatModel.modelConfig.supportsVision === undefined) {
			promises.push(
				resolveVisionSupportCached(chatModel.provider, chatModel.model)
					.then((supportsVision) => {
						if (supportsVision !== undefined) persistResolvedVisionSupport(chatModel, supportsVision);
					})
					.catch(() => {
						// Non-critical: vision defaults to false
					}),
			);
		}

		// Deferred: warm the MCP tool cache for the default agent (non-fatal).
		promises.push(
			this.ensureMCPToolsForAgent(agentCfg.id)
				.then(() => undefined)
				.catch(() => undefined),
		);

		await Promise.all(promises);
	}

	private async awaitDeferredSetup(): Promise<void> {
		if (this.deferredSetup) {
			await this.deferredSetup;
			this.deferredSetup = null;
		}
	}

	private mapChunk(chunk: AgentStreamChunk): AgentManagerStreamChunk | null {
		switch (chunk.type) {
			case "token":
				return { type: "token", token: chunk.token, aiMessageId: chunk.aiMessageId };
			case "tool_pending":
				return {
					type: "tool_pending",
					toolCallId: chunk.toolCallId,
					toolName: chunk.toolName,
					preamble: chunk.preamble,
					aiMessageId: chunk.aiMessageId,
					subAgentName: chunk.subAgentName,
					parentToolCallId: chunk.parentToolCallId,
				};
			case "tool_start":
				return {
					type: "tool_start",
					toolCallId: chunk.toolCallId,
					toolName: chunk.toolName,
					input: chunk.input,
					preamble: chunk.preamble,
					aiMessageId: chunk.aiMessageId,
					subAgentName: chunk.subAgentName,
					parentToolCallId: chunk.parentToolCallId,
				};
			case "tool_end":
				return {
					type: "tool_end",
					toolCallId: chunk.toolCallId,
					toolName: chunk.toolName,
					output: chunk.output,
					aiMessageId: chunk.aiMessageId,
					subAgentName: chunk.subAgentName,
					parentToolCallId: chunk.parentToolCallId,
				};
			case "result":
				return { type: "result", result: chunk.result };
			case "checkpoint_message":
				return { type: "checkpoint_message", message: chunk.message };
			default:
				return null;
		}
	}

	private async *dispatchStream(
		stream: AsyncGenerator<AgentStreamChunk>,
		signal: AbortSignal | undefined,
		chatModel: ChatModel,
		errorContext: string,
	): AsyncGenerator<AgentManagerStreamChunk, void, unknown> {
		try {
			for await (const chunk of stream) {
				if (signal?.aborted) break;
				const mapped = this.mapChunk(chunk);
				if (mapped) yield mapped;
			}
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") return;

			if (error instanceof ProviderEndpointError) {
				const provider = chatModel?.provider;
				if (provider) invalidateProviderState(provider);
				new Notice(error.message);
				throw error;
			}

			const message = error instanceof Error ? error.message : String(error);
			Logger.error(errorContext, error);
			new Notice(createNoticeFragment(message));
			throw error;
		} finally {
			if (signal?.aborted) Logger.log(`${errorContext} - aborted by user`);
		}
	}

	/**
	 * Stable signature over everything in an agent config that feeds the runnable
	 * build (model + prompt + tools + subagents). Used as the runnable cache key so
	 * a config change produces a fresh runnable while unchanged configs reuse one.
	 * MCP tools are excluded here (loaded async) — those need explicit invalidation
	 * via `invalidateAgentRunnable`.
	 * Includes the resolved subagents' own revisions (not just their ids), so editing
	 * a subagent's model/prompt/tools also invalidates every parent that references it.
	 */
	private agentConfigRevision(agent: AgentConfig): string {
		const data = getData();
		const promptFiles = this.plugin.promptFilesService;
		const subAgentRevisions = (agent.subAgentIds ?? []).map((id) => {
			const sub = data.getAgent(id);
			if (!sub) return { id, missing: true };
			return {
				id,
				systemPrompt: promptFiles?.getAgentPrompt(id) ?? null,
				chatModel: sub.chatModel ? `${sub.chatModel.provider}:${sub.chatModel.model}` : null,
				// The child's model instance is built into the parent's runnable with its
				// effort baked in, so editing only the child's effort must rebuild the parent.
				reasoningEffort: sub.chatModel?.modelConfig?.reasoningEffort ?? null,
				toolsConfig: sub.toolsConfig,
				pluginExecTools: sub.pluginExecTools ?? null,
			};
		});
		return JSON.stringify({
			systemPrompt: promptFiles?.getAgentPrompt(agent.id) ?? null,
			skills: agent.skills,
			toolsConfig: agent.toolsConfig,
			pluginExecTools: agent.pluginExecTools ?? null,
			subAgentIds: agent.subAgentIds ?? null,
			subAgentRevisions,
			// Not agent config, but it changes the *shape* of a built tool:
			// `createSearchNotesTool` picks its description and its `algorithm`
			// parameter docs based on whether an embedding index exists. Without this
			// the agent would keep being told semantic is unavailable after the user
			// configured an index (or offered it after they removed one) until
			// something else happened to invalidate the runnable.
			searchEmbedIndex: data.searchEmbedIndex ?? null,
			// Same reason: `createWebSearchTool` offers an `objective` argument only when
			// the selected provider ranks by one, so switching providers reshapes the tool.
			webSearchProvider: data.webSearchProvider ?? null,
		});
	}

	private buildRunnableCacheKey(
		agent: AgentConfig,
		chatModel: ChatModel,
		summarizationModel: ChatModel,
		systemPrompt: string,
		subAgents: readonly SubAgentSpec[],
	): string {
		return JSON.stringify({
			provider: chatModel.provider,
			model: chatModel.model,
			contextWindow: chatModel.modelConfig?.contextWindow ?? null,
			supportsVision: chatModel.modelConfig?.supportsVision ?? null,
			// The model instance is built with the effort baked in (see providers/reasoningEffort.ts).
			reasoningEffort: chatModel.modelConfig?.reasoningEffort ?? null,
			summ: `${summarizationModel.provider}:${summarizationModel.model}`,
			// The summarization middleware sizes its input from this, so a changed window must rebuild.
			summContextWindow: summarizationModel.modelConfig?.contextWindow ?? null,
			agentId: agent.id,
			agentRev: this.agentConfigRevision(agent),
			// A cached runnable holds the model instance it was BUILT with, and that
			// instance has the resolved credentials baked in — `resolveRun` mints a fresh
			// instance every call but only uses it on a cache miss. Without this term,
			// rotating an API key (or editing a baseUrl) leaves the key unchanged, hits
			// the cache, and keeps issuing requests with the OLD credential until
			// Obsidian restarts — silently, with no error. The data store already
			// re-registers the provider on such an edit (see `setProviderAuthField`),
			// which bumps this counter. Not the auth itself: a counter can't leak a
			// secret if a cache key is ever logged.
			authGen: this.registry.getAuthGeneration(),
			// The assembled system prompt embeds today's date (see assembleSystemPrompt).
			// A cached runnable holds the prompt it was built with, so without this term a
			// session left open overnight would keep telling the model yesterday's date.
			// Costs at most one rebuild per day per config.
			today: localIsoDate(),
			// The assembled prompt itself. The vault overview changes with notes outside the
			// agent folder — a new folder, tag or property — which no invalidation hook sees, so
			// without this a cached runnable would keep showing the model a stale overview.
			// Covers the date and memory index too; the terms above stay for what they document.
			prompt: fingerprint(systemPrompt),
			// Each subagent's assembled prompt and description too: a child can keep the vault
			// placeholders its parent dropped, and its overview must not go stale either.
			subPrompts: subAgents.map((spec) => fingerprint(`${spec.description}\n${spec.systemPrompt}`)),
		});
	}

	/** Drops cached runnables + MCP tools for an agent whose config changed in a way
	 *  the cache key can't see (e.g. async-loaded MCP tools, or subagent internals). */
	invalidateAgentRunnable(agentId: string): void {
		this.mcpToolsByAgent.delete(agentId);
		this.mcpToolsInflight.delete(agentId);
		this.agent?.invalidateRunnable(agentId);
	}

	private async prepareAgentForStream(
		agentId: string,
		signal?: AbortSignal,
	): Promise<{
		agent: Agent;
		resolved: ResolvedRun;
		chatModel: ChatModel;
		runMetadata: Record<string, unknown>;
		resolvedAgentId: string;
	}> {
		const agent = await this.ensureAgent();
		await untilAborted(this.awaitDeferredSetup(), signal);
		const pluginData = getData();
		// Empty agentId ("" default) → intentionally use global selection.
		// Non-empty but unknown agentId → agent was deleted; throw rather than silently
		// falling back to the global (which would mislabel metadata and risk clearing
		// the global agent's model on ProviderNotFoundError mid-run for another tab).
		let selectedAgent: ReturnType<typeof pluginData.getSelectedAgent>;
		if (!agentId) {
			selectedAgent = pluginData.getSelectedAgent();
		} else {
			const found = pluginData.getAgent(agentId);
			if (!found) throw new Error(`Agent "${agentId}" no longer exists — please select a different agent.`);
			selectedAgent = found;
		}
		selectedAgent = await clampLmStudioContextWindows(selectedAgent, signal);
		const chatModel = selectedAgent.chatModel;
		if (!chatModel) throw new Error("No chat model configured");
		const summarizationModel = resolveSummarizationChatModel(chatModel, selectedAgent.summarizationModel);
		const titleModel = resolveTitleChatModel(chatModel, selectedAgent.titleModel);

		const systemPrompt = await this.assembleSystemPrompt(selectedAgent);
		const subAgents = this.resolveSubAgentSpecs(selectedAgent);
		// Key first, then tools: `assembleToolsForAgent` builds the built-in tools
		// synchronously before its first await (MCP loading), so the key and those tools
		// read the same settings. Keyed after the await, a setting that reshapes a tool
		// (web search provider, embedding index) could change in between and the cache
		// would store old-shaped tools under the new key.
		const cacheKey = this.buildRunnableCacheKey(
			selectedAgent,
			chatModel,
			summarizationModel,
			systemPrompt,
			subAgents,
		);
		const tools = await this.assembleToolsForAgent(selectedAgent);

		// Self-heal before resolving: the registry is normally kept in step by the data
		// store's provider mutations, but a run can still reach a provider that isn't
		// registered (a code path that mutated config without going through those hooks).
		// Registering on demand here is far cheaper than the alternative failure mode below,
		// which clears the user's model selection. Mirrors VectorStoreService, which has had
		// the same on-demand registration for embeddings.
		for (const provider of new Set(
			[chatModel.provider, summarizationModel.provider, titleModel.provider].filter(Boolean),
		)) {
			ensureProviderRegistered(pluginData, provider);
		}

		let resolved: ResolvedRun;
		try {
			resolved = await agent.resolveRun({
				...(await toChooseModelParams(chatModel, signal)),
				summarizationModel: await toChooseModelParams(summarizationModel, signal),
				titleModel: await toChooseModelParams(titleModel, signal),
				cacheKey,
				systemPrompt,
				tools,
				subAgents,
			});
		} catch (error) {
			if (error instanceof ProviderNotFoundError) {
				// Genuinely gone (deleted, or its secret was cleared) — on-demand registration
				// above already had its chance, so clearing the model is the correct response.
				pluginData.updateAgent(selectedAgent.id, { chatModel: null });
				// The agent has just been left with no model, so the picker is the only way forward.
				showActionNotice(
					t("plugin.agent.provider_unavailable", { provider: chatModel.provider }),
					selectChatModelAction(t("plugin.agent.select_new_model"), selectedAgent.id),
				);
			}
			throw error;
		}

		const runMetadata = this.buildRunMetadata(selectedAgent.id, selectedAgent.name, chatModel);
		return { agent, resolved, chatModel, runMetadata, resolvedAgentId: selectedAgent.id };
	}

	async *streamQuery(
		query: string,
		threadId: string,
		agentId: string,
		checkpointId?: string,
		signal?: AbortSignal,
		attachments?: ChatAttachment[],
		visibleNotes?: VisibleNoteRef[],
		selection?: SelectionRef,
		graphNotes?: GraphNoteRef[],
		lcSource?: string,
		reviewStatus?: ReviewStatusRef,
	): AsyncGenerator<AgentManagerStreamChunk, void, unknown> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		const { agent, resolved, chatModel, runMetadata, resolvedAgentId } = await this.prepareAgentForStream(
			agentId,
			signal,
		);

		yield* this.dispatchStream(
			agent.streamTokens({
				query,
				resolved,
				threadId: resolvedThreadId,
				metadata: runMetadata,
				configurable: { agent_id: resolvedAgentId, ...(checkpointId ? { checkpoint_id: checkpointId } : {}) },
				signal,
				attachments,
				visibleNotes,
				selection,
				graphNotes,
				lcSource,
				reviewStatus,
			}),
			signal,
			chatModel,
			"Error streaming query",
		);
	}

	/**
	 * Edit a message by forking from a checkpoint with a new user message.
	 * This creates a new branch from the given checkpoint.
	 */
	async *editFromCheckpoint(
		query: string,
		threadId: string,
		agentId: string,
		checkpointId: string,
		signal?: AbortSignal,
		attachments?: ChatAttachment[],
	): AsyncGenerator<AgentManagerStreamChunk, void, unknown> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		const { agent, resolved, chatModel, runMetadata, resolvedAgentId } = await this.prepareAgentForStream(
			agentId,
			signal,
		);

		yield* this.dispatchStream(
			agent.editFromCheckpoint({
				query,
				resolved,
				threadId: resolvedThreadId,
				checkpointId,
				metadata: runMetadata,
				configurable: { agent_id: resolvedAgentId },
				signal,
				attachments,
			}),
			signal,
			chatModel,
			"Error editing message",
		);
	}

	/**
	 * Regenerate an AI response from a checkpoint without adding a new user message.
	 * This creates a new branch from the given checkpoint.
	 */
	async *regenerateFromCheckpoint(
		threadId: string,
		agentId: string,
		checkpointId: string,
		signal?: AbortSignal,
	): AsyncGenerator<AgentManagerStreamChunk, void, unknown> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		const { agent, resolved, chatModel, runMetadata, resolvedAgentId } = await this.prepareAgentForStream(
			agentId,
			signal,
		);

		yield* this.dispatchStream(
			agent.regenerateFromCheckpoint({
				resolved,
				threadId: resolvedThreadId,
				checkpointId,
				metadata: runMetadata,
				configurable: { agent_id: resolvedAgentId },
				signal,
			}),
			signal,
			chatModel,
			"Error regenerating response",
		);
	}

	/**
	 * Continue a turn that paused on tool calls waiting for the user (an `ask_question`
	 * card), handing each call its answer. Continues the same turn: no new user message.
	 */
	async *resumeFromInterrupt(
		threadId: string,
		agentId: string,
		checkpointId: string,
		responses: InterruptResponse[],
		signal?: AbortSignal,
	): AsyncGenerator<AgentManagerStreamChunk, void, unknown> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		const { agent, resolved, chatModel, runMetadata, resolvedAgentId } = await this.prepareAgentForStream(
			agentId,
			signal,
		);

		yield* this.dispatchStream(
			agent.resumeFromInterrupt({
				resolved,
				threadId: resolvedThreadId,
				checkpointId,
				responses,
				metadata: runMetadata,
				configurable: { agent_id: resolvedAgentId },
				signal,
			}),
			signal,
			chatModel,
			"Error continuing after your answer",
		);
	}

	async getThreadHistory(threadId: string): Promise<ThreadHistory | null> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		try {
			// Try to use agent if available to get history from checkpoint (more robust)
			if (this.agent) {
				try {
					const history = await this.agent.getThreadHistory(resolvedThreadId);
					if (history) {
						return history;
					}
				} catch (e) {
					Logger.warn("Failed to get history from agent", e);
				}
			}
			return null;
		} catch (error) {
			Logger.error("Error fetching thread history", error);
			return null;
		}
	}

	async getCheckpointHistory(threadId: string): Promise<CheckpointHistoryItem[]> {
		// Guard: don't force a full initialize() if the agent isn't ready yet.
		// This can be called during workspace restore (before onLayoutReady) when a chat
		// view is reopened from a previous session. Returning [] is safe — loadSession
		// treats an empty checkpoint history as an unloaded state and the view will
		// reload properly once the deferred init completes.
		if (!this.agent) return [];
		return this.agent.getCheckpointHistory(this.normalizeThreadId(threadId));
	}

	/**
	 * Whether a thread has no checkpoints yet (a brand-new, unsubmitted chat).
	 * Used to skip the loading skeleton when opening an empty chat.
	 */
	async isThreadEmpty(threadId: string): Promise<boolean> {
		return this.chatManager.isThreadEmpty(this.normalizeThreadId(threadId));
	}

	/**
	 * Reads a thread's checkpoints straight from its `.chat` file (no live agent
	 * required) as `CheckpointHistoryItem[]`. Used by the read-only `.chat` embed
	 * preview, which can render during workspace restore before the agent inits.
	 */
	async readCheckpointHistory(threadId: string): Promise<CheckpointHistoryItem[]> {
		return this.chatManager.readCheckpointHistory(this.normalizeThreadId(threadId));
	}

	/**
	 * Persists the thinking duration (ms) for a finished turn onto the checkpoint's
	 * final AI message, so the "Thought for Ns" label survives reload. Called from
	 * ChatSession after a run settles and the checkpoint graph has synced.
	 */
	async annotateThinkingDuration(threadId: string, checkpointId: string, durationMs: number): Promise<void> {
		await this.chatManager.annotateThinkingDuration(this.normalizeThreadId(threadId), checkpointId, durationMs);
	}

	async getCheckpointMessages(threadId: string, checkpointId: string): Promise<BaseMessage[]> {
		const agent = await this.ensureAgent();
		return agent.getCheckpointMessages(this.normalizeThreadId(threadId), checkpointId);
	}

	async getLatestCheckpointId(threadId: string): Promise<string | undefined> {
		const agent = await this.ensureAgent();
		return agent.getLatestCheckpointId(this.normalizeThreadId(threadId));
	}

	async getAllThreads(): Promise<ThreadSnapshot[]> {
		await this.chatManager.load();
		return this.chatManager.listThreads();
	}

	async deleteThread(threadId: string): Promise<void> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		await this.chatManager.delete(resolvedThreadId);
		// Drop the thread's staged changes with it. Nothing else does: the vault
		// `delete` handler in main.ts is gated on `isAgentFilePath`, so a removed
		// `.chat` never reaches this store, and its entries would sit in
		// pending-changes.json forever — keyed to a thread that no longer exists,
		// still tracked by the rename handler, and unreachable from any UI.
		// Entries are staged under the same normalized path this resolves to.
		//
		// Guarded because `getPendingChangesStore()` throws when the store is absent
		// (before init, or after `cleanup()` nulls it on unload). Deleting a chat must
		// not fail on that — the deletion itself already succeeded above, and losing
		// the entry sweep is a leak, not a broken operation.
		try {
			getPendingChangesStore().removeThread(resolvedThreadId);
		} catch (error) {
			Logger.warn(
				`[AgentManager] Could not clear pending changes for deleted thread ${resolvedThreadId}:`,
				error,
			);
		}
	}

	/** Rename the chat thread's file to `title`. Returns the new vault path, or `undefined` on failure. */
	async renameThread(threadId: string, title: string): Promise<string | undefined> {
		return this.chatManager.renameChatFile(this.normalizeThreadId(threadId), title);
	}

	/**
	 * Rename a thread whose turn failed to "New Chat (failed)", freeing the "New Chat"
	 * placeholder. Only once the thread has checkpoints: a run that failed before
	 * checkpointing anything (e.g. no chat model configured) left the chat empty, and
	 * an empty "New Chat" is reused by the next new chat, so renaming it would only
	 * strand an empty file. Returns the new vault path, or `undefined` if not renamed.
	 */
	async markThreadFailed(threadId: string): Promise<string | undefined> {
		const normalized = this.normalizeThreadId(threadId);
		const data = await this.chatManager.ensureThreadLoaded(normalized);
		if (!data || Object.keys(data.checkpoints).length === 0) return undefined;
		return this.chatManager.renameChatFile(normalized, FAILED_CHAT_TITLE);
	}

	async setLastViewedCheckpoint(threadId: string, checkpointId: string): Promise<void> {
		await this.patchThreadMetadata(threadId, (metadata) =>
			metadata.lastViewedCheckpointId === checkpointId
				? null
				: { ...metadata, lastViewedCheckpointId: checkpointId },
		);
	}

	/** One metadata patch at a time per thread (see {@link patchThreadMetadata}). */
	private metadataPatchChains = new Map<string, Promise<unknown>>();

	/**
	 * Read-modify-write a thread's metadata, serialized per thread: every writer that patches
	 * metadata after the run (today the last-viewed checkpoint) goes through
	 * here, so two of them landing together cannot each rebuild the object from a stale read
	 * and discard the other's change. The patch sees the freshest snapshot and returns the new
	 * metadata, or null to leave the thread untouched.
	 */
	private patchThreadMetadata(
		threadId: string,
		patch: (metadata: Record<string, unknown>) => Record<string, unknown> | null,
	): Promise<void> {
		const resolvedThreadId = this.normalizeThreadId(threadId);
		const work = async () => {
			const snapshot = await this.chatManager.read(resolvedThreadId, true);
			if (!snapshot) return;
			const metadata = patch({ ...snapshot.metadata });
			if (!metadata) return;
			await this.chatManager.write({
				threadId: snapshot.threadId,
				title: snapshot.title,
				metadata,
				createdAt: snapshot.createdAt,
				updatedAt: snapshot.updatedAt,
			});
		};
		const previous = this.metadataPatchChains.get(resolvedThreadId) ?? Promise.resolve();
		const next = previous.then(work, work);
		this.metadataPatchChains.set(
			resolvedThreadId,
			next.catch(() => undefined),
		);
		return next;
	}

	/**
	 * Generate a title for a thread using only the user's first message.
	 * This can run in parallel with streaming since it doesn't need the AI response.
	 */
	async generateThreadTitleFromUserMessage(
		threadId: string,
		agentId: string,
		userMessage: string,
	): Promise<string | undefined> {
		let resolved: ResolvedRun;
		let agent: Agent;
		try {
			({ agent, resolved } = await this.prepareAgentForStream(agentId));
		} catch (e) {
			Logger.warn("Agent not ready, cannot generate title", e);
			return undefined;
		}

		try {
			const title = await agent.generateTitle(userMessage, resolved);
			if (title) {
				Logger.log(`Generated title for thread ${threadId}: "${title}"`);
				return await this.chatManager.renameChatFile(threadId, title);
			}
		} catch (error) {
			Logger.error(`Error generating title for thread ${threadId}:`, error);
		}
		return undefined;
	}

	/**
	 * Reinitialize the agent with updated settings.
	 * Call this when tool configuration or MCP servers change.
	 */
	async reinitialize(): Promise<void> {
		Logger.log("Reinitializing agent with updated settings...");
		// Settings changed — we need a fresh pass, not a shared in-flight one that
		// may have started with stale settings. Wait for any current init to
		// settle, then run a guaranteed-fresh initialize().
		if (this.initPromise) {
			await this.initPromise.catch(() => {});
		}
		await this.initialize();
		Logger.log("Agent reinitialized successfully");
	}

	async cleanup(): Promise<void> {
		await this.chatManager.flush();

		// Release the MCP global-fetch patch (ref-counted; restores the original
		// fetch when the last holder releases).
		this.mcpFetchPatch?.release();
		this.mcpFetchPatch = null;

		// Cleanup if needed
		this.agent = null;
	}

	/** Open a chat where chats live: the thread's own leaf, the most recent chat, or the place
	 * the last one was (see utils/chatLocation.ts). Reusing the thread's leaf matters beyond
	 * tidiness: a second leaf on the same thread leaves a stale, unmounted-but-registered
	 * .s2b-chat-root behind, which corrupts touch hit-testing on mobile (double-tap bug). */
	private async openInChatLeaf(file: TFile, leaf = pickChatLeaf(this.plugin.app, file)) {
		const workspace = this.plugin.app.workspace;
		if (!leaf) return null;
		await leaf.openFile(file);
		recordFocusedChat(this.plugin.app, leaf);
		await workspace.revealLeaf(leaf);
		workspace.setActiveLeaf(leaf, { focus: true });
		return leaf;
	}

	/** Ask the chat view in `leaf` to focus its composer. Duck-typed so this
	 * module doesn't import the view (and the Svelte tree behind it). */
	private focusChatComposer(leaf: WorkspaceLeaf | null): void {
		const view = leaf?.view as { focusComposer?: () => void } | undefined;
		view?.focusComposer?.();
	}

	/** Open (and reveal) the chat leaf for a given thread path. Used to navigate
	 * to a backgrounded running chat from the busy hint and status-bar indicator. */
	async openChatByThreadId(threadId: string): Promise<void> {
		const file = this.plugin.app.vault.getAbstractFileByPath(threadId);
		if (file instanceof TFile) {
			await this.openInChatLeaf(file);
		}
	}

	async createNewChat(): Promise<string | null> {
		const now = Date.now();

		const data = getData();
		const folder = data.targetFolder;

		// Every new chat starts on the default agent. Each session captures its own
		// selectedAgentId at creation, so no agent rebuild is needed here.
		if (data.selectedAgentId !== data.defaultAgentId) {
			data.selectedAgentId = data.defaultAgentId;
		}

		// Don't pile up unsubmitted "New Chat"s: reuse an empty one, in the leaf a new chat
		// goes to. Skip one another leaf is showing: the user has it open over there and asked
		// for a new chat here, so moving it would yank it out of that leaf (two chat leaves
		// would keep trading it back and forth). With none left to reuse, make a fresh one.
		const app = this.plugin.app;
		const targetFor = (file: TFile) => pickChatLeaf(app, file, { reuseShowing: false });
		const reusable = (threadId: string) => {
			const file = app.vault.getFileByPath(threadId);
			if (!file) return false;
			const showing = findChatLeafShowing(app, file);
			return !showing || showing === targetFor(file);
		};
		const existingNewChat = await this.chatManager.findEmptyNewChatThread(reusable);
		const existingFile = existingNewChat ? app.vault.getFileByPath(existingNewChat) : null;
		if (existingNewChat && existingFile) {
			this.focusChatComposer(await this.openInChatLeaf(existingFile, targetFor(existingFile)));
			return existingNewChat;
		}

		// Ensure folder exists
		if (!(await this.plugin.app.vault.adapter.exists(folder))) {
			await this.plugin.app.vault.createFolder(folder);
		}

		const { path } = await this.chatManager.getUniqueTitlePath(folder, DEFAULT_CHAT_TITLE, "");

		const initialData = {
			threadId: path,
			createdAt: now,
			updatedAt: now,
			checkpoints: {},
			writes: {},
		};

		const compressed = await gzipString(JSON.stringify(initialData));
		await this.plugin.app.vault.adapter.writeBinary(path, toArrayBuffer(compressed));

		this.chatManager.registerNewThread(path);

		const file = this.plugin.app.vault.getAbstractFileByPath(path);
		if (file instanceof TFile) {
			this.focusChatComposer(await this.openInChatLeaf(file));
		}
		return path;
	}

	async getAttachmentDirectory(): Promise<string> {
		return this.chatManager.getAttachmentDirectory();
	}

	async openLatestChat(): Promise<void> {
		const threads = await this.chatManager.listThreads();

		if (threads.length === 0) {
			await this.createNewChat();
			return;
		}

		const latestThread = threads[0];
		const file = this.plugin.app.vault.getAbstractFileByPath(latestThread.threadId);

		if (file && file instanceof TFile) {
			await this.openInChatLeaf(file);
		} else {
			await this.createNewChat();
		}
	}

	/**
	 * Resolve the chat thread that a "attach to chat" action should target, and
	 * reveal it. Prefers a chat view that is already open — the most-recently-used
	 * one (so the note lands in the chat the user was last looking at) — and falls
	 * back to creating a fresh chat thread when none is open. Returns the target
	 * thread path, or null if a chat could not be opened.
	 */
	async resolveOrOpenChatForAttach(): Promise<string | null> {
		const workspace = this.plugin.app.workspace;

		// Prefer an already-open chat, most-recently-used first, so the note is
		// attached to the chat the user was last interacting with, even when the
		// *currently* active leaf isn't a chat (e.g. the user is in a note or the
		// search modal when they trigger the attach).
		const orderedLeaves = chatLeavesByRecency(this.plugin.app);

		for (const leaf of orderedLeaves) {
			const file = (leaf.view as { file?: TFile }).file;
			if (file instanceof TFile) {
				await workspace.revealLeaf(leaf);
				workspace.setActiveLeaf(leaf, { focus: true });
				return file.path;
			}
		}

		// No chat open — create a fresh thread directly.
		return this.createNewChat();
	}
}
