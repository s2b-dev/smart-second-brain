import { type App, Platform, apiVersion, getLanguage } from "obsidian";
import type { AgentManager } from "../../agent/AgentManager";
import type SecondBrainPlugin from "../../main";
import { getProviderTemplate } from "../../providers/index";
import { parsePrivacyMembershipFilter } from "../../lib/views";
import { getData } from "../../stores/dataStore.svelte";
import { BUILT_IN_TOOL_IDS } from "../../types/plugin";
import {
	type DiagnosticsSnapshot,
	installerVersionFromUserAgent,
	osVersionFromUserAgent,
} from "../../utils/diagnostics";
import { getRecentProblems } from "../../utils/logging";

/**
 * The host internals the report reads. None of them are in Obsidian's public API, so each is
 * optional here and a missing one reads as "unknown" rather than throwing.
 */
interface AppInternals {
	plugins?: {
		enabledPlugins?: Set<string>;
		manifests?: Record<string, { name?: string; version?: string } | undefined>;
	};
	customCss?: { theme?: string };
}

function safely<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

function readPlugins(app: App, selfId: string): DiagnosticsSnapshot["plugins"] {
	const registry = (app as App & AppInternals).plugins;
	const enabled = registry?.enabledPlugins;
	if (!enabled) return null;
	return [...enabled]
		.filter((id) => id !== selfId)
		.map((id) => {
			const manifest = registry?.manifests?.[id];
			return { name: manifest?.name || id, version: manifest?.version || "unknown" };
		});
}

function readTheme(app: App): string | null {
	const theme = (app as App & AppInternals).customCss?.theme;
	return typeof theme === "string" ? theme : null;
}

function readOsVersion(): string | null {
	if (Platform.isMobileApp) return osVersionFromUserAgent(navigator.userAgent);
	// Electron adds getSystemVersion to the renderer's `process` (e.g. "14.4.1" on macOS).
	const version = (globalThis as { process?: { getSystemVersion?: () => string } }).process?.getSystemVersion?.();
	return version || osVersionFromUserAgent(navigator.userAgent);
}

function readVaultLocation(app: App): string[] {
	const out = [app.vault.getName()];
	const adapter = app.vault.adapter as { getBasePath?: () => string };
	const basePath = adapter.getBasePath?.();
	if (basePath) out.push(basePath, basePath.replace(/\\/g, "/"));
	return out;
}

/**
 * Gather a diagnostics snapshot from the running plugin. Every read is guarded: a field the
 * host doesn't expose degrades to "unknown" instead of failing the whole report.
 */
export function collectDiagnostics(plugin: SecondBrainPlugin): DiagnosticsSnapshot {
	const app = plugin.app;
	const data = getData();
	const templateName = (providerId: string): string => {
		const meta = data.getProviderMeta(providerId);
		if (!meta) return "unknown provider";
		const name = getProviderTemplate(meta.templateId)?.displayName ?? meta.templateId;
		return meta.directoryId ? `${name} (${meta.directoryId})` : name;
	};

	const agent = safely(() => data.getSelectedAgent(), undefined);
	const skillsService = plugin.skillsService;
	const skillsOn = safely(() => {
		const agentManager = plugin.agentManager as AgentManager | undefined;
		if (!agent || !agentManager || !skillsService?.isDiscovered()) return null;
		return [...skillsService.getCachedSkills()]
			.filter(([name, meta]) => agentManager.isSkillActive(agent, name, meta))
			.map(([name]) => name)
			.sort((a, b) => a.localeCompare(b));
	}, null);
	const toolsOff = agent ? BUILT_IN_TOOL_IDS.filter((id) => agent.toolsConfig[id]?.enabled === false) : [];

	const privacy = safely(
		() => {
			const parsed = parsePrivacyMembershipFilter(data.privacyFilter);
			const hasListedNotes =
				parsed.isAdvanced || parsed.draft.manualPaths.length > 0 || parsed.draft.autoIncludeRules.length > 0;
			return { mode: data.privacyMode, hasListedNotes };
		},
		{ mode: data.privacyMode, hasListedNotes: false },
	);

	return {
		build: {
			pluginVersion: plugin.manifest.version,
			appVersion: apiVersion,
			installerVersion: Platform.isMobileApp
				? null
				: safely(() => installerVersionFromUserAgent(navigator.userAgent), null),
			platform: Platform,
			osVersion: safely(readOsVersion, null),
			language: safely(() => getLanguage(), ""),
			verboseLogging: data.isVerbose,
		},
		plugins: safely(() => readPlugins(app, plugin.manifest.id), null),
		theme: safely(() => readTheme(app), null),
		setup: {
			providers: data.getConfiguredProviders().map(templateName),
			chatModel: agent?.chatModel ? `${templateName(agent.chatModel.provider)} · ${agent.chatModel.model}` : null,
			indexes: data.embeddingIndexes.map((index) => ({
				provider: templateName(index.provider),
				model: index.model,
				documentCount: index.documentCount,
				lastBuiltAt: index.lastBuiltAt,
				usedForSearch: data.searchEmbedIndex === index.id,
				usedForGraph: data.graphEmbedIndex === index.id,
			})),
			privacy,
			skillsOn,
			toolsOff: [...toolsOff],
		},
		problems: getRecentProblems(),
		redact: [...safely(() => data.getSensitiveStrings(), []), ...safely(() => readVaultLocation(app), [])],
	};
}
