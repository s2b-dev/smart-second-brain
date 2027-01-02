/**
 * Vector Store Service
 *
 * Main orchestration service for the embedding-based vector store.
 * Manages multiple indexes (one per embedding model), indexing, search,
 * and export/import via native file dialogs.
 */

import type { EmbeddingsInterface } from "@langchain/core/embeddings";
import { decode, encode } from "@msgpack/msgpack";
import { Notice, Platform, TFile, getAllTags } from "obsidian";
import { hydrateEmbeddingModel } from "../lib/modelMetadataNormalizer";
import type SecondBrainPlugin from "../main";
import { getOllamaModelsCache } from "../providers/ollamaModels";
import { fetchOpenRouterModels } from "../providers/openrouterModels";
import { hasCompatibleModelInfo } from "../providers/openaiCompatibleModels";
import { hasGeminiModelInfo } from "../providers/googleModels";
import { hasLmStudioModels } from "../providers/lmstudioModels";
import { getRegistry } from "../providers/registry";
import {
	BULK_CHECKPOINT_INTERVAL,
	BulkAttemptMarker,
	bulkBatchPauseMs,
	bulkCheckpointPauseMs,
	bulkPause,
	orderForBulkIndexing,
	scheduleBulkRun,
} from "../search/bulkPacing";
import { describeBulkProgress } from "../search/bulkProgress";
import { ensureProviderRegistered } from "../providers/registrySync";
import { getData } from "../stores/dataStore.svelte";
import { chunkText, type TextChunk, textSize } from "../utils/chunkText";
import {
	DRAWING_MODIFY_DEBOUNCE_MS,
	getEmbeddableVaultFiles,
	hasNoEmbeddableText,
	isEmbeddableFile,
	needsExtraction,
	isExcalidrawPath,
	readIndexableContent,
} from "../utils/fileFiltering";
import { Logger } from "../utils/logging";
import { matchesPathPrefix } from "../utils/pathUtils";
import {
	isConnectionRefusedError,
	isDocumentRejectionError,
	isInputTooLargeError,
	isProviderUnreachableError,
	isRateLimitError,
	isRequestTimeoutError,
} from "../lib/transportErrors";
import {
	configureEmbedIndexAction,
	settingsAction,
	showActionNotice,
	showSettingsLinkNotice,
} from "../utils/actionNotice";
import { StartupProfiler } from "../utils/startupProfiler";
import {
	getDefaultEmbeddingBatchSize,
	hasFullEmbeddingBatch,
	normalizeEmbeddingBatchSize,
	takeEmbeddingBatch,
} from "./batchSize";
import { aggregateChunksToNotes } from "./chunkAggregation";
import { documentPrefixLength, formatRetrievalDocument, formatRetrievalQuery } from "./queryInstruction";
import { createVectorStore } from "./storeFactory";
import {
	type DefaultEmbedModel,
	type DocumentVector,
	INDEX_VERSION,
	type IndexingProgress,
	type IndexingReport,
	type SearchFilter,
	type SerializedIndex,
	type SkipReason,
	type SkippedFile,
	type VectorSearchResult,
	type VectorStore,
	deleteDatabase,
	getDbName,
	makeChunkId,
	sanitizeIndexId,
} from "./types";
import { t } from "../i18n";

// ── Electron dialog helpers (Obsidian desktop) ────────────────────────

interface DialogFilter {
	name: string;
	extensions: string[];
}

/**
 * Require a Node.js built-in module from Electron's renderer process.
 * Works in Obsidian desktop where `require` is exposed on `window`.
 */
function requireNodeModule<T>(id: string): T {
	const globalWithRequire = window as { require?: (id: string) => unknown };
	if (typeof globalWithRequire.require !== "function") {
		throw new Error(`Node module "${id}" is not available in this environment.`);
	}
	return globalWithRequire.require(id) as T;
}

/**
 * Show a native "Save As" dialog and return the chosen file path, or null if
 * the user cancelled.
 */
function showSaveDialog(options: {
	title?: string;
	defaultPath?: string;
	filters?: DialogFilter[];
}): string | null {
	const { remote } = requireNodeModule<{
		remote: {
			dialog: {
				showSaveDialogSync: (options: {
					title?: string;
					defaultPath?: string;
					filters?: DialogFilter[];
				}) => string | undefined;
			};
		};
	}>("electron");
	const result = remote.dialog.showSaveDialogSync({
		title: options.title,
		defaultPath: options.defaultPath,
		filters: options.filters,
	});
	return result ?? null;
}

/**
 * Show a native "Open File" dialog and return the chosen file paths, or null
 * if the user cancelled.
 */
function showOpenDialog(options: {
	title?: string;
	filters?: DialogFilter[];
	properties?: string[];
}): string[] | null {
	const { remote } = requireNodeModule<{
		remote: {
			dialog: {
				showOpenDialogSync: (options: {
					title?: string;
					filters?: DialogFilter[];
					properties?: string[];
				}) => string[] | undefined;
			};
		};
	}>("electron");
	const result = remote.dialog.showOpenDialogSync({
		title: options.title,
		filters: options.filters,
		properties: options.properties,
	});
	return result ?? null;
}

/** Default max input tokens for embedding models when metadata is unavailable */
const DEFAULT_EMBED_MAX_INPUT_TOKENS = 8191;

/** Debounce delay before re-embedding a modified file (ms) */
const MODIFY_DEBOUNCE_MS = 5_000;

/**
 * How long chunk sizing waits for an OpenAI-compatible endpoint's model discovery before
 * using the fallback budget. Discovery hits `/v1/models`, which can stall while the
 * embeddings route works; indexing must not stall with it.
 */
const EMBED_LIMITS_DISCOVERY_WAIT_MS = 5_000;

/** How often chunk sizing re-reads LM Studio's loaded context lengths. */
const LMSTUDIO_LIMITS_REFRESH_MS = 60_000;

/**
 * Chars per token for sizing chunks against a model's input cap.
 *
 * Four is the usual English-prose figure, but a chunk budget has to hold for
 * dense content too — JSON, code and tables tokenize at 2–3 chars per token —
 * and an overshoot is a rejected (or silently truncated) chunk. Chinese,
 * Japanese and Korean are denser still; `textSize` weighs those characters. Estimating low costs a few more, smaller chunks
 * on prose; estimating high dropped whole notes from the index (#485).
 */
const CHARS_PER_TOKEN = 3;

/**
 * Ceiling on one document chunk, in tokens, whatever the model's input window.
 *
 * The window says how much a model *can* take, not how much a chunk *should*
 * hold. Sizing chunks to it meant a ~24k-char chunk for every 8191-token model
 * (and the fallback for any model with no metadata), which hurt twice: a vector
 * averaged over that much text matches no specific query well, and a local
 * server embedding a batch of them (a 0.6B MLX model behind oMLX) blew through
 * the request timeout on every batch until indexing stopped as "unreachable"
 * (#543, #544). 2048 tokens is still roomy for a section; models with smaller
 * windows keep their own, smaller limit.
 */
const MAX_EMBED_CHUNK_TOKENS = 2048;

/** Smallest chunk budget tried for a note the provider rejects as too large (~128 tokens). */
const MIN_EMBED_CHUNK_CHARS = 384;

/**
 * Over-fetch factor for semantic search. A note is stored as one vector per
 * section, so several of a note's chunks can occupy adjacent result slots; we
 * request more raw neighbors than `topK` and aggregate to distinct notes
 * afterwards so `topK` still yields `topK` distinct notes.
 *
 * This also feeds `aggregateChunksToNotes`: a note's *supporting* chunks only
 * count toward its score if they were actually retrieved, so under-fetching
 * silently degrades aggregation into first-hit-wins. Section-aware chunking
 * raised the fixture corpus from 337 chunks to 2611 (~7.7 chunks per note), so
 * the previous factor of 4 no longer covered a note's own sections.
 */
const CHUNK_OVERFETCH = 10;

let instance: VectorStoreService | null = null;
let pendingInstance: VectorStoreService | null = null;
let pendingInitPromise: Promise<void> | null = null;

/**
 * Get the singleton VectorStoreService instance.
 * Must call initialize() first.
 */
export function getVectorStoreService(): VectorStoreService {
	if (!instance) {
		throw new Error("VectorStoreService not initialized. Call initialize() first.");
	}
	return instance;
}

/**
 * Check if the VectorStoreService has been initialized.
 */
export function isVectorStoreInitialized(): boolean {
	return instance !== null;
}

/**
 * Wait for the VectorStoreService to finish initializing.
 * Resolves immediately if already initialized, or waits for the pending init.
 * Returns true if initialization succeeded, false otherwise.
 */
export async function waitForVectorStore(): Promise<boolean> {
	if (instance) return true;
	if (pendingInitPromise) {
		await pendingInitPromise;
		return instance !== null;
	}
	return false;
}

/**
 * Wait for a specific index instance to be available.
 * Unlike waitForVectorStore(), this does not wait for unrelated indexes.
 */
export async function waitForVectorStoreIndex(indexId?: string | null): Promise<boolean> {
	if (!indexId) return false;

	const service = instance ?? pendingInstance;
	if (!service) return false;

	try {
		await service.getOrCreateInstance(indexId);
		return true;
	} catch (error) {
		Logger.error(`[VectorStore] Failed to initialize index ${indexId}:`, error);
		return false;
	}
}

/**
 * Per-index state container. Each embedding model gets its own instance
 * with separate storage, sync manager, and progress tracking.
 */
interface IndexInstance {
	indexId: string;
	store: VectorStore;
	embeddings: EmbeddingsInterface | null;
	currentProviderId: string | null;
	currentModelId: string | null;
	/**
	 * Registry credential generation the cached `embeddings` was built at.
	 *
	 * The instance snapshots its resolved auth at construction, so provider/model id
	 * equality is not enough to reuse it — an edited API key or baseUrl produces the
	 * same ids while invalidating the instance. Mirrors the `authGen` term in
	 * `AgentManager.buildRunnableCacheKey`, which fixed the identical staleness on
	 * the chat side.
	 */
	currentAuthGeneration: number | null;
	hasValidatedThisSession: boolean;
	/** A startup validation is scheduled (see `scheduleValidation`) and has not run yet. */
	validationScheduled: boolean;
	/** A full build (`buildFullIndex`) is in progress. Validation runs set only `progress.isIndexing`. */
	isIndexing: boolean;
	/** The full build in flight, so a second caller joins it instead of racing it. */
	buildPromise: Promise<void> | null;
	/**
	 * The bulk run in flight — a full build or a validation's catch-up — so a
	 * caller about to clear the store can abort it and wait for it to stop
	 * writing (`stopBulkRun`). `buildPromise` covers only the build.
	 */
	activeBulkRun: Promise<unknown> | null;
	/**
	 * Notes the provider rejected, keyed by path with the mtime they failed at.
	 * A note in here is left out of validation until its mtime changes, so a
	 * deterministic rejection (a content filter, a chunk the server refuses) is
	 * not retried on every launch — with a `Notice` each time. Mirrored in the
	 * index config (`EmbeddingIndexConfig.failedNotes`) so it survives restarts;
	 * `clearStore` drops it, so a rebuild tries everything again.
	 */
	failedNotes: Map<string, number>;
	/**
	 * Notes with no text to embed, keyed by path with the mtime they were read
	 * at. Embedding one would store a title-only vector — noise-floor similarity
	 * against any query — so it is left out, and remembered like `failedNotes`
	 * so validation does not re-read it on every launch. That matters for
	 * Excalidraw drawings: most never get text beside the drawing, and reading
	 * one means reading its whole scene (#541). Mirrored in
	 * `EmbeddingIndexConfig.emptyNotes`.
	 */
	emptyNotes: Map<string, number>;
	progress: IndexingProgress;
	/** Timestamp (ms) when the current indexing run started, for ETA estimation */
	indexingStartedAt: number | null;
	/** `indexed` count when the current run started, so ETA measures only this run's rate */
	indexingStartCount: number;
	/** Timestamp (ms) the run entered its extraction tail; the ETA then measures that phase alone. */
	extractionStartedAt: number | null;
	abortController: AbortController | null;
	maxInputTokensCache: {
		provider: string;
		model: string;
		maxInputTokens: number;
	} | null;
	report: IndexingReport | null;
}

/**
 * Status label for an index row: the date it was last built, or why it has none.
 *
 * A build that was cancelled or interrupted never sets `lastBuiltAt`, but the
 * notes it wrote are persisted at every checkpoint and searchable. Reporting
 * that as "Never built" beside a live note count reads as a contradiction (#466).
 */
export function formatIndexBuildStatus(lastBuiltAt: number | null | undefined, documentCount: number): string {
	if (lastBuiltAt) return new Date(lastBuiltAt).toLocaleDateString();
	return documentCount > 0 ? "Build incomplete" : "Never built";
}

/**
 * The subset of a cached embeddings instance's identity that decides reuse.
 * Structural so the predicate below can be exercised without an IndexInstance.
 */
export interface CachedEmbeddingsIdentity {
	providerId: string | null;
	modelId: string | null;
	/** Registry credential generation the instance was built at. */
	authGeneration: number | null;
}

/**
 * Whether a cached embeddings instance can be reused for `want`.
 *
 * Extracted from `getEmbeddingsForInstance` so the rule is directly testable:
 * the method itself is private and reachable only through index initialization,
 * which made the credential check unverifiable by mutation — the guard could be
 * deleted without failing a single test.
 *
 * The `authGeneration` term is the load-bearing one. An embeddings instance
 * snapshots its resolved auth at construction, and index instances live for the
 * whole plugin session, so provider/model equality alone would keep serving an
 * instance built with a rotated-away API key or a stale baseUrl. That fails
 * silently — an embed call just 401s or returns nothing — until Obsidian
 * restarts. Same defect the `authGen` term fixed in the agent's runnable cache.
 */
export function canReuseCachedEmbeddings(
	cached: CachedEmbeddingsIdentity,
	want: { provider: string; model: string },
	currentAuthGeneration: number,
): boolean {
	return (
		cached.providerId === want.provider &&
		cached.modelId === want.model &&
		cached.authGeneration === currentAuthGeneration
	);
}

export interface ValidationProgressCountsInput {
	eligibleFileCount: number;
	pendingFileCount: number;
	validPendingFileCount: number;
}

export function summarizeValidationProgressCounts({
	eligibleFileCount,
	pendingFileCount,
	validPendingFileCount,
}: ValidationProgressCountsInput): { startingIndexedCount: number; totalCount: number } {
	const normalizedEligible = Math.max(eligibleFileCount, 0);
	const normalizedPending = Math.max(Math.min(pendingFileCount, normalizedEligible), 0);
	const normalizedValidPending = Math.max(Math.min(validPendingFileCount, normalizedPending), 0);
	const startingIndexedCount = normalizedEligible - normalizedPending;

	return {
		startingIndexedCount,
		totalCount: startingIndexedCount + normalizedValidPending,
	};
}

/**
 * The mtime to store with a note's vectors: read *before* the content is.
 *
 * Obsidian updates `TFile.stat` in place, so reading it when the row is
 * written — after the embedding round trip, the batch fill and the pacing
 * pause — stamps a note edited in that window with its *new* mtime over its
 * *old* content. Validation then compares equal mtimes and never repairs it.
 * Reading the stamp first fails the other way: an edit that lands during the
 * read leaves a stored mtime older than the file's, and the next validation
 * re-indexes the note. That is the direction we can recover from.
 */
export function stampForRead(file: Pick<TFile, "stat">): number {
	return file.stat.mtime;
}

/** One chunk of a note queued for embedding. */
interface ChunkEntry {
	file: TFile;
	/** The note's mtime as of the read that produced `embedText` — see `stampForRead`. */
	mtime: number;
	chunkIndex: number;
	embedText: string;
}

/** Report accumulated by a full build; validation runs pass none. */
interface BulkEmbedReport {
	indexedFiles: string[];
	skippedFiles: SkippedFile[];
}

interface BulkEmbedOptions {
	/** Notes already indexed before this run; `indexed` starts here. */
	startingIndexedCount: number;
	/** Notes counted as skipped before the loop starts (excluded, privacy). */
	preFilterSkipped: number;
	notice: Notice | null;
	report?: BulkEmbedReport;
}

interface BulkEmbedOutcome {
	indexedChunks: number;
	/** The run was aborted (user cancel, index deleted, provider unreachable). */
	cancelled: boolean;
}

/**
 * Main service for embedding-based vector search.
 * Manages multiple indexes, one per embedding model.
 */
export class VectorStoreService {
	private readonly plugin: SecondBrainPlugin;
	private readonly instances: Map<string, IndexInstance> = new Map();
	private readonly initializingInstances = new Map<string, Promise<IndexInstance>>();
	private readonly progressListeners = new Map<string, Set<(progress: IndexingProgress) => void>>();
	private readonly modifyTimers = new Map<string, number>();
	/** OpenAI-compatible providers whose model discovery chunk sizing started / saw finish. */
	private readonly startedEmbedLimits = new Set<string>();
	private readonly settledEmbedLimits = new Set<string>();
	/** When each LM Studio provider's listing was last refreshed for chunk sizing. */
	private readonly lmStudioLimitsRefreshedAt = new Map<string, number>();
	private isInitialized = false;
	private readonly vaultId: string;
	/** Crash-backoff marker for scheduled bulk runs (`s2b-embedding-bulk-attempts`, vault-scoped). */
	private readonly bulkAttempts: BulkAttemptMarker;

	private constructor(plugin: SecondBrainPlugin) {
		this.plugin = plugin;
		this.vaultId = getData().vaultSlug;
		this.bulkAttempts = new BulkAttemptMarker("embedding", plugin.app);
	}

	/** Promise tracking initialization, awaited by cleanup to avoid closing mid-init. */
	private initPromise: Promise<void> | null = null;
	private unsubscribePrivacy: (() => void) | null = null;
	private unsubscribeContentIndexing: (() => void) | null = null;
	private unsubscribeRename: (() => void) | null = null;

	/**
	 * A provider was renamed, so every index it owns has a new id — and the
	 * IndexedDB name derives from the id. Left alone, the vectors stayed behind
	 * under the old name as an orphan and the index rebuilt from scratch, with
	 * nothing telling the user why. Each such index now adopts its old database
	 * (`VectorStore.adoptDatabase`), after any instance still open under the old
	 * id is stopped and closed. Awaited by `renameProvider`, so the index is in
	 * place before anything opens it under the new id. Never throws: a failed
	 * adoption is logged and the index rebuilds, as it always did.
	 */
	private async adoptRenamedIndexes(oldProviderId: string, newProviderId: string): Promise<void> {
		for (const config of getData().embeddingIndexes) {
			if (config.provider !== newProviderId) continue;
			const oldIndexId = `${oldProviderId}:${config.model}`;
			try {
				const old = this.instances.get(oldIndexId);
				if (old) {
					await this.stopBulkRun(old);
					this.instances.delete(oldIndexId);
					await old.store.close();
				}
				const store = createVectorStore(this.vaultId, config.id);
				let adopted = false;
				try {
					adopted = await store.adoptDatabase(oldIndexId);
				} finally {
					await store.close();
				}
				Logger.log(
					adopted
						? `[VectorStore] Moved the vectors of ${oldIndexId} to ${config.id}`
						: `[VectorStore] No stored vectors to move from ${oldIndexId} to ${config.id}`,
				);
				if (old || this.isActiveIndex(config.id)) await this.getOrCreateInstance(config.id);
			} catch (error) {
				Logger.error(`[VectorStore] Could not move the vectors of ${oldIndexId} to ${config.id}:`, error);
			}
		}
	}

	/**
	 * Mark every open index as needing validation and schedule it. Validation
	 * compares the index against the vault *as filtered now*, so a note that
	 * just became private is removed as an orphan and one that just became
	 * allowed is embedded as missing.
	 */
	private revalidateAll(): void {
		for (const inst of this.instances.values()) {
			inst.hasValidatedThisSession = false;
			this.scheduleValidation(inst);
		}
	}

	/**
	 * Create an IndexInstance for the given index ID.
	 */
	private createInstance(indexId: string): IndexInstance {
		const store = createVectorStore(this.vaultId, indexId);

		return {
			indexId,
			store,
			embeddings: null,
			currentProviderId: null,
			currentModelId: null,
			currentAuthGeneration: null,
			hasValidatedThisSession: false,
			validationScheduled: false,
			isIndexing: false,
			buildPromise: null,
			activeBulkRun: null,
			failedNotes: new Map(Object.entries(getData().getEmbeddingIndex(indexId)?.failedNotes ?? {})),
			emptyNotes: new Map(Object.entries(getData().getEmbeddingIndex(indexId)?.emptyNotes ?? {})),
			progress: {
				isIndexing: false,
				total: 0,
				indexed: 0,
				skipped: 0,
				currentFile: null,
				percentage: 0,
				etaMs: null,
			},
			indexingStartedAt: null,
			indexingStartCount: 0,
			extractionStartedAt: null,
			abortController: null,
			maxInputTokensCache: null,
			report: null,
		};
	}

	/**
	 * Initialize the VectorStoreService singleton.
	 */
	static async initialize(plugin: SecondBrainPlugin): Promise<VectorStoreService> {
		if (instance) {
			Logger.warn("[VectorStore] Already initialized");
			return instance;
		}

		if (pendingInstance) {
			Logger.warn("[VectorStore] Initialization already in progress");
			if (pendingInitPromise) {
				await pendingInitPromise;
			}
			return instance ?? pendingInstance;
		}

		const service = new VectorStoreService(plugin);
		pendingInstance = service;
		service.initPromise = service.init();
		try {
			await service.initPromise;
			instance = service;
			return service;
		} finally {
			if (pendingInstance === service) {
				pendingInstance = null;
			}
		}
	}

	/**
	 * Start VectorStoreService initialization in the background.
	 * Returns the service immediately for cleanup purposes.
	 * isVectorStoreInitialized() will return false until init completes.
	 */
	static startInitialize(plugin: SecondBrainPlugin): VectorStoreService {
		if (instance) {
			Logger.warn("[VectorStore] Already initialized");
			return instance;
		}

		if (pendingInstance) {
			Logger.warn("[VectorStore] Initialization already in progress");
			return pendingInstance;
		}

		const service = new VectorStoreService(plugin);
		pendingInstance = service;
		pendingInitPromise = service
			.init()
			.then(() => {
				instance = service;
			})
			.catch((error) => {
				if (instance === service) {
					instance = null;
				}
				Logger.error("[VectorStore] Background initialization failed:", error);
			})
			.finally(() => {
				if (pendingInstance === service) {
					pendingInstance = null;
				}
				pendingInitPromise = null;
			});
		service.initPromise = pendingInitPromise;
		return service;
	}

	/**
	 * Internal initialization.
	 *
	 * Only the search index is brought up at boot. The graph index is opened —
	 * and validated against the vault — when the graph view first asks for it
	 * (`getOrCreateInstance`, via `waitForVectorStoreIndex`): opening it costs a
	 * worker, a vault scan and, for every missing or stale note, a provider
	 * round trip, on every launch, for a view that may not be opened that
	 * session. The view's first scan can therefore run against rows the
	 * validation has not repaired yet; it watches the index's progress and
	 * rebuilds when the run ends (`SmartGraphView`). When both purposes point
	 * at the same model there is one instance and the search side opens it.
	 *
	 * Desktop opens the search index right away. Mobile opens nothing at boot:
	 * opening an index spawns its worker and loads the id maps, and the first
	 * write or search then rehydrates the HNSW graph — the whole vector set,
	 * resident in the WebContent process — which is the #432 kill zone when it
	 * lands in the boot spike. Every consumer already goes through
	 * `getOrCreateInstance`, so whatever comes first opens it: the first search,
	 * an explicit reindex, or the delayed catch-up scheduled here (which waits
	 * out the boot spike and backs off after crashed attempts, like the lexical
	 * build).
	 */
	private async init(): Promise<void> {
		try {
			const data = getData();
			const searchIndex = data.searchEmbedIndex;

			if (searchIndex && Platform.isMobile) {
				Logger.log("[VectorStore] Mobile: deferring open of the search index to first use");
				scheduleBulkRun("VectorStore", this.bulkAttempts, () => this.catchUpDeferredIndexes([searchIndex]));
			} else if (searchIndex) {
				await this.initializeInstance(searchIndex);
			}

			// Register vault events
			this.registerEvents();
			// Which notes an index may hold depends on the privacy rules and on the
			// provider's trust; when either changes, every open index is out of
			// date in both directions (notes to drop, notes now allowed in).
			this.unsubscribePrivacy = data.onPrivacyRulesChange(() => this.revalidateAll());
			// The same holds for which file groups have their contents indexed.
			this.unsubscribeContentIndexing = data.onContentIndexingChange(() => this.revalidateAll());
			this.unsubscribeRename = data.onProviderRenamed((oldId, newId) => this.adoptRenamedIndexes(oldId, newId));

			this.isInitialized = true;
			Logger.log("[VectorStore] Initialized");
		} catch (error) {
			Logger.error("[VectorStore] Initialization failed:", error);
			throw error;
		}
	}

	private async initializeInstance(indexId: string): Promise<IndexInstance> {
		// Return existing if already open
		const existing = this.instances.get(indexId);
		if (existing) return existing;

		const pending = this.initializingInstances.get(indexId);
		if (pending) return pending;

		const initPromise = (async () => {
			const initStart = performance.now();
			const inst = this.createInstance(indexId);

			// Open IndexedDB — this is the sole persistence layer
			await StartupProfiler.measure(`vectorstore:open[${indexId}]`, () => inst.store.open());

			const [provider = "", ...modelParts] = indexId.split(":");
			const model = modelParts.join(":");

			const runtimeMeta = await inst.store.getMetadata();
			const versionCurrent = runtimeMeta !== null && runtimeMeta.version >= INDEX_VERSION;
			const runtimeMatches =
				runtimeMeta !== null &&
				runtimeMeta.documentCount > 0 &&
				runtimeMeta.providerId === provider &&
				runtimeMeta.modelId === model &&
				versionCurrent;

			if (runtimeMatches && runtimeMeta) {
				inst.currentProviderId = runtimeMeta.providerId;
				inst.currentModelId = runtimeMeta.modelId;
				this.recordDimensions(indexId, runtimeMeta.dimensions);

				Logger.log(
					`[VectorStore] Loaded index for ${indexId} from IDB (${runtimeMeta.documentCount} documents)`,
				);
			} else if (
				runtimeMeta &&
				(runtimeMeta.providerId !== provider || runtimeMeta.modelId !== model || !versionCurrent)
			) {
				const why = !versionCurrent
					? `schema v${runtimeMeta.version} < v${INDEX_VERSION} (pre-chunking)`
					: "model mismatch";
				Logger.log(`[VectorStore] Clearing index for ${indexId} (${why}), will rebuild on next use`);
				await this.clearStore(inst);
			}

			// The settings row reads a cached count from plugin data, which only the
			// runs above keep current. A build interrupted by a quit or reload never
			// reached its final checkpoint, so bring the cache up to date from what
			// the store actually holds before the row can render (#466).
			await this.notifyStatsChanged(inst);

			this.instances.set(indexId, inst);
			Logger.info(`[VectorStore] Init ${indexId}: ${Math.round(performance.now() - initStart)}ms`);
			// Every opened instance gets validated against the vault (missing, stale
			// and orphaned notes) — after the platform's bulk start delay.
			this.scheduleValidation(inst);
			return inst;
		})();

		this.initializingInstances.set(indexId, initPromise);
		try {
			return await initPromise;
		} finally {
			this.initializingInstances.delete(indexId);
		}
	}

	/**
	 * Get or create an instance for the given index ID.
	 * Lazily initializes instances when first accessed.
	 */
	async getOrCreateInstance(indexId: string): Promise<IndexInstance> {
		const existing = this.instances.get(indexId);
		if (existing) return existing;
		return this.initializeInstance(indexId);
	}

	/**
	 * Schedule the startup completeness validation of an open instance.
	 *
	 * Desktop runs it at once (next macrotask, after layout-ready). Mobile waits
	 * out the boot spike and backs off after crashed attempts — `scheduleBulkRun`
	 * and `BulkAttemptMarker` explain the measurements. One pending validation per
	 * instance; a no-op once the instance has validated this session.
	 */
	private scheduleValidation(inst: IndexInstance): void {
		if (inst.hasValidatedThisSession || inst.validationScheduled) return;
		inst.validationScheduled = true;
		this.plugin.app.workspace.onLayoutReady(() => {
			scheduleBulkRun("VectorStore", this.bulkAttempts, async () => {
				inst.validationScheduled = false;
				// Deleted or closed in the meantime.
				if (this.instances.get(inst.indexId) !== inst) return;
				await this.validateIndexOnStartup(inst);
			});
		});
	}

	/**
	 * Mobile boot catch-up: open the indexes that were deferred at init and
	 * validate them, in sequence so two graphs are never rehydrated at once. An
	 * index deselected since boot is left closed. Runs after the bulk start delay.
	 */
	private async catchUpDeferredIndexes(indexIds: Iterable<string>): Promise<void> {
		for (const indexId of indexIds) {
			if (!this.isActiveIndex(indexId)) continue;
			try {
				const inst = await this.getOrCreateInstance(indexId);
				await this.validateIndexOnStartup(inst);
			} catch (error) {
				Logger.error(`[VectorStore] Deferred open of ${indexId} failed:`, error);
			}
		}
	}

	/**
	 * Remember an index's vector width in plugin data, where the settings UI can
	 * read it without opening the index (on mobile that would spawn its worker).
	 */
	private recordDimensions(indexId: string, dimensions: number): void {
		if (!(dimensions > 0)) return;
		const data = getData();
		if (data.getEmbeddingIndex(indexId)?.dimensions === dimensions) return;
		data.updateEmbeddingIndexStats(indexId, { dimensions });
	}

	private async getEmbeddingMaxInputTokens(
		inst: IndexInstance,
		defaultModel: DefaultEmbedModel | null,
	): Promise<number> {
		if (!defaultModel) {
			return DEFAULT_EMBED_MAX_INPUT_TOKENS;
		}

		// LM Studio's limit is the length the model is *loaded* with, which changes when the user
		// reloads it. Keep the listing fresh and don't memoize, so the next note is chunked to the
		// current limit; hydration only reads the discovery cache, so recomputing is cheap.
		const isLmStudio = getData().getProviderTemplateId(defaultModel.provider) === "lmstudio";
		if (isLmStudio && hasLmStudioModels(defaultModel.provider)) {
			this.refreshLmStudioLimits(defaultModel.provider);
		}

		if (
			!isLmStudio &&
			inst.maxInputTokensCache?.provider === defaultModel.provider &&
			inst.maxInputTokensCache.model === defaultModel.model
		) {
			return inst.maxInputTokensCache.maxInputTokens;
		}

		const openRouterData = defaultModel.provider === "openrouter" ? await fetchOpenRouterModels() : null;
		const templateId = getData().getProviderTemplateId(defaultModel.provider);

		// An OpenAI-compatible endpoint's, Gemini's or LM Studio's limits arrive with its model
		// discovery, which may not have run yet this early in startup. Start it (once) and wait a
		// bounded time; until it lands, size from the fallback without memoizing it, so the real
		// limit applies once known. Gemini needs it most: gemini-embedding-001 takes 2048 tokens,
		// a quarter of the fallback.
		let limitsPending = false;
		if (
			(templateId === "openai-compatible" && !hasCompatibleModelInfo(defaultModel.provider)) ||
			(templateId === "google" && !hasGeminiModelInfo(defaultModel.provider)) ||
			(templateId === "lmstudio" && !hasLmStudioModels(defaultModel.provider))
		) {
			limitsPending = await this.awaitEmbedLimitsDiscovery(defaultModel.provider);
		}

		const ollamaData =
			defaultModel.provider === "ollama"
				? (() => {
						const ollamaAuth = getData().getResolvedProviderAuth("ollama");
						if (!ollamaAuth?.baseUrl) return null;
						return getOllamaModelsCache(ollamaAuth.baseUrl);
					})()
				: null;

		const metadata = hydrateEmbeddingModel(defaultModel.provider, defaultModel.model, {
			openRouterData,
			ollamaData,
			templateId,
		});

		if (!limitsPending && !isLmStudio) {
			inst.maxInputTokensCache = {
				provider: defaultModel.provider,
				model: defaultModel.model,
				maxInputTokens: metadata.maxInputTokens,
			};
		}

		return metadata.maxInputTokens;
	}

	/** Re-lists an LM Studio provider's models in the background, at most once a minute. */
	private refreshLmStudioLimits(providerId: string): void {
		const now = Date.now();
		if (now - (this.lmStudioLimitsRefreshedAt.get(providerId) ?? 0) < LMSTUDIO_LIMITS_REFRESH_MS) return;
		this.lmStudioLimitsRefreshedAt.set(providerId, now);
		void (async () => {
			try {
				if (ensureProviderRegistered(getData(), providerId)) {
					await getRegistry().discoverModels(providerId);
				}
			} catch (error) {
				Logger.warn("[VectorStore] LM Studio model refresh failed; keeping the last known limit:", error);
			}
		})();
	}

	/** True while chunk sizing for this provider runs on a fallback awaiting its discovery. */
	private isEmbedLimitProvisional(providerId: string): boolean {
		return this.startedEmbedLimits.has(providerId) && !this.settledEmbedLimits.has(providerId);
	}

	/**
	 * Run an OpenAI-compatible or Gemini provider's model discovery for its embedding limits, waiting at
	 * most `EMBED_LIMITS_DISCOVERY_WAIT_MS`. Only the call that starts discovery waits; later
	 * ones return at once while it is still out. Returns true while it is still out, so the
	 * caller knows its fallback is provisional. A failed discovery counts as settled: the
	 * fallback is then all there is, and retrying on every batch would only repeat the failure.
	 */
	private async awaitEmbedLimitsDiscovery(providerId: string): Promise<boolean> {
		if (this.startedEmbedLimits.has(providerId)) return this.isEmbedLimitProvisional(providerId);
		this.startedEmbedLimits.add(providerId);

		const discovery = (async () => {
			try {
				if (ensureProviderRegistered(getData(), providerId)) {
					await getRegistry().discoverModels(providerId);
				}
			} catch (error) {
				Logger.warn("[VectorStore] Embedding model discovery failed; sizing chunks from the fallback:", error);
			} finally {
				this.settledEmbedLimits.add(providerId);
			}
		})();

		let timer: number | undefined;
		const timedOut = new Promise<void>((resolve) => {
			timer = window.setTimeout(resolve, EMBED_LIMITS_DISCOVERY_WAIT_MS);
		});
		await Promise.race([discovery, timedOut]);
		window.clearTimeout(timer);
		return this.isEmbedLimitProvisional(providerId);
	}

	private async getMaxEmbeddingContentLength(
		inst: IndexInstance,
		defaultModel: DefaultEmbedModel | null,
	): Promise<number> {
		const maxInputTokens = await this.getEmbeddingMaxInputTokens(inst, defaultModel);
		return maxInputTokens * CHARS_PER_TOKEN;
	}

	/** Upper bound on one document chunk: the model window, capped at `MAX_EMBED_CHUNK_TOKENS`. */
	private async getMaxEmbeddingChunkLength(
		inst: IndexInstance,
		defaultModel: DefaultEmbedModel | null,
	): Promise<number> {
		const maxInputTokens = await this.getEmbeddingMaxInputTokens(inst, defaultModel);
		// The document prefix (`embedDocumentsFor`) rides on every chunk, so the
		// chunk itself gets that much less of the window.
		const prefix = defaultModel ? documentPrefixLength(defaultModel.model) : 0;
		return Math.min(maxInputTokens, MAX_EMBED_CHUNK_TOKENS) * CHARS_PER_TOKEN - prefix;
	}

	/**
	 * Embed document chunks in the form the model was trained on: raw for most
	 * families, prefixed for those with a document-side marker (e5, EmbeddingGemma).
	 * Every index-time `embedDocuments` goes through here so the build, the
	 * per-entry retry and single-note reindex can never disagree.
	 */
	private embedDocumentsFor(
		embeddings: EmbeddingsInterface,
		model: DefaultEmbedModel,
		texts: string[],
	): Promise<number[][]> {
		return embeddings.embedDocuments(texts.map((text) => formatRetrievalDocument(model.model, text)));
	}

	/**
	 * Embed a note again in smaller chunks after the provider rejected one as too
	 * large. The chunk budget is an estimate, and a local server's real limit
	 * (llama.cpp's physical batch size) is reported nowhere, so halve until it
	 * fits. Throws the last rejection when even the smallest chunks are refused.
	 *
	 * A batch that times out is halved too, as in `embedBatch`; `onBatchShrunk`
	 * hands the size that is left to the caller, for its later requests.
	 */
	private async embedInSmallerChunks(
		file: TFile,
		content: string,
		rejected: { chunkSize: number; error: unknown },
		initialBatchSize: number,
		embed: (texts: string[]) => Promise<number[][]>,
		onBatchShrunk?: (batchSize: number) => void,
	): Promise<{ chunks: TextChunk[]; vectors: number[][] }> {
		let { chunkSize, error } = rejected;
		let batchSize = initialBatchSize;
		// The title rides on every chunk; leave at least as much room for the text.
		const minBudget = Math.max(MIN_EMBED_CHUNK_CHARS, 2 * textSize(file.basename));
		for (;;) {
			if (chunkSize <= minBudget) throw error;
			const budget = Math.max(minBudget, Math.floor(chunkSize / 2));
			const chunks = chunkText(content, file.basename, budget);
			Logger.warn(
				`[VectorStore] ${file.path} is too large for the model; retrying as ${chunks.length} smaller chunks`,
			);
			try {
				const vectors: number[][] = [];
				const queue = [...chunks];
				while (queue.length > 0) {
					const batch = takeEmbeddingBatch(queue, batchSize, (chunk) => chunk.content);
					let embedded: number[][];
					try {
						embedded = await embed(batch.map((chunk) => chunk.content));
					} catch (batchError) {
						if (!isRequestTimeoutError(batchError) || batch.length === 1) throw batchError;
						batchSize = Math.ceil(batch.length / 2);
						onBatchShrunk?.(batchSize);
						queue.unshift(...batch);
						await bulkPause(this.UNREACHABLE_RETRY_PAUSE_MS);
						continue;
					}
					// By position, so a short answer leaves a hole instead of shifting the rest.
					for (let i = 0; i < batch.length; i++) vectors.push(embedded?.[i] ?? []);
				}
				return { chunks, vectors };
			} catch (retryError) {
				if (this.isUserCancellation(retryError) || !isInputTooLargeError(retryError)) throw retryError;
				error = retryError;
				chunkSize = budget;
			}
		}
	}

	/**
	 * Validate the index against the vault on startup.
	 */
	private async validateIndexOnStartup(inst: IndexInstance): Promise<void> {
		const model = this.getModelForInstance(inst);
		if (!model) {
			Logger.log(`[VectorStore] No embedding model for ${inst.indexId}, skipping validation`);
			return;
		}

		if (!this.ensureProviderRegistered(model.provider)) {
			Logger.log(
				`[VectorStore] Provider "${model.provider}" not available for ${inst.indexId}, skipping validation`,
			);
			return;
		}

		const embeddings = this.getEmbeddingsForInstance(inst, model);
		if (!embeddings) {
			Logger.log(`[VectorStore] Failed to create embeddings for ${inst.indexId}, skipping validation`);
			return;
		}

		await this.validateIndexCompleteness(inst, embeddings, model);
	}

	/**
	 * Get the model for an index instance by parsing its indexId.
	 */
	private getModelForInstance(inst: IndexInstance): DefaultEmbedModel | null {
		const [provider, ...modelParts] = inst.indexId.split(":");
		const model = modelParts.join(":");
		if (!provider || !model) return null;
		return { provider, model };
	}

	/**
	 * Get or create embeddings for a specific instance.
	 */
	private getEmbeddingsForInstance(inst: IndexInstance, model: DefaultEmbedModel): EmbeddingsInterface | null {
		const registry = getRegistry();
		const authGeneration = registry.getAuthGeneration();
		// Reuse rule lives in `canReuseCachedEmbeddings` — see there for why the
		// credential generation has to participate.
		if (
			inst.embeddings &&
			canReuseCachedEmbeddings(
				{
					providerId: inst.currentProviderId,
					modelId: inst.currentModelId,
					authGeneration: inst.currentAuthGeneration,
				},
				model,
				authGeneration,
			)
		) {
			return inst.embeddings;
		}

		try {
			inst.embeddings = registry.createEmbeddingInstance(model.provider, model.model);
			inst.currentProviderId = model.provider;
			inst.currentModelId = model.model;
			inst.currentAuthGeneration = authGeneration;
			return inst.embeddings;
		} catch (error) {
			Logger.error(`[VectorStore] Failed to create embeddings for ${inst.indexId}:`, error);
			return null;
		}
	}

	/**
	 * Validate index completeness and update missing/stale entries.
	 */
	private async validateIndexCompleteness(
		inst: IndexInstance,
		embeddings: EmbeddingsInterface,
		defaultModel: DefaultEmbedModel,
	): Promise<void> {
		if (inst.hasValidatedThisSession) return;
		if (this.isBulkRunning(inst)) {
			// A bulk run — a full build, or an earlier validation's catch-up — is
			// writing right now; validating alongside it would double-write the
			// same chunks. The flag stays cleared, so the run schedules this
			// validation again when it completes (`settleValidationAfterBulkRun`).
			Logger.log(`[VectorStore] Skipping validation of ${inst.indexId}: bulk run in progress`);
			return;
		}
		inst.hasValidatedThisSession = true;

		Logger.log(`[VectorStore] Validating index ${inst.indexId} against vault...`);

		const { vault } = this.plugin.app;
		const allVaultFiles = getEmbeddableVaultFiles(vault);
		const vaultFiles = allVaultFiles.filter((file) => this.shouldIndexFile(file, defaultModel.provider));

		// Per-note `{ path, mtime }` only — this never needs a vector, and reading
		// them all here (a whole-set `getAll()`) was one of the #432 memory spikes.
		// All chunks of a note share the same mtime, so last-write-wins is correct
		// for missing/stale detection should a note ever yield two entries.
		const indexedMap = new Map<string, { mtime: number }>();
		for (const note of await inst.store.listNoteMeta()) {
			indexedMap.set(note.path, { mtime: note.mtime });
		}

		// An empty store is not a repair job, it is a first build, and the two paths
		// differ in what they leave behind: only the full build writes the store's
		// metadata record (the version, dimensions and the id counter — see
		// `HNSWVectorStore.open`) and stamps `lastBuiltAt`. This was reachable for
		// every newly added index: "Add index" runs `ensureIndex`, whose opening of
		// the instance schedules this validation on a zero-delay timer, and the
		// timer wins the race against `ensureIndex`'s two worker round-trips.
		if (indexedMap.size === 0 && vaultFiles.length > 0) {
			Logger.log(`[VectorStore] ${inst.indexId} is empty — running a full build instead of a repair`);
			await this.buildFullIndex(inst, embeddings, defaultModel);
			return;
		}

		// A store built through the old validation path has rows but no metadata
		// record, so nothing persists its dimensions or id counter. Repair that
		// here, whether or not any note needs embedding, so the next open restores
		// both the normal way.
		if (indexedMap.size > 0 && (await inst.store.getMetadata()) === null) {
			Logger.log(`[VectorStore] ${inst.indexId} has rows but no metadata record — writing it`);
			await inst.store.setMetadata(defaultModel.provider, defaultModel.model, INDEX_VERSION);
		}

		const missingFiles: TFile[] = [];
		const staleFiles: TFile[] = [];
		const vaultPaths = new Set<string>();

		let failedSkipped = 0;
		for (const file of vaultFiles) {
			vaultPaths.add(file.path);
			const indexed = indexedMap.get(file.path);
			if (!indexed) {
				// A note the provider rejected, or found empty, at this very mtime
				// is not retried; an edit (any mtime change) puts it back in play.
				if (this.rememberedSkip(inst, file)) {
					failedSkipped++;
					continue;
				}
				missingFiles.push(file);
			} else if (indexed.mtime !== file.stat.mtime) {
				// Differing, not merely older: a note restored from a backup or a
				// sync conflict comes back with an *earlier* mtime, and `<` left
				// its previous content in the index for good. Same rule as the
				// lexical side (`LexicalSearchService.needsIndexing`).
				staleFiles.push(file);
			}
		}

		const orphanedPaths: string[] = [];
		for (const path of indexedMap.keys()) {
			if (!vaultPaths.has(path)) orphanedPaths.push(path);
		}
		// Entries for notes that are gone, or that changed since they failed, are
		// dead weight; drop them here rather than carrying them for good.
		this.pruneFailedNotes(inst, vaultFiles);
		if (failedSkipped > 0) {
			Logger.log(`[VectorStore] ${inst.indexId}: leaving ${failedSkipped} rejected or empty note(s) unchanged`);
		}

		const totalUpdates = missingFiles.length + staleFiles.length + orphanedPaths.length;
		if (totalUpdates === 0) {
			Logger.log(`[VectorStore] Index ${inst.indexId} is up to date`);
			// Always sync document count to fix stale cached values
			await this.notifyStatsChanged(inst);
			this.markBuiltIfUnstamped(inst);
			return;
		}

		Logger.log(
			`[VectorStore] ${inst.indexId}: ${missingFiles.length} missing, ${staleFiles.length} stale, ${orphanedPaths.length} orphaned`,
		);

		if (orphanedPaths.length > 0) {
			for (const path of orphanedPaths) {
				await inst.store.remove(path);
			}
			Logger.log(`[VectorStore] Removed ${orphanedPaths.length} orphaned entries`);
			// Removal changes the count on its own; when nothing is left to embed,
			// no bulk run follows to sync it.
			await this.notifyStatsChanged(inst);
		}

		const filesToIndex = [...missingFiles, ...staleFiles];
		let cancelled = false;
		// Until the run below has returned, an error thrown out of it counts as
		// an incomplete run for `settleValidationAfterBulkRun`.
		let completed = false;
		if (filesToIndex.length > 0) {
			const { startingIndexedCount, totalCount } = summarizeValidationProgressCounts({
				eligibleFileCount: vaultFiles.length,
				pendingFileCount: filesToIndex.length,
				validPendingFileCount: filesToIndex.length,
			});
			// Routine catch-ups of a handful of notes stay silent.
			const notice = filesToIndex.length > 5 ? new Notice("", 0) : null;

			this.updateInstanceProgress(inst, {
				isIndexing: true,
				total: totalCount,
				indexed: startingIndexedCount,
				skipped: 0,
				currentFile: null,
			});
			if (notice) this.updateNotice(notice, inst.progress);
			inst.abortController = new AbortController();

			let outcome: BulkEmbedOutcome;
			try {
				outcome = await this.trackBulkRun(
					inst,
					this.embedFilesInBatches(inst, embeddings, defaultModel, filesToIndex, {
						startingIndexedCount,
						preFilterSkipped: 0,
						notice,
					}),
				);
				completed = !outcome.cancelled;
			} catch (error) {
				// An unexpected abort (not a per-file failure) — don't leave a stuck
				// notice behind on top of whatever surfaced the error.
				notice?.hide();
				throw error;
			} finally {
				inst.abortController = null;
				this.updateInstanceProgress(inst, { isIndexing: false, currentFile: null });
				this.settleValidationAfterBulkRun(inst, completed);
			}
			cancelled = outcome.cancelled;

			if (notice) {
				notice.setMessage(
					cancelled
						? t("plugin.indexing.cancelled_chunks", { count: outcome.indexedChunks })
						: t("plugin.indexing.updated_chunks", { count: outcome.indexedChunks }),
				);
				window.setTimeout(() => notice.hide(), 3000);
			}
			Logger.log(`[VectorStore] Indexed ${outcome.indexedChunks} chunks for ${inst.indexId}`);
		}

		// The note count was synced by the run's final checkpoint in
		// `embedFilesInBatches`, cancelled or not.
		if (!cancelled) this.markBuiltIfUnstamped(inst);
		Logger.log(`[VectorStore] Validation complete for ${inst.indexId}`);
	}

	/**
	 * Stamp `lastBuiltAt` on an index that has no build date but is now complete.
	 *
	 * Only the full build stamps the date, but a build cut short is finished by
	 * the startup validation on the next launch: that run covers every note the
	 * build missed, and what it leaves behind is exactly what an uninterrupted
	 * build would have produced. Without a date the settings row read
	 * "Build incomplete" for good, beside a count that said otherwise (#466).
	 * An existing date is left alone — a routine catch-up is not a rebuild.
	 */
	private markBuiltIfUnstamped(inst: IndexInstance): void {
		const data = getData();
		if (data.getEmbeddingIndex(inst.indexId)?.lastBuiltAt) return;
		data.updateEmbeddingIndexStats(inst.indexId, { lastBuiltAt: Date.now() });
	}

	/**
	 * Register vault file events for incremental updates.
	 * Events are only forwarded to active (selected) instances.
	 * Inactive instances are marked for re-validation on next use.
	 */
	private registerEvents(): void {
		const { vault } = this.plugin.app;

		// A new file is debounced like an edit. It is usually created empty and
		// written to right away — a new note while the user types its first
		// line, a new drawing as Excalidraw saves its first strokes — and
		// embedding it on the spot cost a provider round trip for content that
		// was stale within seconds (#541).
		this.plugin.registerEvent(
			vault.on("create", (file) => {
				if (file instanceof TFile && isEmbeddableFile(file)) {
					this.handleFileModify(file);
				}
			}),
		);

		this.plugin.registerEvent(
			vault.on("modify", (file) => {
				if (file instanceof TFile && isEmbeddableFile(file)) {
					this.handleFileModify(file);
				}
			}),
		);

		this.plugin.registerEvent(
			vault.on("delete", async (file) => {
				if (file instanceof TFile) {
					await this.handleFileDelete(file);
				}
			}),
		);

		this.plugin.registerEvent(
			vault.on("rename", async (file, oldPath) => {
				if (!(file instanceof TFile)) return;
				// No `isEmbeddableFile` gate here: renaming a note to a non-embeddable
				// extension (`note.md` → `note.base`) must still remove the old
				// path's chunks. `handleFileRename` removes first and re-indexes only
				// when the destination is still embeddable.
				await this.handleFileRename(file, oldPath);
			}),
		);
	}

	/**
	 * Check if an index is currently active (selected for search or graph).
	 */
	private isActiveIndex(indexId: string): boolean {
		const data = getData();
		return indexId === data.searchEmbedIndex || indexId === data.graphEmbedIndex;
	}

	/**
	 * Whether a bulk run — a full build or a startup validation — is writing to
	 * the instance right now. The two set different flags: `isIndexing` is the
	 * build's, `progress.isIndexing` is shared with validation.
	 */
	private isBulkRunning(inst: IndexInstance): boolean {
		return inst.isIndexing || inst.progress.isIndexing;
	}

	/**
	 * Whether a vault event can be applied to `inst` right now; when it cannot,
	 * flag the instance so a validation picks the change up later.
	 *
	 * An inactive instance is never written incrementally. An instance with a
	 * bulk run in flight is not either: the run is writing the same notes, and
	 * a note it has already passed would keep the pre-edit vectors while a note
	 * it has not reached yet would be embedded twice, with the purge of the
	 * second write able to land between the first write's chunks. Both used to
	 * be silent `continue`s; for a running build that dropped the edit for the
	 * whole session, since nothing re-validated after the build. Now the flag
	 * is cleared, and the run reschedules a validation on completion — that
	 * compares per-note mtimes, so it repairs exactly the notes that changed.
	 */
	private canApplyEvent(inst: IndexInstance): boolean {
		if (!this.isActiveIndex(inst.indexId) || this.isBulkRunning(inst) || !inst.embeddings) {
			inst.hasValidatedThisSession = false;
			return false;
		}
		return true;
	}

	/**
	 * Handle file creation or modification — debounce re-embedding until
	 * `MODIFY_DEBOUNCE_MS` of inactivity (`DRAWING_MODIFY_DEBOUNCE_MS` for a
	 * drawing). Inactive instances are marked for re-validation on next use.
	 */
	private handleFileModify(file: TFile): void {
		const existing = this.modifyTimers.get(file.path);
		if (existing) window.clearTimeout(existing);

		this.modifyTimers.set(
			file.path,
			window.setTimeout(
				() => {
					this.modifyTimers.delete(file.path);
					void this.reindexModifiedFile(file);
				},
				isExcalidrawPath(file.path) ? DRAWING_MODIFY_DEBOUNCE_MS : MODIFY_DEBOUNCE_MS,
			),
		);
	}

	/** Re-embed a modified note in every active instance whose stored copy is older. */
	private async reindexModifiedFile(file: TFile): Promise<void> {
		for (const inst of this.instances.values()) {
			if (!this.canApplyEvent(inst)) continue;
			const storedMtime = await inst.store.getDocumentMtime(file.path);
			if (storedMtime && storedMtime >= file.stat.mtime) continue;
			await this.indexDocumentForInstance(inst, file);
			void this.notifyStatsChanged(inst);
		}
	}

	/**
	 * Handle file deletion — forward to active instances only.
	 * Inactive instances are marked for re-validation on next use.
	 */
	private async handleFileDelete(file: TFile): Promise<void> {
		this.cancelPendingModify(file.path);
		for (const inst of this.instances.values()) {
			if (!this.isActiveIndex(inst.indexId)) {
				inst.hasValidatedThisSession = false;
				continue;
			}
			// Removal is safe alongside a bulk run, but the run may have read the
			// note before it went and write it back afterwards; the validation the
			// run schedules on completion removes such an orphan.
			if (this.isBulkRunning(inst)) inst.hasValidatedThisSession = false;
			await inst.store.remove(file.path);
			this.clearNoteFailure(inst, file.path);
			void this.notifyStatsChanged(inst);
		}
	}

	/** Drop a pending debounced re-embed of `path`: the file it would read is gone or renamed. */
	private cancelPendingModify(path: string): void {
		const timer = this.modifyTimers.get(path);
		if (timer === undefined) return;
		window.clearTimeout(timer);
		this.modifyTimers.delete(path);
	}

	/**
	 * Handle file rename — forward to active instances only.
	 * Inactive instances are marked for re-validation on next use.
	 *
	 * A rename changes no content, so an indexed note is re-keyed in the store
	 * (`renameNote`: rows and id mappings move, the vectors and graph stay) with
	 * no provider call — a folder move of 200 notes used to be 200 notes of
	 * embedding requests. Only a note that was not indexed, or whose destination
	 * cannot hold vectors, still goes through the embed-or-remove path.
	 *
	 * Renames are applied one at a time, and each waits for the bulk run in
	 * flight to settle first: the run may have read the note under its old path
	 * and would write it back there after an immediate rename, and a cancelled
	 * run schedules no catch-up validation to remove that orphan. Applied after
	 * the run, the rename moves whatever the run wrote. Serialising them keeps
	 * two quick renames of one note (a → b → c) from interleaving their checks.
	 */
	private handleFileRename(file: TFile, oldPath: string): Promise<void> {
		this.cancelPendingModify(oldPath);
		this.renameQueue = this.renameQueue
			.then(() => this.applyFileRename(file, oldPath))
			.catch((error: unknown) => Logger.error(`[VectorStore] Rename ${oldPath} → ${file.path} failed:`, error));
		return this.renameQueue;
	}

	/** Renames in flight, applied in order (see `handleFileRename`). */
	private renameQueue: Promise<void> = Promise.resolve();

	private async applyFileRename(file: TFile, oldPath: string): Promise<void> {
		for (const inst of this.instances.values()) {
			if (!this.isActiveIndex(inst.indexId)) {
				inst.hasValidatedThisSession = false;
				continue;
			}
			await inst.activeBulkRun?.catch(() => {});
			if (this.instances.get(inst.indexId) !== inst) continue; // deleted meanwhile
			this.clearNoteFailure(inst, oldPath);

			const model = this.getModelForInstance(inst);
			const indexable = model !== null && isEmbeddableFile(file) && this.shouldIndexFile(file, model.provider);
			if (!indexable) {
				// A non-embeddable extension, or a path the privacy rules exclude.
				await inst.store.remove(oldPath);
			} else if ((await inst.store.getDocumentMtime(oldPath)) !== undefined) {
				// Same content, new key. A copy that was stale stays stale; the
				// modify debounce or the next validation deals with that.
				await inst.store.renameNote(oldPath, file.path);
			} else if (this.canApplyEvent(inst)) {
				await this.indexDocumentForInstance(inst, file);
			}
			void this.notifyStatsChanged(inst);
		}
	}

	/**
	 * Ensure a provider is registered in the runtime registry.
	 * VectorStoreService may need embeddings before the agent is initialized
	 * (which is the normal point of provider registration), so we register
	 * on demand here when needed.
	 */
	private ensureProviderRegistered(providerId: string): boolean {
		return ensureProviderRegistered(getData(), providerId);
	}

	/**
	 * Ensure the index is built for the given indexId.
	 * Called on-demand when embeddings search is used.
	 */
	async ensureIndex(indexId?: string): Promise<boolean> {
		const data = getData();
		const resolvedId = indexId ?? data.searchEmbedIndex;
		if (!resolvedId) {
			showSettingsLinkNotice(this.plugin.app, t("plugin.indexing.no_embedding_model"), {
				tab: "search",
				linkText: t("plugin.indexing.open_search_settings"),
			});
			return false;
		}

		const inst = await this.getOrCreateInstance(resolvedId);
		const model = this.getModelForInstance(inst);
		if (!model) {
			showSettingsLinkNotice(this.plugin.app, t("plugin.indexing.invalid_config"), {
				tab: "search",
				linkText: t("plugin.indexing.open_search_settings"),
			});
			return false;
		}

		if (!this.ensureProviderRegistered(model.provider)) {
			showSettingsLinkNotice(
				this.plugin.app,
				t("plugin.indexing.provider_not_configured", { provider: model.provider }),
				{
					tab: "general",
					linkText: t("plugin.indexing.open_provider_settings"),
				},
			);
			return false;
		}

		const embeddings = this.getEmbeddingsForInstance(inst, model);
		if (!embeddings) {
			showSettingsLinkNotice(this.plugin.app, t("plugin.indexing.embedding_init_failed"), {
				tab: "general",
				linkText: t("plugin.indexing.open_provider_settings"),
			});
			return false;
		}

		// Rebuild if the model changed or the persisted index predates chunking.
		const meta = await inst.store.getMetadata();
		const modelChanged = meta && (meta.providerId !== model.provider || meta.modelId !== model.model);
		const versionStale = meta !== null && meta.version < INDEX_VERSION;

		if (modelChanged || versionStale) {
			Logger.log(
				`[VectorStore] Rebuilding index for ${resolvedId} (${versionStale ? `schema v${meta?.version} < v${INDEX_VERSION}` : "model changed"})`,
			);
			await this.clearStore(inst);
		}

		const count = await inst.store.count();
		if (count === 0 || modelChanged || versionStale) {
			// The build marks the instance validated itself (`runFullBuild`), and
			// only for as long as no vault event is dropped while it runs.
			await this.buildFullIndex(inst, embeddings, model);
		} else if (!inst.hasValidatedThisSession) {
			// Not awaited: the search proceeds on the stored index while the catch-up
			// runs after the platform's bulk start delay (immediate on desktop).
			this.scheduleValidation(inst);
		}

		return true;
	}

	/**
	 * Race an embedding call against the instance's abort signal.
	 *
	 * Every abort check in the indexing loops runs *after* an awaited embedding
	 * call, so they only fire if that call returns. When a provider endpoint is
	 * unreachable the request can hang far longer than any user will wait (and,
	 * before `REQUEST_TIMEOUT_MS` existed in `obsidianFetch`, indefinitely) — so
	 * Cancel appeared to do nothing and the progress notice froze at its last count.
	 *
	 * Racing makes Cancel take effect immediately. The underlying request is left
	 * running; it is bounded by the fetch-level timeout and its result is discarded,
	 * which is the right trade against pinning the UI on a dead endpoint.
	 *
	 * Throws `AbortError` when cancelled, so callers can distinguish "user stopped
	 * this" from a genuine provider failure.
	 */
	private async embedWithCancellation<T>(inst: IndexInstance, work: Promise<T>): Promise<T> {
		const signal = inst.abortController?.signal;
		if (!signal) return work;

		return Promise.race([
			work,
			new Promise<never>((_, reject) => {
				if (signal.aborted) {
					reject(new DOMException("Indexing cancelled", "AbortError"));
					return;
				}
				signal.addEventListener("abort", () => reject(new DOMException("Indexing cancelled", "AbortError")), {
					once: true,
				});
			}),
		]);
	}

	/**
	 * True when an error means "the provider is not reachable" rather than "this
	 * particular document could not be embedded".
	 *
	 * The distinction decides whether retrying can possibly help. A malformed
	 * document, a token-limit rejection or a content filter is specific to one
	 * input, so the per-entry fallback is worth running. A transport failure is a
	 * property of the *connection*, and will hit every remaining chunk identically.
	 */
	/**
	 * True only when the *user* cancelled — never for a transport failure.
	 *
	 * The distinction is load-bearing: a bare `error.name === "AbortError"` check
	 * also caught request timeouts (which reject with `TimeoutError`, but used to be
	 * flattened to `AbortError` in `obsidianFetch`), so a dead provider short-circuited
	 * the loop as if the user had pressed Cancel — skipping the unreachable-provider
	 * notice entirely.
	 */
	private isUserCancellation(error: unknown): boolean {
		return this.errorName(error) === "AbortError";
	}

	/**
	 * Read `.name` without an `instanceof Error` check.
	 *
	 * `DOMException` — which is what an aborted fetch rejects with — is not an
	 * `Error` subclass in every environment, so `instanceof` silently misses it and
	 * a timeout gets misread as an ordinary failure.
	 */
	private errorName(error: unknown): string | undefined {
		if (typeof error !== "object" || error === null) return undefined;
		const name = (error as { name?: unknown }).name;
		return typeof name === "string" ? name : undefined;
	}

	/**
	 * Abort the run when the provider is not answering, rather than grinding
	 * through every remaining chunk against a host that is plainly down.
	 *
	 * Without this, an unreachable endpoint produces one failed batch, then a
	 * per-entry retry of every chunk in it, then the next batch, and so on —
	 * hundreds of doomed requests (each with the SDK's own internal retries) while
	 * the progress notice sits frozen. Measured against a disconnected provider:
	 * still "Embedding batch 1" and unchanged at 310/370 after 107 s.
	 *
	 * Two kinds of failure, two thresholds. A refused connection or an
	 * unresolvable host (`isConnectionRefusedError`) stops the run on the first
	 * failure: nothing is listening, and a second batch against it only adds the
	 * retry budget's wait to the notice's delay. Softer failures — a timeout, a
	 * reset, a 502 under load — get one more chance: the *same* batch is retried
	 * after a short pause (`UNREACHABLE_RETRY_PAUSE_MS`), so a single blip costs
	 * nothing, and only a second consecutive failure stops the run. Marking the
	 * blipped batch's notes as skipped instead — the previous rule — let a build
	 * that then recovered report success with those notes missing.
	 */
	private readonly UNREACHABLE_FAILURE_LIMIT = 2;

	/** Pause before the one retry of a batch that hit a soft transport failure. */
	private readonly UNREACHABLE_RETRY_PAUSE_MS = 2_000;

	private abortForUnreachableProvider(inst: IndexInstance, error: unknown, consecutiveFailures: number): boolean {
		if (!isProviderUnreachableError(error)) return false;
		if (!isConnectionRefusedError(error) && consecutiveFailures < this.UNREACHABLE_FAILURE_LIMIT) return false;

		const reason = error instanceof Error ? error.message : String(error);
		Logger.error(
			`[VectorStore] Stopping indexing for ${inst.indexId}: provider unreachable after ${consecutiveFailures} consecutive failures — ${reason}`,
		);
		showActionNotice(
			t("plugin.indexing.provider_unreachable"),
			settingsAction("search", t("plugin.indexing.open_search_settings")),
			10_000,
		);
		inst.abortController?.abort();
		return true;
	}

	/**
	 * Stop a bulk run on HTTP 429. Returns false for any other error. The notes
	 * stay unindexed (not failed), so the next validation picks them up again.
	 */
	private abortForRateLimit(inst: IndexInstance, error: unknown): boolean {
		if (!isRateLimitError(error)) return false;
		const reason = error instanceof Error ? error.message : String(error);
		Logger.error(`[VectorStore] Stopping indexing for ${inst.indexId}: rate limited by the provider — ${reason}`);
		showActionNotice(
			t("plugin.indexing.rate_limited"),
			settingsAction("search", t("plugin.indexing.open_search_settings")),
			10_000,
		);
		inst.abortController?.abort();
		return true;
	}

	/**
	 * Get the configured batch size for an index, falling back to provider defaults.
	 */
	private getBatchSize(indexId: string, providerId: string): number {
		const data = getData();
		const templateId = data.getProviderTemplateId(providerId);
		const configuredBatchSize = data.getEmbeddingIndex(indexId)?.batchSize;
		return normalizeEmbeddingBatchSize(
			configuredBatchSize ?? getDefaultEmbeddingBatchSize(providerId, templateId),
			providerId,
			templateId,
		);
	}

	/**
	 * Build the full index for a specific instance. The store has been cleared
	 * (or is empty) when this is called, so chunks are written without purging.
	 */
	private buildFullIndex(
		inst: IndexInstance,
		embeddings: EmbeddingsInterface,
		model: DefaultEmbedModel,
	): Promise<void> {
		// One build per instance. The startup validation and `ensureIndex` can both
		// decide an empty store needs building; the second joins the first rather
		// than reporting "already in progress" against its own twin.
		if (inst.buildPromise) return inst.buildPromise;
		if (inst.isIndexing || inst.progress.isIndexing) {
			new Notice(t("plugin.indexing.already_in_progress"));
			return Promise.resolve();
		}
		inst.buildPromise = this.runFullBuild(inst, embeddings, model).finally(() => {
			inst.buildPromise = null;
		});
		return inst.buildPromise;
	}

	private async runFullBuild(
		inst: IndexInstance,
		embeddings: EmbeddingsInterface,
		model: DefaultEmbedModel,
	): Promise<void> {
		inst.isIndexing = true;
		inst.abortController = new AbortController();
		// A full build covers every note as of now. A vault event that arrives
		// while it runs cannot be applied (`canApplyEvent`) and clears this
		// again, which is what makes the run schedule a catch-up on completion.
		inst.hasValidatedThisSession = true;
		const { vault } = this.plugin.app;
		const allFiles = getEmbeddableVaultFiles(vault);

		// Categorize files by skip reason. A note the provider rejected, or found
		// empty, at this very mtime is skipped here as it is by validation: a store
		// emptied by such notes takes this path on every launch, and would retry them.
		const files: TFile[] = [];
		const skippedFiles: SkippedFile[] = [];
		for (const file of allFiles) {
			const reason = this.getFileSkipReason(file, model.provider) ?? this.rememberedSkip(inst, file);
			if (reason) {
				skippedFiles.push({ path: file.path, reason });
			} else {
				files.push(file);
			}
		}
		const report: BulkEmbedReport = { indexedFiles: [], skippedFiles };

		this.updateInstanceProgress(inst, {
			isIndexing: true,
			total: files.length,
			indexed: 0,
			skipped: skippedFiles.length,
			currentFile: null,
			percentage: 0,
			etaMs: null,
		});

		const notice = new Notice("", 0);
		this.updateNotice(notice, inst.progress);

		let cancelled = true;
		try {
			await inst.store.setMetadata(model.provider, model.model, INDEX_VERSION);

			({ cancelled } = await this.trackBulkRun(
				inst,
				this.embedFilesInBatches(inst, embeddings, model, files, {
					startingIndexedCount: 0,
					preFilterSkipped: skippedFiles.length,
					notice,
					report,
				}),
			));

			// Save the indexing report
			inst.report = { ...report, timestamp: Date.now() };

			// The note count was synced by the run's final checkpoint; only a run
			// that reached the end counts as a build.
			if (!cancelled) {
				getData().updateEmbeddingIndexStats(inst.indexId, { lastBuiltAt: Date.now() });
			}

			const { indexed, skipped } = inst.progress;
			notice.setMessage(
				cancelled
					? t("plugin.indexing.cancelled_notes", { count: indexed })
					: skipped > 0
						? t("plugin.indexing.indexed_notes_skipped", { count: indexed, skipped })
						: t("plugin.indexing.indexed_notes", { count: indexed }),
			);
			window.setTimeout(() => notice.hide(), 3000);

			Logger.log(`[VectorStore] Full index complete for ${inst.indexId}: ${indexed} indexed, ${skipped} skipped`);
		} catch (error) {
			notice.hide();
			throw error;
		} finally {
			inst.isIndexing = false;
			inst.abortController = null;
			this.updateInstanceProgress(inst, { isIndexing: false, currentFile: null });
			this.settleValidationAfterBulkRun(inst, !cancelled);
		}
	}

	/**
	 * Settle the instance's validation state after a bulk run.
	 *
	 * A run that did not complete — cancelled by the user, stopped for an
	 * unreachable provider, or thrown out of — leaves a partial index, and a
	 * partial index is not validated: the flag is cleared so the next
	 * `ensureIndex` (a search, or the settings row's re-index) schedules the
	 * validation that finishes it. That is the "resume" the unreachable-provider
	 * notice promises; before, a retry in the same session saw a non-empty,
	 * validated store and did nothing until Obsidian restarted. No catch-up is
	 * scheduled here for such a run, though: the user asked for the writes to
	 * stop, and one would resume them on its own.
	 *
	 * A completed run whose flag was cleared under it (a vault event arrived
	 * while it wrote, see `canApplyEvent`) schedules the catch-up that applies
	 * those changes.
	 */
	private settleValidationAfterBulkRun(inst: IndexInstance, completed: boolean): void {
		if (!completed) {
			inst.hasValidatedThisSession = false;
			return;
		}
		if (inst.hasValidatedThisSession) return;
		if (this.instances.get(inst.indexId) !== inst) return;
		Logger.log(`[VectorStore] Vault changed during the bulk run for ${inst.indexId}; scheduling a catch-up`);
		this.scheduleValidation(inst);
	}

	/** Record `run` as the instance's bulk run in flight until it settles. */
	private trackBulkRun<T>(inst: IndexInstance, run: Promise<T>): Promise<T> {
		inst.activeBulkRun = run;
		return run.finally(() => {
			if (inst.activeBulkRun === run) inst.activeBulkRun = null;
		});
	}

	/**
	 * Abort the instance's bulk run, if any, and wait until it has stopped
	 * writing. The store is about to be cleared or closed; a run still in its
	 * loop would write into it afterwards (an `upsert` racing a `clear()` leaves
	 * rows the cleared index then serves). The in-flight embedding call is raced
	 * against the abort (`embedWithCancellation`), so this returns promptly.
	 */
	private async stopBulkRun(inst: IndexInstance): Promise<void> {
		inst.abortController?.abort();
		await inst.activeBulkRun?.catch(() => {});
	}

	/**
	 * Embed `files` into `inst`: the one bulk loop behind both the full build and
	 * the startup validation (they used to be near-identical copies). Paced and
	 * checkpointed the way the lexical build is — the constants and the
	 * measurements behind them live in `bulkPacing.ts`:
	 *
	 * - Files are read one at a time as the next batch fills, cheap text first and
	 *   PDFs last (`orderForBulkIndexing`), so the corpus text is never resident
	 *   all at once. The previous pre-read held every note's content before the
	 *   first embedding call — on the reference vault, the whole vault as strings.
	 * - After every embedding batch the loop pauses (a real pause on mobile, a
	 *   bare yield on desktop) so the WebView's GC keeps up.
	 * - Every note is written whole and durably (`putNote`, one transaction);
	 *   every {@link BULK_CHECKPOINT_INTERVAL} notes the graph topology is flushed
	 *   too. A kill mid-run therefore costs at most one interval of re-linking on
	 *   the next open (`HNSWVectorStore.loadGraph`), and the next validation
	 *   resumes from what is stored — it compares per-note mtimes and only embeds
	 *   what is missing or stale — instead of starting over.
	 * - The crash marker is set before the first read and cleared when the run
	 *   survives (completed or user-cancelled), so a run the OS killed lengthens
	 *   the next scheduled start (`BulkAttemptMarker`).
	 *
	 * The caller owns `inst.abortController` (set before, cleared after) and the
	 * surrounding progress state; this reports per-note `indexed`/`skipped`.
	 */
	private async embedFilesInBatches(
		inst: IndexInstance,
		embeddings: EmbeddingsInterface,
		model: DefaultEmbedModel,
		files: TFile[],
		options: BulkEmbedOptions,
	): Promise<BulkEmbedOutcome> {
		const { vault } = this.plugin.app;
		const { notice, report } = options;
		// Lowered for the rest of the run when a batch times out and has to be
		// split (see `embedBatch`), so later batches do not repeat the timeout.
		let batchSize = this.getBatchSize(inst.indexId, model.provider);
		// Re-read per note: an OpenAI-compatible endpoint's reported limit can arrive mid-run
		// (see `awaitEmbedLimitsDiscovery`), and later notes should be chunked to it.
		let maxContentLength = await this.getMaxEmbeddingChunkLength(inst, model);
		// Notes chunked while that limit was still a fallback: a rejection may only mean the
		// fallback was too big for the model, so it is not remembered and the next run retries.
		const provisionallyChunked = new Set<string>();
		const ordered = orderForBulkIndexing(files);
		// The extraction tail (PDFs, last in `ordered`) gets its own progress phase.
		const extractionPaths = new Set(ordered.filter(needsExtraction).map((file) => file.path));
		const extractionTotal = extractionPaths.size;
		const extractionDone = new Set<string>();
		const extractionSettled = (path: string) => {
			if (!extractionPaths.has(path) || extractionDone.has(path)) return;
			extractionDone.add(path);
			this.updateInstanceProgress(inst, {
				extraction: {
					done: extractionDone.size,
					total: extractionTotal,
					active: inst.extractionStartedAt !== null,
				},
			});
		};
		if (extractionTotal > 0) {
			this.updateInstanceProgress(inst, { extraction: { done: 0, total: extractionTotal, active: false } });
		}

		// Progress is tracked in files (matching `total`), not chunks: a note is
		// counted once its final chunk is written, so a multi-chunk note advances
		// the bar by one, keeping `indexed <= total` and the ETA well-defined.
		// `skipped` is likewise counted in files; a note failing any chunk counts once.
		const indexedPaths = new Set<string>();
		const skippedPaths = new Set<string>();
		let indexedChunks = 0;
		let notesSinceCheckpoint = 0;
		let dimensionsRecorded = false;
		const noteIndexed = (path: string) => {
			if (indexedPaths.has(path)) return;
			indexedPaths.add(path);
			report?.indexedFiles.push(path);
			notesSinceCheckpoint++;
			this.updateInstanceProgress(inst, { indexed: options.startingIndexedCount + indexedPaths.size });
			extractionSettled(path);
		};
		const noteSkipped = (path: string, reason: SkipReason) => {
			report?.skippedFiles.push({ path, reason });
			if (skippedPaths.has(path)) return;
			skippedPaths.add(path);
			// A skipped note leaves the run entirely: `total` shrinks with it so
			// the bar can still reach 100 % (it stalled one short per failed note).
			this.updateInstanceProgress(inst, {
				skipped: options.preFilterSkipped + skippedPaths.size,
				total: Math.max(0, inst.progress.total - 1),
			});
			extractionSettled(path);
		};
		const refreshNotice = () => {
			if (notice) this.updateNotice(notice, inst.progress);
		};
		const aborted = () => inst.abortController?.signal.aborted === true;

		// A note is written whole, once every one of its chunks has a vector:
		// `putNote` replaces whatever the store held for the path in one
		// transaction, so a stale note's old chunk count needs no separate purge
		// and a kill mid-run never leaves part of a note behind. A note's chunks
		// may span batches, so their vectors wait here meanwhile — at most a
		// batch's worth plus the note in progress.
		const pendingNotes = new Map<
			string,
			{ mtime: number; content: string; expected: number; vectors: Map<number, Float32Array> }
		>();
		const writeNote = async (path: string, mtime: number, vectors: Float32Array[]) => {
			if (!dimensionsRecorded) {
				dimensionsRecorded = true;
				this.recordDimensions(inst.indexId, vectors[0].length);
			}
			const docs: DocumentVector[] = vectors.map((vector, chunkIndex) => ({
				id: makeChunkId(path, chunkIndex),
				path,
				mtime,
				chunkIndex,
				vector,
			}));
			await inst.store.putNote(docs);
			indexedChunks += docs.length;
			noteIndexed(path);
			this.clearNoteFailure(inst, path);
		};
		const writeVector = async (entry: ChunkEntry, vector: number[]) => {
			const path = entry.file.path;
			const note = pendingNotes.get(path);
			if (!note) return; // a sibling chunk failed; the note is dropped whole
			note.vectors.set(entry.chunkIndex, new Float32Array(vector));
			if (note.vectors.size < note.expected) return;
			pendingNotes.delete(path);
			const vectors = [...note.vectors.entries()].sort(([a], [b]) => a - b).map(([, chunkVector]) => chunkVector);
			await writeNote(path, note.mtime, vectors);
		};

		// A note that lost any chunk is not written at all: its remaining chunks
		// are dropped from the run, nothing of it reaches the store, and the next
		// validation pass re-indexes it whole. Notes re-embedded in smaller chunks
		// are settled too: the chunks still queued for them are obsolete.
		const settledPaths = new Set<string>();
		/**
		 * `remember` records the note so validation leaves it alone until it
		 * changes. Only a rejection of *this* note earns that
		 * (`isDocumentRejectionError`): a transport failure stops the run without
		 * marking anything, a provider-wide failure (an expired key, rate
		 * limiting, a missing model) must stay retryable once the provider is
		 * fixed, and an empty result says something about the call, not the note.
		 */
		const noteFailed = async (entry: ChunkEntry, reason: SkipReason, remember = true) => {
			settledPaths.add(entry.file.path);
			pendingNotes.delete(entry.file.path);
			noteSkipped(entry.file.path, reason);
			if (remember && !provisionallyChunked.has(entry.file.path)) {
				await this.rejectNote(inst, entry.file.path, entry.mtime);
			}
		};

		// Consecutive transport-level failures. Reset on any success, so a flaky
		// connection that recovers does not accumulate toward the limit.
		let consecutiveUnreachable = 0;
		let batchNumber = 0;

		/** Embed and store one batch. Resolves false when the run must stop. */
		const embedBatch = async (queued: ChunkEntry[]): Promise<boolean> => {
			const batch = queued.filter((entry) => !settledPaths.has(entry.file.path));
			if (batch.length === 0) return true;
			batchNumber++;
			// In the extraction tail the notice names the PDF being read instead.
			if (!inst.progress.extraction?.active) {
				this.updateInstanceProgress(inst, {
					currentFile: batch.length === 1 ? batch[0].file.path : `Embedding batch ${batchNumber}...`,
				});
			}
			refreshNotice();

			try {
				const texts = batch.map((entry) => entry.embedText);
				const vectors = await this.embedWithCancellation(
					inst,
					this.embedDocumentsFor(embeddings, model, texts),
				);
				// The run may have been aborted (e.g. index deleted) while the
				// embedding call was in flight; bail before writing to a store
				// that could now be closed.
				if (aborted()) return false;
				// The connection answered, so any earlier failure was transient.
				consecutiveUnreachable = 0;
				if (!vectors || vectors.length === 0) {
					Logger.error(`[VectorStore] embedDocuments returned empty result for ${inst.indexId}`);
					for (const entry of batch) await noteFailed(entry, "embed-error", false);
					return true;
				}
				for (let j = 0; j < batch.length; j++) {
					if (settledPaths.has(batch[j].file.path)) continue;
					if (!vectors[j]) {
						Logger.error(`[VectorStore] Empty vector for ${batch[j].file.path}`);
						await noteFailed(batch[j], "embed-error");
						continue;
					}
					await writeVector(batch[j], vectors[j]);
				}
				return true;
			} catch (error) {
				// A cancelled batch must not fall through to the per-entry retry
				// below: that would re-issue every request in the batch against a
				// provider the user just asked us to stop talking to.
				if (this.isUserCancellation(error)) return false;
				// Rate limiting applies to every remaining request alike; retrying
				// entry by entry would only spend more of the quota and raise one
				// "failed to embed" notice per note. Stop and let the next run resume.
				if (this.abortForRateLimit(inst, error)) return false;
				// A timeout on a multi-chunk batch says the request was too big for
				// the server to answer in time, not that the server is gone: the
				// same server embeds a smaller request fine. Resending the identical
				// batch (the transport retry below) just times out again, queued
				// behind the abandoned request the server is still computing, and
				// the second failure stopped the run as "unreachable" (#544). Split
				// it instead and keep the smaller size for the rest of the run;
				// only a timeout on a single chunk goes on to the unreachable path.
				if (isRequestTimeoutError(error) && batch.length > 1) {
					const half = Math.ceil(batch.length / 2);
					batchSize = Math.min(batchSize, half);
					Logger.warn(
						`[VectorStore] Batch ${batchNumber} (${batch.length} chunks) timed out; retrying in batches of ${half}`,
					);
					await bulkPause(this.UNREACHABLE_RETRY_PAUSE_MS);
					if (aborted()) return false;
					batchNumber--;
					// Drain at the *current* size, read afresh per piece: a nested
					// split inside the first half lowers it further, and the rest
					// must not go out at a size that already timed out.
					const remaining = [...batch];
					while (remaining.length > 0) {
						if (!(await embedBatch(remaining.splice(0, batchSize)))) return false;
					}
					return true;
				}
				Logger.warn(`[VectorStore] Batch ${batchNumber} failed, falling back to sequential:`, error);
				// A transport failure will hit every remaining chunk the same way,
				// so retrying this batch entry-by-entry is pure waste. Give the
				// connection one more chance with the same batch, then stop the
				// whole run; a batch is never written off as skipped for a
				// transport failure, so a blip cannot drop notes from a build that
				// goes on to report success.
				if (isProviderUnreachableError(error) && !isInputTooLargeError(error)) {
					consecutiveUnreachable++;
					if (this.abortForUnreachableProvider(inst, error, consecutiveUnreachable)) return false;
					Logger.warn(`[VectorStore] Retrying batch ${batchNumber} once after a transport failure`);
					await bulkPause(this.UNREACHABLE_RETRY_PAUSE_MS);
					if (aborted()) return false;
					batchNumber--;
					return embedBatch(queued);
				}
				consecutiveUnreachable = 0;

				for (const entry of batch) {
					if (aborted()) return false;
					if (settledPaths.has(entry.file.path)) continue;
					let vector: number[] | undefined;
					try {
						// A document, so `embedDocuments` — `embedQuery` is the query
						// side of an asymmetric model and may be wrapped differently.
						[vector] = await this.embedWithCancellation(
							inst,
							this.embedDocumentsFor(embeddings, model, [entry.embedText]),
						);
					} catch (caught) {
						let entryError = caught;
						const note = pendingNotes.get(entry.file.path);
						if (note && isInputTooLargeError(entryError)) {
							let resplit: Awaited<ReturnType<typeof this.embedInSmallerChunks>> | undefined;
							try {
								resplit = await this.embedInSmallerChunks(
									entry.file,
									note.content,
									{ chunkSize: textSize(entry.embedText), error: entryError },
									batchSize,
									async (texts) => {
										// Cancelled between requests: send no further one.
										if (aborted()) throw new DOMException("Indexing cancelled", "AbortError");
										return this.embedWithCancellation(
											inst,
											this.embedDocumentsFor(embeddings, model, texts),
										);
									},
									(size) => {
										batchSize = size;
									},
								);
							} catch (resplitError) {
								entryError = resplitError;
							}
							if (resplit) {
								if (aborted()) return false;
								if (resplit.vectors.some((v) => v.length === 0)) {
									Logger.error(`[VectorStore] Empty vector for ${entry.file.path}`);
									await noteFailed(entry, "embed-error", false);
									continue;
								}
								settledPaths.add(entry.file.path);
								pendingNotes.delete(entry.file.path);
								await writeNote(
									entry.file.path,
									note.mtime,
									resplit.vectors.map((v) => new Float32Array(v)),
								);
								continue;
							}
						}
						// Cancellation is not a per-file failure. Without this guard,
						// aborting mid-batch fires one error Notice per remaining
						// file and buries the "cancelled" message under them.
						if (this.isUserCancellation(entryError)) return false;
						if (this.abortForRateLimit(inst, entryError)) return false;
						Logger.error(`[VectorStore] Failed to index ${entry.file.path}:`, entryError);
						const reason = entryError instanceof Error ? entryError.message : String(entryError);
						new Notice(t("plugin.indexing.embed_failed", { file: entry.file.basename, error: reason }));
						await noteFailed(entry, "embed-error", isDocumentRejectionError(entryError));
						continue;
					}
					if (!vector || vector.length === 0) {
						Logger.error(`[VectorStore] embedDocuments returned empty result for ${entry.file.path}`);
						await noteFailed(entry, "embed-error", false);
						continue;
					}
					// The write is a local matter: a store failure throws out of the
					// run rather than being recorded against the note.
					await writeVector(entry, vector);
				}
				return true;
			}
		};

		// Empty-note verdicts found by this run, not yet in the plugin settings.
		let emptiesUnsaved = false;
		const saveEmpties = () => {
			if (!emptiesUnsaved) return;
			emptiesUnsaved = false;
			this.persistFailedNotes(inst);
		};

		/** Pacing after a batch: a checkpoint every interval of notes, a GC pause otherwise. */
		const afterBatch = async (): Promise<void> => {
			refreshNotice();
			if (notesSinceCheckpoint >= BULK_CHECKPOINT_INTERVAL) {
				notesSinceCheckpoint = 0;
				saveEmpties();
				await inst.store.flush();
				// The notes just flushed are searchable now, so the count the
				// settings row shows must say so — not only once the run ends,
				// which an interrupted build never reaches (#466). Best effort:
				// a failed count read must not take the build down with it.
				try {
					await this.notifyStatsChanged(inst);
				} catch (error) {
					Logger.warn(`[VectorStore] Count sync for ${inst.indexId} failed:`, error);
				}
				await bulkPause(bulkCheckpointPauseMs());
			} else {
				await bulkPause(bulkBatchPauseMs());
			}
		};

		// Mark the attempt before the first read; cleared below only when the run
		// survives. See BulkAttemptMarker for why this drives the start backoff.
		this.bulkAttempts.markAttempt();
		const embedTextOf = (entry: ChunkEntry) => entry.embedText;
		let pending: ChunkEntry[] = [];
		let stopped = false;

		for (const file of ordered) {
			if (aborted()) {
				stopped = true;
				break;
			}
			try {
				if (extractionPaths.has(file.path)) {
					// Extraction is the slow part and happens here, at read time, so
					// name the file now rather than when its batch is sent.
					if (inst.extractionStartedAt === null) {
						inst.extractionStartedAt = Date.now();
						this.updateInstanceProgress(inst, {
							extraction: { done: extractionDone.size, total: extractionTotal, active: true },
						});
					}
					this.updateInstanceProgress(inst, { currentFile: file.path });
					refreshNotice();
				}
				const mtime = stampForRead(file);
				const content = await readIndexableContent(vault, file);
				if (hasNoEmbeddableText(file, content)) {
					noteSkipped(file.path, "empty");
					// Saved at the next checkpoint: a vault of blank drawings would
					// otherwise rewrite the plugin settings once per drawing.
					await this.markNoteEmpty(inst, file.path, mtime, false);
					emptiesUnsaved = true;
					continue;
				}
				maxContentLength = await this.getMaxEmbeddingChunkLength(inst, model);
				if (this.isEmbedLimitProvisional(model.provider)) provisionallyChunked.add(file.path);
				const chunks = chunkText(content, file.basename, maxContentLength);
				pendingNotes.set(file.path, { mtime, content, expected: chunks.length, vectors: new Map() });
				for (const chunk of chunks) {
					pending.push({
						file,
						mtime,
						chunkIndex: chunk.chunkIndex,
						embedText: chunk.content,
					});
				}
			} catch (error) {
				Logger.error(`[VectorStore] Failed to read ${file.path}:`, error);
				noteSkipped(file.path, "read-error");
				continue;
			}

			while (hasFullEmbeddingBatch(pending, batchSize, embedTextOf)) {
				if (aborted()) {
					stopped = true;
					break;
				}
				const batch = takeEmbeddingBatch(pending, batchSize, embedTextOf);
				if (!(await embedBatch(batch))) {
					stopped = true;
					break;
				}
				await afterBatch();
			}
			if (stopped) break;
		}

		// The tail can still exceed the character budget, so drain it batch by batch.
		while (!stopped && pending.length > 0) {
			if (aborted() || !(await embedBatch(takeEmbeddingBatch(pending, batchSize, embedTextOf)))) {
				stopped = true;
				break;
			}
			await afterBatch();
		}
		pending = [];
		// Notes whose chunks were not all embedded (a stopped run) were never
		// written; the next validation finds them missing.
		pendingNotes.clear();
		saveEmpties();

		const cancelled = aborted();
		if (stopped && !cancelled) {
			Logger.log(`[VectorStore] Bulk embedding for ${inst.indexId} stopped early`);
		} else if (cancelled) {
			Logger.log(`[VectorStore] Indexing cancelled for ${inst.indexId}`);
		}
		// Final checkpoint. The store may already be closed if the run was cancelled
		// because the index was deleted; that is not a failure of this run.
		// This is also the one place the cached note count is brought up to date
		// for every way a run can end. A cancelled run keeps what it wrote, so
		// its count must reflect that too; the pre-#466 code synced only on
		// completion and a cancelled build reported "0 notes indexed".
		if (this.instances.get(inst.indexId) === inst) {
			try {
				await inst.store.flush();
				await this.notifyStatsChanged(inst);
			} catch (error) {
				Logger.warn(`[VectorStore] Final graph flush for ${inst.indexId} failed:`, error);
			}
		}
		// The run survived (a user cancel is not a crash); only an OS kill — or an
		// error thrown past this point — leaves the marker in place.
		this.bulkAttempts.clear();

		return { indexedChunks, cancelled };
	}

	/**
	 * Update the indexing notice with current progress.
	 */
	private updateNotice(notice: Notice, progress: IndexingProgress): void {
		const { status, percentage } = describeBulkProgress({
			processed: progress.indexed,
			total: progress.total,
			skipped: progress.skipped,
			etaMs: progress.etaMs,
			extraction: progress.extraction,
			currentFile: progress.currentFile,
		});

		const el = notice.messageEl;
		el.empty();

		const container = el.createDiv({ cls: "s2b-indexing-notice" });

		container.createDiv({
			cls: "s2b-indexing-status",
			text: t("plugin.indexing.status", { status }),
		});

		const progressContainer = container.createDiv({ cls: "s2b-indexing-progress" });
		const progressFill = progressContainer.createDiv({ cls: "s2b-indexing-fill" });
		progressFill.setCssStyles({ width: `${percentage}%` });

		container.createDiv({
			cls: "s2b-indexing-percent",
			text: `${percentage}%`,
		});
	}

	/**
	 * Check if a file should be indexed based on internal filter rules and
	 * privacy rules. When a provider is specified, private files are blocked
	 * for untrusted providers.
	 */
	private shouldIndexFile(file: TFile, provider?: string): boolean {
		return this.getFileSkipReason(file, provider) === null;
	}

	/**
	 * Get the reason a file would be skipped, or null if it should be indexed.
	 */
	private getFileSkipReason(file: TFile, provider?: string): SkipReason | null {
		const pluginData = getData();
		if (!isEmbeddableFile(file)) return "excluded";

		// Privacy check: skip private files for untrusted providers
		if (provider && !pluginData.isProviderTrusted(provider)) {
			if (pluginData.isFilePrivate(file.path)) return "privacy";
		}

		return null;
	}

	/**
	 * Index a single document for a specific instance.
	 */
	private async indexDocumentForInstance(inst: IndexInstance, file: TFile): Promise<void> {
		const model = this.getModelForInstance(inst);
		if (!model) return;
		const embeddings = this.getEmbeddingsForInstance(inst, model);
		if (!embeddings) return;

		if (!this.shouldIndexFile(file, model.provider)) {
			// A note that stopped being indexable — moved under the privacy filter,
			// or its provider lost trust — must not stay searchable by its old
			// content until the next launch's orphan sweep: drop what is stored.
			Logger.log(`[VectorStore] Removing ${file.path}: excluded by internal rules`);
			await inst.store.remove(file.path);
			return;
		}

		const mtime = stampForRead(file);
		// A read that fails is a local, usually transient matter; the next
		// validation retries the note. Only the provider's verdict is remembered.
		let content: string;
		let chunks: TextChunk[];
		// Whether the chunk size below is still a fallback, taken when chunking: discovery can
		// land before the provider answers, and that answer is about these chunks.
		let chunkedProvisionally = false;
		try {
			content = await readIndexableContent(this.plugin.app.vault, file);
			if (hasNoEmbeddableText(file, content)) {
				await this.markNoteEmpty(inst, file.path, mtime);
				return;
			}
			const maxContentLength = await this.getMaxEmbeddingChunkLength(inst, model);
			chunkedProvisionally = this.isEmbedLimitProvisional(model.provider);
			chunks = chunkText(content, file.basename, maxContentLength);
		} catch (error) {
			Logger.error(`[VectorStore] Failed to read ${file.path} (${inst.indexId}):`, error);
			return;
		}

		// Embed all chunks first — as documents, in one call — and only touch
		// the store once every embedding succeeded, so a mid-way failure can't
		// leave a note partially indexed.
		let raw: number[][];
		try {
			const embed = (texts: string[]) => this.embedDocumentsFor(embeddings, model, texts);
			try {
				raw = await embed(chunks.map((chunk) => chunk.content));
			} catch (error) {
				if (!isInputTooLargeError(error)) throw error;
				const chunkSize = Math.max(...chunks.map((chunk) => textSize(chunk.content)));
				const batchSize = this.getBatchSize(inst.indexId, model.provider);
				({ chunks, vectors: raw } = await this.embedInSmallerChunks(
					file,
					content,
					{ chunkSize, error },
					batchSize,
					embed,
				));
			}
		} catch (error) {
			Logger.error(`[VectorStore] Failed to embed ${file.path} (${inst.indexId}):`, error);
			const reason = error instanceof Error ? error.message : String(error);
			new Notice(t("plugin.indexing.embed_failed", { file: file.basename, error: reason }));
			// Only a verdict on this document is remembered; a dead or misconfigured
			// provider is not the note's fault, and the next validation retries it.
			// A rejection under a fallback chunk size may only mean the fallback was too big.
			if (isDocumentRejectionError(error) && !chunkedProvisionally) {
				await this.rejectNote(inst, file.path, mtime);
			}
			return;
		}
		const vectors: Float32Array[] = [];
		for (let i = 0; i < chunks.length; i++) {
			const vector = raw[i];
			if (!vector || vector.length === 0) {
				Logger.error(`[VectorStore] embedDocuments returned empty result for ${file.path}`);
				new Notice(t("plugin.indexing.embed_empty", { file: file.basename }));
				return;
			}
			vectors.push(new Float32Array(vector));
		}

		try {
			// One transaction replaces any prior version's chunks with the new ones.
			await inst.store.putNote(
				chunks.map((chunk, i) => ({
					id: makeChunkId(file.path, chunk.chunkIndex),
					path: file.path,
					mtime,
					chunkIndex: chunk.chunkIndex,
					vector: vectors[i],
				})),
			);
			this.clearNoteFailure(inst, file.path);
			Logger.log(`[VectorStore] Indexed: ${file.path} (${chunks.length} chunks, ${inst.indexId})`);
		} catch (error) {
			// A store failure is not the note's fault either: nothing is recorded,
			// and validation compares mtimes on the next run.
			Logger.error(`[VectorStore] Failed to store ${file.path} (${inst.indexId}):`, error);
		}
	}

	// ── Notes the provider rejected ────────────────────────────────────────

	/**
	 * The provider rejected this version of the note. Record it, and drop what
	 * the store holds for the path: an earlier version's vectors would keep the
	 * note searchable by content it no longer has, and would make it read as
	 * indexed — so validation would compare mtimes, find it stale, and retry
	 * the rejected version on every run. Absent plus recorded, it is skipped
	 * until it changes.
	 */
	private async rejectNote(inst: IndexInstance, path: string, mtime: number): Promise<void> {
		this.recordNoteFailure(inst, path, mtime);
		try {
			await inst.store.remove(path);
		} catch (error) {
			Logger.warn(`[VectorStore] Could not drop the stored rows of rejected note ${path}:`, error);
		}
	}

	/**
	 * The note has no text to embed at this mtime. Record it, and drop what the
	 * store holds for the path — an earlier version that did have text must not
	 * keep the note searchable by content it no longer has.
	 */
	private async markNoteEmpty(inst: IndexInstance, path: string, mtime: number, persist = true): Promise<void> {
		const hadFailure = inst.failedNotes.delete(path);
		if (inst.emptyNotes.get(path) !== mtime || hadFailure) {
			inst.emptyNotes.set(path, mtime);
			if (persist) this.persistFailedNotes(inst);
		}
		try {
			await inst.store.remove(path);
		} catch (error) {
			Logger.warn(`[VectorStore] Could not drop the stored rows of empty note ${path}:`, error);
		}
	}

	/** Why a not-yet-indexed note is left out at its current mtime, if it was rejected or found empty. */
	private rememberedSkip(inst: IndexInstance, file: TFile): SkipReason | null {
		if (inst.failedNotes.get(file.path) === file.stat.mtime) return "embed-error";
		if (inst.emptyNotes.get(file.path) === file.stat.mtime) return "empty";
		return null;
	}

	private recordNoteFailure(inst: IndexInstance, path: string, mtime: number): void {
		if (inst.failedNotes.get(path) === mtime) return;
		inst.failedNotes.set(path, mtime);
		inst.emptyNotes.delete(path);
		this.persistFailedNotes(inst);
	}

	private clearNoteFailure(inst: IndexInstance, path: string): void {
		const hadFailure = inst.failedNotes.delete(path);
		const wasEmpty = inst.emptyNotes.delete(path);
		if (hadFailure || wasEmpty) this.persistFailedNotes(inst);
	}

	/** Forget failed and empty verdicts of notes that are gone from the vault or have changed since. */
	private pruneFailedNotes(inst: IndexInstance, vaultFiles: TFile[]): void {
		if (inst.failedNotes.size === 0 && inst.emptyNotes.size === 0) return;
		const current = new Map(vaultFiles.map((file) => [file.path, file.stat.mtime]));
		let changed = false;
		for (const verdicts of [inst.failedNotes, inst.emptyNotes]) {
			for (const [path, mtime] of verdicts) {
				if (current.get(path) === mtime) continue;
				verdicts.delete(path);
				changed = true;
			}
		}
		if (changed) this.persistFailedNotes(inst);
	}

	private persistFailedNotes(inst: IndexInstance): void {
		getData().updateEmbeddingIndexStats(inst.indexId, {
			failedNotes: Object.fromEntries(inst.failedNotes),
			emptyNotes: Object.fromEntries(inst.emptyNotes),
		});
	}

	/**
	 * Semantic (embedding-based) search for similar documents with optional filtering.
	 * Uses the search embed index by default.
	 */
	async semanticSearch(
		query: string,
		topK: number,
		threshold?: number,
		filter?: SearchFilter,
	): Promise<VectorSearchResult[]> {
		const isReady = await this.ensureIndex();
		if (!isReady) return [];

		const data = getData();
		const indexId = data.searchEmbedIndex;
		if (!indexId) return [];

		const inst = this.instances.get(indexId);
		if (!inst) return [];

		const model = this.getModelForInstance(inst);
		if (!model) return [];

		const embeddings = this.getEmbeddingsForInstance(inst, model);
		if (!embeddings) return [];

		try {
			// Asymmetric models (Qwen3-Embedding, harrier, BGE, arctic, e5, EmbeddingGemma)
			// want the query wrapped in a task instruction — see
			// `queryInstruction.ts` for the families and the measured effect.
			// Documents carry their own marker only where the family has one
			// (`embedDocumentsFor`).
			const embedInput = formatRetrievalQuery(model.model, query);
			const maxContentLength = await this.getMaxEmbeddingContentLength(inst, model);
			if (embedInput.length > maxContentLength) {
				Logger.warn(
					`[VectorStore] Query too large for embedding model (${embedInput.length} chars > ${maxContentLength} chars)`,
				);
				return [];
			}

			const queryVector = await embeddings.embedQuery(embedInput);
			if (!queryVector || queryVector.length === 0) {
				Logger.error("[VectorStore] embedQuery returned empty result for search query");
				return [];
			}
			const queryVectorTyped = new Float32Array(queryVector);

			const hasFilters = filter?.pathPrefixes?.length || filter?.tags?.length;
			// Over-fetch so filtering + chunk→note dedup still leaves enough
			// distinct notes to fill topK.
			const searchTopK = (hasFilters ? topK * 3 : topK) * CHUNK_OVERFETCH;

			const results = await inst.store.search(queryVectorTyped, searchTopK, threshold);

			const { metadataCache } = this.plugin.app;

			// Apply filters at the *chunk* level first, so aggregation only ever sees
			// chunks the caller is allowed to retrieve.
			const allowedHits: Array<{ path: string; score: number }> = [];
			const passedFilter = new Set<string>();
			const rejectedByFilter = new Set<string>();

			for (const r of results) {
				const path = r.path;
				if (rejectedByFilter.has(path)) continue;

				if (!passedFilter.has(path)) {
					if (filter?.pathPrefixes?.length) {
						const matchesPath = filter.pathPrefixes.some((prefix) => matchesPathPrefix(path, prefix));
						if (!matchesPath) {
							rejectedByFilter.add(path);
							continue;
						}
					}

					if (filter?.tags?.length) {
						const file = this.plugin.app.vault.getAbstractFileByPath(path);
						const cache = file instanceof TFile ? metadataCache.getFileCache(file) : null;
						const docTags = cache ? (getAllTags(cache) ?? []) : [];
						const normalizedFilterTags = filter.tags.map((t) => (t.startsWith("#") ? t : `#${t}`));
						const normalizedDocTags = docTags.map((t) => (t.startsWith("#") ? t : `#${t}`));
						const matchesTag = (filterTag: string) =>
							normalizedDocTags.some(
								(docTag) => docTag === filterTag || docTag.startsWith(`${filterTag}/`),
							);

						const ok = filter.requireAllTags
							? normalizedFilterTags.every(matchesTag)
							: normalizedFilterTags.some(matchesTag);
						if (!ok) {
							rejectedByFilter.add(path);
							continue;
						}
					}

					passedFilter.add(path);
				}

				allowedHits.push({ path, score: r.score });
			}

			// Collapse chunk hits into note-level scores. A note matching in several
			// sections outranks one that got a single lucky chunk — see
			// `chunkAggregation.ts` for why first-hit-wins was not good enough.
			const aggregated = aggregateChunksToNotes(allowedHits);

			const filteredResults: VectorSearchResult[] = [];
			for (const note of aggregated) {
				if (filteredResults.length >= topK) break;

				const file = this.plugin.app.vault.getAbstractFileByPath(note.path);
				const cache = file instanceof TFile ? metadataCache.getFileCache(file) : null;
				const docTags = cache ? (getAllTags(cache) ?? []) : [];

				filteredResults.push({
					path: note.path,
					name: file instanceof TFile ? file.basename : note.path.replace(/.*\//, "").replace(/\.[^.]+$/, ""),
					frontmatter: cache?.frontmatter,
					tags: docTags,
					matchBadges: ["semantic"],
					score: note.score,
					rankingDebug: {
						bestChunkScore: note.bestChunkScore,
						matchingChunks: note.matchingChunks,
					},
				});
			}

			return filteredResults;
		} catch (error) {
			Logger.error("[VectorStore] Search failed:", error);
			// Returning [] alone makes a dead provider indistinguishable from "no
			// matching notes": the user sees an empty result list and concludes their
			// vault has no answer, when in fact the embedding endpoint never replied.
			// Surface it once, cheaply — the caller still gets [] so hybrid search can
			// fall back to its lexical leg rather than failing outright.
			this.noticeSearchFailureOnce(error);
			return [];
		}
	}

	/**
	 * Timestamp of the last search-failure Notice, for rate limiting.
	 *
	 * Search runs on every keystroke in the modal (debounced), so an unreachable
	 * provider would otherwise stack a Notice per query and bury the UI.
	 */
	private lastSearchFailureNoticeAt = 0;

	private noticeSearchFailureOnce(error: unknown): void {
		const now = Date.now();
		if (now - this.lastSearchFailureNoticeAt < 30_000) return;
		this.lastSearchFailureNoticeAt = now;

		const reason = error instanceof Error ? error.message : String(error);
		const offline = isProviderUnreachableError(error);
		showActionNotice(
			offline
				? t("plugin.indexing.semantic_unreachable")
				: t("plugin.indexing.semantic_failed", { error: reason.slice(0, 120) }),
			settingsAction("search", t("plugin.indexing.open_search_settings")),
			8000,
		);
	}

	/**
	 * Get the current index stats for a specific index or the search index.
	 */
	async getStats(indexId?: string): Promise<{
		documentCount: number;
		providerId: string | null;
		modelId: string | null;
		isReady: boolean;
	}> {
		const data = getData();
		const resolvedId = indexId ?? data.searchEmbedIndex;

		if (!resolvedId) {
			return {
				documentCount: 0,
				providerId: null,
				modelId: null,
				isReady: false,
			};
		}

		const inst = await this.getOrCreateInstance(resolvedId);

		const noteCount = await inst.store.countNotes();
		const metadata = await inst.store.getMetadata();
		const model = this.getModelForInstance(inst);
		const isReady = this.isInitialized && model !== null;

		return {
			documentCount: noteCount,
			providerId: metadata?.providerId ?? inst.currentProviderId,
			modelId: metadata?.modelId ?? inst.currentModelId,
			isReady,
		};
	}

	/**
	 * Get progress for a specific index.
	 */
	getProgress(indexId?: string): IndexingProgress {
		// Resolved into a local rather than written back onto the parameter, which keeps
		// the caller's argument meaningful ("no index requested") distinct from the
		// default that was substituted for it.
		const resolvedId = indexId ?? getData().searchEmbedIndex ?? undefined;
		if (!resolvedId) {
			return {
				isIndexing: false,
				total: 0,
				indexed: 0,
				skipped: 0,
				currentFile: null,
				percentage: 0,
				etaMs: null,
			};
		}
		const inst = this.instances.get(resolvedId);
		if (!inst) {
			return {
				isIndexing: false,
				total: 0,
				indexed: 0,
				skipped: 0,
				currentFile: null,
				percentage: 0,
				etaMs: null,
			};
		}
		return { ...inst.progress };
	}

	/**
	 * Get the indexing report for a specific index.
	 * If no report exists from the last build, generates one on-demand
	 * by comparing the current index against all vault files.
	 */
	async getReport(indexId?: string): Promise<IndexingReport | null> {
		const data = getData();
		const resolvedId = indexId ?? data.searchEmbedIndex;
		if (!resolvedId) return null;

		const inst = this.instances.get(resolvedId);
		if (!inst) return null;

		// Return cached report if available
		if (inst.report) return inst.report;

		// Generate report on-demand from current state
		return this.generateReport(inst);
	}

	/**
	 * Generate an indexing report by comparing the current index state
	 * against all vault files, classifying each by its status.
	 */
	private async generateReport(inst: IndexInstance): Promise<IndexingReport> {
		const { vault } = this.plugin.app;
		const allFiles = getEmbeddableVaultFiles(vault);
		const model = this.getModelForInstance(inst);
		const provider = model?.provider;

		// Paths only — read from the store's key index, never its vectors.
		const indexedPaths = new Set((await inst.store.listNoteMeta()).map((note) => note.path));

		const indexedFiles: string[] = [...indexedPaths];
		const skippedFiles: SkippedFile[] = [];

		for (const file of allFiles) {
			if (indexedPaths.has(file.path)) continue;

			const reason = this.getFileSkipReason(file, provider) ?? this.rememberedSkip(inst, file);
			if (reason) {
				skippedFiles.push({ path: file.path, reason });
			} else {
				// File passed filters but isn't indexed yet
				skippedFiles.push({ path: file.path, reason: "not-indexed" });
			}
		}

		const report: IndexingReport = { indexedFiles, skippedFiles, timestamp: Date.now() };
		inst.report = report;
		return report;
	}

	/**
	 * Check if indexing is in progress for any instance.
	 */
	get isIndexing(): boolean {
		for (const inst of this.instances.values()) {
			if (inst.isIndexing) return true;
		}
		return false;
	}

	/**
	 * Subscribe to progress updates for a specific index.
	 */
	onProgress(callback: (progress: IndexingProgress) => void, indexId?: string): () => void {
		// Resolved into a local rather than written back onto the parameter, which keeps
		// the caller's argument meaningful ("no index requested") distinct from the
		// default that was substituted for it.
		const resolvedId = indexId ?? getData().searchEmbedIndex ?? undefined;
		if (!resolvedId) {
			callback({
				isIndexing: false,
				total: 0,
				indexed: 0,
				skipped: 0,
				currentFile: null,
				percentage: 0,
				etaMs: null,
			});
			return () => {};
		}

		// Register at service level so subscriptions survive instance recreation.
		// Keyed by resolvedId, and the returned unsubscribe closes over the same value,
		// so subscribe and unsubscribe cannot land on different keys.
		if (!this.progressListeners.has(resolvedId)) {
			this.progressListeners.set(resolvedId, new Set());
		}
		this.progressListeners.get(resolvedId)?.add(callback);

		// Send initial progress from existing instance if available
		const inst = this.instances.get(resolvedId);
		callback(
			inst
				? { ...inst.progress }
				: {
						isIndexing: false,
						total: 0,
						indexed: 0,
						skipped: 0,
						currentFile: null,
						percentage: 0,
						etaMs: null,
					},
		);

		return () => {
			const listeners = this.progressListeners.get(resolvedId);
			if (listeners) {
				listeners.delete(callback);
				if (listeners.size === 0) this.progressListeners.delete(resolvedId);
			}
		};
	}

	/**
	 * Update progress state for a specific instance and notify listeners.
	 */
	private updateInstanceProgress(inst: IndexInstance, partial: Partial<IndexingProgress>): void {
		const wasIndexing = inst.progress.isIndexing;
		Object.assign(inst.progress, partial);

		// Track the start of an indexing run so ETA measures only this run's rate.
		if (inst.progress.isIndexing && !wasIndexing) {
			inst.indexingStartedAt = Date.now();
			inst.indexingStartCount = inst.progress.indexed;
		} else if (!inst.progress.isIndexing) {
			inst.indexingStartedAt = null;
			inst.indexingStartCount = 0;
			inst.extractionStartedAt = null;
			inst.progress.extraction = null;
		}

		if (inst.progress.total > 0) {
			inst.progress.percentage = Math.round((inst.progress.indexed / inst.progress.total) * 100);
		}
		inst.progress.etaMs = this.estimateEtaMs(inst);
		const progress = { ...inst.progress };
		const listeners = this.progressListeners.get(inst.indexId);
		if (listeners) {
			for (const listener of listeners) {
				listener(progress);
			}
		}
	}

	/**
	 * Estimate milliseconds remaining for the current indexing run based on the
	 * rate of files processed so far. Returns null until enough progress has been
	 * made to produce a stable estimate.
	 */
	private estimateEtaMs(inst: IndexInstance): number | null {
		const { isIndexing, indexed, total, extraction } = inst.progress;
		if (!isIndexing || inst.indexingStartedAt === null || total <= 0) return null;

		// One PDF costs what hundreds of notes do, so a rate measured on one phase
		// says nothing about the other. In the extraction tail, measure that phase
		// alone; before it, estimate the notes left (the notice says PDFs follow).
		if (extraction?.active && inst.extractionStartedAt !== null) {
			const remainingExtraction = extraction.total - extraction.done;
			if (extraction.done <= 0 || remainingExtraction <= 0) return null;
			const phaseElapsed = Date.now() - inst.extractionStartedAt;
			return phaseElapsed > 0 ? Math.round((phaseElapsed / extraction.done) * remainingExtraction) : null;
		}

		const doneThisRun = indexed - inst.indexingStartCount;
		const remaining = total - indexed - (extraction ? extraction.total - extraction.done : 0);
		if (doneThisRun <= 0 || remaining <= 0) return null;

		const elapsed = Date.now() - inst.indexingStartedAt;
		if (elapsed <= 0) return null;

		const msPerFile = elapsed / doneThisRun;
		return Math.round(msPerFile * remaining);
	}

	/**
	 * Update the cached document count in pluginData after a file event.
	 */
	private async notifyStatsChanged(inst: IndexInstance): Promise<void> {
		const noteCount = await inst.store.countNotes();
		getData().updateEmbeddingIndexStats(inst.indexId, { documentCount: noteCount });
	}

	/**
	 * Empty an index's store and reset the stats the settings row renders.
	 *
	 * `lastBuiltAt` records a *completed* build of the rows currently stored. Once
	 * they are gone the date describes nothing, and leaving it in place made a
	 * rebuild that is cancelled part-way read as built on that date rather than
	 * "Build incomplete" (#466).
	 */
	private async clearStore(inst: IndexInstance): Promise<void> {
		await inst.store.clear();
		inst.failedNotes.clear();
		inst.emptyNotes.clear();
		getData().updateEmbeddingIndexStats(inst.indexId, {
			lastBuiltAt: null,
			documentCount: 0,
			failedNotes: {},
			emptyNotes: {},
		});
	}

	/**
	 * Cancel ongoing indexing for a specific index.
	 */
	cancelIndexing(indexId: string): void {
		const inst = this.instances.get(indexId);
		if (inst?.abortController) {
			inst.abortController.abort();
			// The in-flight embedding call is raced against this signal rather than
			// awaited (`embedWithCancellation`), so cancelling takes effect at once —
			// it no longer waits out a request that may never return.
			new Notice(t("plugin.indexing.cancelling"));
		}
	}

	/**
	 * Export an index to a user-chosen file via the system save dialog.
	 * Opens a native file picker and writes the serialized index as MessagePack.
	 *
	 * @returns true if the export succeeded, false if cancelled or empty.
	 */
	async exportIndex(indexId: string): Promise<boolean> {
		const inst = await this.getOrCreateInstance(indexId);
		const docs = await inst.store.getAllSerialized();
		if (docs.length === 0) {
			new Notice(t("plugin.indexing.export_empty"));
			return false;
		}

		const filePath = showSaveDialog({
			title: t("plugin.indexing.export_dialog_title"),
			defaultPath: `s2b-embeddings-${sanitizeIndexId(...this.splitIndexId(indexId))}.msgpack`,
			filters: [{ name: "MessagePack", extensions: ["msgpack"] }],
		});
		if (!filePath) return false; // User cancelled

		const [provider, model] = this.splitIndexId(indexId);
		const serialized: SerializedIndex = {
			version: INDEX_VERSION,
			providerId: provider,
			modelId: model,
			documents: docs,
			lastUpdated: Date.now(),
		};

		try {
			const encoded = encode(serialized);
			const fs = requireNodeModule<typeof import("node:fs")>("fs");
			fs.writeFileSync(filePath, new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength));
			Logger.log(`[VectorStore] Exported ${docs.length} documents to ${filePath}`);
			new Notice(t("plugin.indexing.exported", { count: docs.length }));
			return true;
		} catch (error) {
			Logger.error("[VectorStore] Export failed:", error);
			new Notice(t("plugin.indexing.export_failed"));
			return false;
		}
	}

	/**
	 * Import an index from a user-chosen MessagePack file via the system open dialog.
	 * Reads provider/model metadata from the file, registers the index, and
	 * bulk-loads embeddings into IDB.
	 *
	 * @param purpose Which index the caller is importing into. Only used to aim the
	 *   "Re-index" link on a failure notice at the right setup modal — importing into
	 *   the graph index must not send the user to reconfigure search.
	 * @returns The index ID that was imported, or null on failure/cancel.
	 */
	async importIndex(purpose: "search" | "graph" = "search"): Promise<string | null> {
		const filePaths = showOpenDialog({
			title: t("plugin.indexing.import_dialog_title"),
			filters: [{ name: "MessagePack", extensions: ["msgpack"] }],
			properties: ["openFile"],
		});
		if (!filePaths || filePaths.length === 0) return null; // User cancelled

		try {
			const fs = requireNodeModule<typeof import("node:fs")>("fs");
			const raw = fs.readFileSync(filePaths[0]);
			const decoded = decode(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)) as SerializedIndex;

			if (typeof decoded.version !== "number" || !Number.isInteger(decoded.version)) {
				showActionNotice(
					t("plugin.indexing.import_invalid_version"),
					configureEmbedIndexAction(purpose, t("plugin.indexing.reindex")),
				);
				return null;
			}
			if (decoded.version < INDEX_VERSION) {
				showActionNotice(
					t("plugin.indexing.import_outdated", { version: decoded.version, current: INDEX_VERSION }),
					configureEmbedIndexAction(purpose, t("plugin.indexing.reindex")),
				);
				return null;
			}
			if (decoded.version > INDEX_VERSION) {
				new Notice(t("plugin.indexing.import_newer", { version: decoded.version }));
				return null;
			}

			const { providerId: provider, modelId: model } = decoded;
			if (!provider || !model) {
				new Notice(t("plugin.indexing.import_missing_metadata"));
				return null;
			}

			const indexId = `${provider}:${model}`;
			const inst = await this.getOrCreateInstance(indexId);
			// A validation may be writing this very index; it must not keep going
			// under the clear below.
			await this.stopBulkRun(inst);
			await this.clearStore(inst);

			const docs: DocumentVector[] = decoded.documents.map((d) => ({
				id: d.id,
				path: d.path,
				mtime: d.mtime,
				vector: new Float32Array(d.vector),
				chunkIndex: d.chunkIndex,
			}));

			await inst.store.bulkPut(docs);
			await inst.store.setMetadata(provider, model, INDEX_VERSION);
			inst.currentProviderId = provider;
			inst.currentModelId = model;

			// One update, one save: the count and the build date must land together.
			// An export is a complete index by construction, so the import is a build.
			getData().updateEmbeddingIndexStats(indexId, {
				documentCount: await inst.store.countNotes(),
				lastBuiltAt: Date.now(),
			});

			Logger.log(`[VectorStore] Imported ${docs.length} documents for ${indexId}`);
			new Notice(t("plugin.indexing.imported", { count: docs.length, model }));
			return indexId;
		} catch (error) {
			Logger.error("[VectorStore] Failed to import index:", error);
			new Notice(t("plugin.indexing.import_failed"));
			return null;
		}
	}

	/**
	 * Split an indexId ("provider:model") into [provider, model].
	 */
	private splitIndexId(indexId: string): [string, string] {
		const [provider = "", ...modelParts] = indexId.split(":");
		return [provider, modelParts.join(":")];
	}

	/**
	 * Delete an index completely: clear IndexedDB and remove instance.
	 */
	async deleteIndex(indexId: string): Promise<void> {
		const inst = this.instances.get(indexId);
		if (inst) {
			// Abort any in-flight indexing run and wait for it to stop writing to
			// the store we're about to clear; its own `finally` flips the progress
			// off, so listeners (e.g. the settings progress bar) hide with it.
			await this.stopBulkRun(inst);
			this.updateInstanceProgress(inst, { isIndexing: false, currentFile: null, etaMs: null });
			inst.isIndexing = false;
			await inst.store.clear();
			await inst.store.close();
			this.instances.delete(indexId);
		}

		// Delete IndexedDB databases (HNSW + HNSW internal index).
		//
		// Awaited: `deleteDatabase` is asynchronous and reports through events, so a bare
		// call observes nothing and this method would resolve as if the databases were gone
		// whatever happened.
		//
		// Note the vectors are already gone by this point: when an instance existed,
		// `store.clear()` above emptied every object store and dropped the persisted HNSW
		// graph. What survives an incomplete deletion is an empty shell, so the risk here is
		// not stale data being read back — it is the queued-deletion hazard described below.
		//
		// A `"blocked"` result is treated as a failure, even though the deletion itself will
		// eventually go through. Another connection holds the database (a second Obsidian
		// window on the same vault). The request cannot be cancelled, so it stays queued and
		// fires whenever that connection closes — and if the config record were removed now,
		// the user could recreate the same "provider:model" index in the meantime and the
		// queued request would delete the *replacement* database, destroying a freshly built
		// HNSW graph.
		//
		// Keeping the config record is what prevents that: the index stays addressable, the
		// caller reports the failure, and a retry once the other connection is gone deletes
		// it cleanly.
		//
		// `-hnsw-index` is the pre-v3 sidecar database the `hnsw` library used to own. Schema
		// v3 stores the graph inside the main database and deletes the sidecar on upgrade,
		// but an index that was never reopened since still has one; deleting a database that
		// does not exist is a no-op, so it stays in the list.
		const hnswDbName = getDbName("s2b-hnsw", this.vaultId, indexId);
		const dbNames = [hnswDbName, `${hnswDbName}-hnsw-index`];
		const results = await Promise.all(dbNames.map((dbName) => deleteDatabase(dbName)));

		const failures: string[] = [];
		results.forEach((result, idx) => {
			if (result.status === "error") {
				Logger.error(`[VectorStore] Failed to delete IndexedDB database ${dbNames[idx]}:`, result.error);
				failures.push(`${dbNames[idx]}: ${result.error.message}`);
			} else if (result.status === "blocked") {
				Logger.warn(
					`[VectorStore] Deletion of IndexedDB database ${dbNames[idx]} is blocked by an open connection.`,
				);
				failures.push(
					`${dbNames[idx]}: blocked by another open connection (close other Obsidian windows for this vault and try again)`,
				);
			}
		});

		if (failures.length > 0) {
			throw new Error(`Could not delete stored vectors for ${indexId}: ${failures.join("; ")}`);
		}

		// Remove from plugin data
		getData().removeEmbeddingIndex(indexId);

		Logger.log(`[VectorStore] Deleted index ${indexId}`);
	}

	/**
	 * Cleanup and save state for all instances.
	 */
	async cleanup(): Promise<void> {
		try {
			for (const timer of this.modifyTimers.values()) window.clearTimeout(timer);
			this.modifyTimers.clear();
			this.unsubscribePrivacy?.();
			this.unsubscribePrivacy = null;
			this.unsubscribeContentIndexing?.();
			this.unsubscribeContentIndexing = null;
			this.unsubscribeRename?.();
			this.unsubscribeRename = null;
			// Wait for any in-progress initialization before cleaning up
			if (this.initPromise) {
				await this.initPromise.catch(() => {});
			}
			for (const inst of this.instances.values()) {
				await inst.store.close();
			}
			this.instances.clear();

			Logger.log("[VectorStore] Cleanup complete");
		} catch (error) {
			Logger.error("[VectorStore] Cleanup failed:", error);
		}

		instance = null;
		pendingInstance = null;
	}
}
