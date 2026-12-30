import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";

/*
 * #432 part 2, steps 3 and 4, at the service level:
 *
 * - Mobile opens no index at boot; the first use (search / `ensureIndex` /
 *   `getOrCreateInstance`) opens it exactly once, also under concurrent callers.
 *   Desktop still opens configured indexes at init.
 * - A bulk run resumes from what is stored: the completeness validation embeds
 *   only notes that are missing or stale, never the ones already indexed.
 * - The crash marker is set while a bulk run is in flight, cleared when it
 *   completes, and lengthens the next scheduled start on mobile.
 *
 * The worker-backed store is replaced by an in-memory fake (the worker cannot
 * run under jsdom), and the provider layer by a fake embeddings instance.
 */

import { MOBILE_BULK_BASE_DELAY_MS, resetBulkRunQueue } from "../../src/search/bulkPacing";
import type { DocumentVector, IndexMetadata, NoteMeta, VectorStore } from "../../src/vectorstore/types";

// ---- fakes ------------------------------------------------------------------

interface FakeFile {
	path: string;
	basename: string;
	extension: string;
	stat: { mtime: number; size: number };
}

function file(path: string, mtime = 1_000): FakeFile {
	return { path, basename: path.replace(/\.md$/, ""), extension: "md", stat: { mtime, size: 10 } };
}

class FakeStore implements VectorStore {
	constructor(private readonly indexId: string) {}
	docs = new Map<string, DocumentVector>();
	meta: { providerId: string; modelId: string; version: number; dimensions: number } | null = null;
	open = vi.fn(async () => {});
	close = vi.fn(async () => {});
	/** Mirrors the real store: takes the other index's rows only while empty, then the other is gone. */
	async adoptDatabase(fromIndexId: string): Promise<boolean> {
		const from = stores.get(fromIndexId);
		if (!from || from.docs.size === 0 || this.docs.size > 0) return false;
		this.docs = new Map(from.docs);
		const [providerId, modelId] = this.indexId.split(":");
		this.meta = from.meta ? { ...from.meta, providerId, modelId } : null;
		from.docs = new Map();
		from.meta = null;
		return true;
	}
	flush = vi.fn(async () => {});
	providerId: string | null = null;
	modelId: string | null = null;

	async setMetadata(providerId: string, modelId: string, version: number): Promise<void> {
		this.meta = { providerId, modelId, version, dimensions: this.meta?.dimensions ?? 0 };
	}
	async getMetadata(): Promise<IndexMetadata | null> {
		if (!this.meta) return null;
		return { ...this.meta, documentCount: this.docs.size, lastUpdated: 0 };
	}
	/** Mirrors the real store: the path's rows are replaced as one. */
	async putNote(chunks: DocumentVector[]): Promise<void> {
		await this.remove(chunks[0].path);
		for (const doc of chunks) {
			this.docs.set(doc.id, doc);
			if (this.meta) this.meta.dimensions = doc.vector.length;
		}
	}
	async remove(path: string): Promise<void> {
		for (const [id, doc] of this.docs) if (doc.path === path) this.docs.delete(id);
	}
	async renameNote(oldPath: string, newPath: string): Promise<void> {
		await this.remove(newPath);
		for (const [id, doc] of [...this.docs]) {
			if (doc.path !== oldPath) continue;
			this.docs.delete(id);
			const chunkIndex = doc.chunkIndex ?? 0;
			this.docs.set(`${newPath}#${chunkIndex}`, { ...doc, id: `${newPath}#${chunkIndex}`, path: newPath });
		}
	}
	async getByPath(path: string): Promise<DocumentVector | undefined> {
		return [...this.docs.values()].find((d) => d.path === path);
	}
	async getAllByPath(path: string): Promise<DocumentVector[]> {
		return [...this.docs.values()].filter((d) => d.path === path);
	}
	async getDocumentMtime(path: string): Promise<number | undefined> {
		return (await this.getByPath(path))?.mtime;
	}
	/** Mirrors the real store: a note is listed only through its chunk-0 row. */
	async listNoteMeta(): Promise<NoteMeta[]> {
		return [...this.docs.values()]
			.filter((doc) => doc.chunkIndex === 0)
			.map(({ path, mtime }) => ({ path, mtime }));
	}
	async semanticPairs() {
		return [];
	}
	async noteNeighbors() {
		return [];
	}
	async getAllSerialized() {
		return [];
	}
	async bulkPut(docs: DocumentVector[]): Promise<void> {
		for (const doc of docs) this.docs.set(doc.id, doc);
	}
	async clear(): Promise<void> {
		this.docs.clear();
		this.meta = null;
	}
	async count(): Promise<number> {
		return this.docs.size;
	}
	async countNotes(): Promise<number> {
		return (await this.listNoteMeta()).length;
	}
	async search() {
		return [];
	}
}

const INDEX = "fake:embed-model";
const stores = new Map<string, FakeStore>();
let vaultFiles: FakeFile[] = [];
/** Paths whose `readIndexableContent` throws. */
let readFailures = new Set<string>();
/** Paths whose extracted content is empty (a blank note, a drawing with nothing beside it). */
let emptyPaths = new Set<string>();
/** Content served for `long.md`, when a test needs a multi-chunk note. */
let longContent = "";
const embedDocuments = vi.fn(async (texts: string[]) => texts.map(() => [1, 0, 0]));
const embedQuery = vi.fn(async () => [1, 0, 0]);
const indexStats: Record<string, unknown> = {};
/** The privacy rules the fake data store answers with; tests flip them mid-run. */
let providerTrusted = true;
let privatePaths = new Set<string>();
const privacyListeners = new Set<() => void>();
/** Whether PDFs' contents are indexed (the one content group these tests exercise). */
let pdfContent = false;
const contentIndexingListeners = new Set<() => void>();
function pdfEmbeddable(f: FakeFile): boolean {
	return f.extension !== "pdf" || pdfContent;
}

/** The index's configured batch size; most tests rely on 2. */
let configuredBatchSize = 2;

/** Configured index ids; a test that renames a provider swaps the entry. */
let indexIds = [INDEX];
const renameListeners = new Set<(oldId: string, newId: string) => Promise<void> | void>();

const fakeData = {
	vaultSlug: "vault-1",
	searchEmbedIndex: INDEX as string | null,
	graphEmbedIndex: null as string | null,
	get embeddingIndexes() {
		return indexIds.map((id) => fakeData.getEmbeddingIndex(id));
	},
	getEmbeddingIndex: (id: string) => {
		if (!indexIds.includes(id)) return undefined;
		const [provider, model] = id.split(":");
		return {
			id,
			provider,
			model,
			batchSize: configuredBatchSize,
			// Mirror the stats the service wrote, as the real config would.
			lastBuiltAt: (indexStats.lastBuiltAt as number | undefined) ?? null,
			failedNotes: indexStats.failedNotes as Record<string, number> | undefined,
			emptyNotes: indexStats.emptyNotes as Record<string, number> | undefined,
		};
	},
	onProviderRenamed: (listener: (oldId: string, newId: string) => Promise<void> | void) => {
		renameListeners.add(listener);
		return () => renameListeners.delete(listener);
	},
	updateEmbeddingIndexStats: vi.fn((_id: string, stats: Record<string, unknown>) => Object.assign(indexStats, stats)),
	removeEmbeddingIndex: vi.fn(),
	isProviderTrusted: () => providerTrusted,
	isFilePrivate: (path: string) => privatePaths.has(path),
	onPrivacyRulesChange: (listener: () => void) => {
		privacyListeners.add(listener);
		return () => privacyListeners.delete(listener);
	},
	onContentIndexingChange: (listener: () => void) => {
		contentIndexingListeners.add(listener);
		return () => contentIndexingListeners.delete(listener);
	},
	getResolvedProviderAuth: () => null,
	getProviderTemplateId: () => undefined,
};

vi.mock("../../src/stores/dataStore.svelte", () => ({ getData: () => fakeData }));
vi.mock("../../src/vectorstore/storeFactory", () => ({
	createVectorStore: (_vaultId: string, indexId: string) => {
		// Same index within a test → same store, so a service restarted mid-test
		// reopens what the previous one wrote, like IndexedDB does.
		const existing = stores.get(indexId);
		if (existing) return existing;
		const store = new FakeStore(indexId);
		stores.set(indexId, store);
		return store;
	},
}));
vi.mock("../../src/providers/registrySync", () => ({ ensureProviderRegistered: () => true }));
// The notices render into Obsidian's extended DOM (`createEl`, `appendText`), which jsdom lacks.
const showActionNotice = vi.fn();
vi.mock("../../src/utils/actionNotice", () => ({
	showActionNotice: (...args: unknown[]) => showActionNotice(...args),
	showSettingsLinkNotice: vi.fn(),
	settingsAction: vi.fn(() => ({ label: "", run: async () => {} })),
	configureEmbedIndexAction: vi.fn(() => ({ label: "", run: async () => {} })),
}));
vi.mock("../../src/providers/registry", () => ({
	getRegistry: () => ({
		getAuthGeneration: () => 1,
		createEmbeddingInstance: () => ({ embedDocuments, embedQuery }),
	}),
}));
vi.mock("../../src/providers/openrouterModels", () => ({ fetchOpenRouterModels: async () => null }));
vi.mock("../../src/providers/ollamaModels", () => ({ getOllamaModelsCache: () => null }));
vi.mock("../../src/lib/modelMetadataNormalizer", () => ({
	hydrateEmbeddingModel: () => ({ maxInputTokens: 8191 }),
}));
vi.mock("../../src/utils/fileFiltering", () => ({
	DRAWING_MODIFY_DEBOUNCE_MS: 30_000,
	isExcalidrawPath: (path: string) => path.endsWith(".excalidraw.md"),
	getEmbeddableVaultFiles: () => vaultFiles.filter((f) => pdfEmbeddable(f)),
	hasNoEmbeddableText: (_f: FakeFile, content: string) => content.trim() === "",
	isEmbeddableFile: (f: FakeFile) => pdfEmbeddable(f),
	isBinaryTextFile: (f: FakeFile) => f.extension === "pdf",
	needsExtraction: (f: FakeFile) => f.extension === "pdf" && pdfContent,
	readIndexableContent: async (_vault: unknown, f: FakeFile) => {
		if (readFailures.has(f.path)) throw new Error(`cannot read ${f.path}`);
		if (emptyPaths.has(f.path)) return "";
		if (f.path === "long.md" && longContent) return longContent;
		return `content of ${f.path}`;
	},
}));

import { VectorStoreService, waitForVectorStore } from "../../src/vectorstore/VectorStoreService";

function fakePlugin() {
	return {
		app: {
			workspace: { onLayoutReady: (cb: () => void) => cb() },
			vault: { getFiles: () => vaultFiles, on: () => ({}), getAbstractFileByPath: () => null },
			metadataCache: { getFileCache: () => null },
			// Obsidian's vault-scoped local storage, which the crash marker persists through.
			loadLocalStorage: (key: string) => vaultStorage.get(key) ?? null,
			saveLocalStorage: (key: string, data: unknown | null) => {
				if (data === null) vaultStorage.delete(key);
				else vaultStorage.set(key, data);
			},
		},
		registerEvent: () => {},
	} as never;
}

/** Backing map for the fake app's `loadLocalStorage` / `saveLocalStorage`. */
const vaultStorage = new Map<string, unknown>();

const platform = Platform as { isMobile: boolean };
const MARKER_KEY = "s2b-embedding-bulk-attempts";
let service: VectorStoreService | null = null;

async function startService(): Promise<VectorStoreService> {
	// The progress notice renders into Obsidian's extended DOM (`createDiv`),
	// which jsdom lacks; the notice is not what these tests assert on.
	vi.spyOn(
		VectorStoreService.prototype as unknown as { updateNotice: () => void },
		"updateNotice",
	).mockImplementation(() => {});
	service = VectorStoreService.startInitialize(fakePlugin());
	expect(await waitForVectorStore()).toBe(true);
	return service;
}

beforeEach(() => {
	vi.useFakeTimers();
	resetBulkRunQueue();
	vaultStorage.clear();
	stores.clear();
	vaultFiles = [];
	readFailures = new Set();
	emptyPaths = new Set();
	longContent = "";
	configuredBatchSize = 2;
	indexIds = [INDEX];
	fakeData.searchEmbedIndex = INDEX;
	renameListeners.clear();
	providerTrusted = true;
	privatePaths = new Set();
	privacyListeners.clear();
	pdfContent = false;
	contentIndexingListeners.clear();
	showActionNotice.mockClear();
	embedDocuments.mockClear();
	embedQuery.mockClear();
	for (const key of Object.keys(indexStats)) delete indexStats[key];
});

afterEach(async () => {
	await service?.cleanup();
	service = null;
	platform.isMobile = false;
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("lazy open on mobile", () => {
	it("opens nothing at boot, then exactly once on first use — even with concurrent callers", async () => {
		platform.isMobile = true;
		const svc = await startService();
		expect(stores.size).toBe(0);

		const [a, b] = await Promise.all([svc.getOrCreateInstance(INDEX), svc.getOrCreateInstance(INDEX)]);
		expect(a).toBe(b);
		expect(stores.size).toBe(1);
		expect(stores.get(INDEX)?.open).toHaveBeenCalledTimes(1);

		await svc.getStats(INDEX);
		expect(stores.get(INDEX)?.open).toHaveBeenCalledTimes(1);
	});

	it("opens the configured index at boot on desktop", async () => {
		platform.isMobile = false;
		await startService();
		expect(stores.get(INDEX)?.open).toHaveBeenCalledTimes(1);
	});

	it("leaves the graph index closed until the graph view asks for it, then validates it", async () => {
		const GRAPH = "fake:graph-model";
		indexIds = [INDEX, GRAPH];
		fakeData.graphEmbedIndex = GRAPH;
		vaultFiles = [file("a.md"), file("b.md")];
		try {
			platform.isMobile = false;
			const svc = await startService();
			await vi.advanceTimersByTimeAsync(1_000);
			// The search index was opened and built; the graph index was not touched.
			expect(stores.get(INDEX)?.docs.size).toBe(2);
			expect(stores.has(GRAPH)).toBe(false);
			const embedCalls = embedDocuments.mock.calls.length;

			// The graph view's first request opens it, and its startup validation follows.
			await svc.getOrCreateInstance(GRAPH);
			expect(stores.get(GRAPH)?.open).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(stores.get(GRAPH)?.docs.size).toBe(2);
			expect(embedDocuments.mock.calls.length).toBeGreaterThan(embedCalls);
		} finally {
			fakeData.graphEmbedIndex = null;
		}
	});

	it("the mobile catch-up opens only the search index", async () => {
		const GRAPH = "fake:graph-model";
		indexIds = [INDEX, GRAPH];
		fakeData.graphEmbedIndex = GRAPH;
		vaultFiles = [file("a.md")];
		try {
			platform.isMobile = true;
			await startService();
			await vi.advanceTimersByTimeAsync(MOBILE_BULK_BASE_DELAY_MS + 1_000);
			expect(stores.get(INDEX)?.open).toHaveBeenCalledTimes(1);
			expect(stores.has(GRAPH)).toBe(false);
		} finally {
			fakeData.graphEmbedIndex = null;
		}
	});

	it("catches up after the boot delay on mobile, and a crashed attempt lengthens that delay", async () => {
		platform.isMobile = true;
		vaultStorage.set(MARKER_KEY, "1"); // the previous run died
		vaultFiles = [file("a.md")];
		await startService();

		await vi.advanceTimersByTimeAsync(MOBILE_BULK_BASE_DELAY_MS * 2 - 1);
		expect(stores.size).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		// Opened by the catch-up, which found the index empty and left it to the
		// first explicit use (an empty index is a build, not a validation).
		expect(stores.get(INDEX)?.open).toHaveBeenCalledTimes(1);
	});
});

describe("bulk embed run", () => {
	it("resumes from the stored index: validation embeds only missing and stale notes", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000), file("b.md", 1_000), file("c.md", 5_000)];
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		// a.md is current, c.md is stale (indexed at an older mtime), b.md is missing,
		// and d.md was killed mid-write: a chunk-1 row with the current mtime but no chunk 0.
		vaultFiles.push(file("d.md", 1_000));
		await store.setMetadata("fake", "embed-model", 2);
		await store.putNote([
			{
				id: "d.md#1",
				path: "d.md",
				mtime: 1_000,
				chunkIndex: 1,
				vector: new Float32Array(3),
			},
		]);
		await store.putNote([
			{
				id: "a.md#0",
				path: "a.md",
				mtime: 1_000,
				chunkIndex: 0,
				vector: new Float32Array(3),
			},
		]);
		await store.putNote([
			{
				id: "c.md#0",
				path: "c.md",
				mtime: 1_000,
				chunkIndex: 0,
				vector: new Float32Array(3),
			},
		]);
		await store.putNote([
			{
				id: "gone.md#0",
				path: "gone.md",
				mtime: 1_000,
				chunkIndex: 0,
				vector: new Float32Array(3),
			},
		]);

		expect(await svc.ensureIndex(INDEX)).toBe(true);
		await vi.advanceTimersByTimeAsync(1_000);

		// Chunking prefixes each chunk with the note title; the body is what matters.
		const embedded = embedDocuments.mock.calls.flatMap(([texts]) => texts).sort();
		expect(embedded).toHaveLength(3);
		expect(embedded[0]).toContain("content of b.md");
		expect(embedded[1]).toContain("content of c.md");
		expect(embedded[2]).toContain("content of d.md");
		expect((await store.listNoteMeta()).map((n) => n.path).sort()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
		// The stale chunk-1 row of d.md was purged before the rewrite.
		expect([...store.docs.keys()].filter((id) => id.startsWith("d.md"))).toEqual(["d.md#0"]);
		expect(store.flush).toHaveBeenCalled();
		expect(indexStats.dimensions).toBe(3);
	});

	it("sets the crash marker while running and clears it on completion", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md")];
		let release: (() => void) | null = null;
		embedDocuments.mockImplementationOnce(
			(texts: string[]) =>
				new Promise<number[][]>((resolve) => {
					release = () => resolve(texts.map(() => [1, 0, 0]));
				}),
		);
		const svc = await startService();

		const run = svc.ensureIndex(INDEX); // empty index → full build
		await vi.waitFor(() => expect(vaultStorage.get(MARKER_KEY) ?? null).toBe("1"));
		if (!release) throw new Error("embedding call never started");
		(release as () => void)();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await run).toBe(true);
		expect(vaultStorage.get(MARKER_KEY) ?? null).toBeNull();
		expect(await stores.get(INDEX)?.countNotes()).toBe(3);
	});

	it("a cancelled run reports the notes it did write, not 0 (#466)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		// batchSize is 2 (see fakeData): the first batch lands, the second hangs
		// until the run is cancelled out from under it.
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(() => new Promise<number[][]>(() => {}));
		const svc = await startService();

		const run = svc.ensureIndex(INDEX); // empty index → full build
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));
		svc.cancelIndexing(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		await run;

		expect(await stores.get(INDEX)?.countNotes()).toBe(2);
		// The cached count the settings row renders matches the store, and the
		// run does not count as a completed build.
		expect(indexStats.documentCount).toBe(2);
		expect(indexStats.lastBuiltAt).toBeUndefined();
	});

	it("a cancelled rebuild drops the previous build date, so the row reads incomplete (#466)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		const svc = await startService();
		const build = svc.ensureIndex(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await build).toBe(true);
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));

		// Rebuild — the model behind the index changed, so `ensureIndex` clears the
		// store and builds again: the first batch lands, the second hangs until cancelled.
		await stores.get(INDEX)?.setMetadata("fake", "previous-model", 2);
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(() => new Promise<number[][]>(() => {}));
		const rebuild = svc.ensureIndex(INDEX);
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(4));
		svc.cancelIndexing(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		await rebuild;

		expect(indexStats.lastBuiltAt).toBeNull();
		expect(indexStats.documentCount).toBe(2);
	});

	it("validation that only removes orphans still syncs the count (#466)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		await store.setMetadata("fake", "embed-model", 2);
		for (const path of ["a.md", "gone.md"]) {
			await store.putNote([
				{
					id: `${path}#0`,
					path,
					mtime: 1_000,
					chunkIndex: 0,
					vector: new Float32Array(3),
				},
			]);
		}
		// The cache still counts the note that has since left the vault.
		indexStats.documentCount = 2;

		expect(await svc.ensureIndex(INDEX)).toBe(true);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(embedDocuments).not.toHaveBeenCalled();
		expect((await store.listNoteMeta()).map((n) => n.path)).toEqual(["a.md"]);
		expect(indexStats.documentCount).toBe(1);
	});

	it("a build finished by the next launch's validation gets its build date (#466)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(() => new Promise<number[][]>(() => {}));
		const svc = await startService();
		const run = svc.ensureIndex(INDEX);
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));
		svc.cancelIndexing(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		await run;
		expect(indexStats.lastBuiltAt).toBeUndefined();

		// "Reload": the startup validation embeds what the build missed.
		await svc.cleanup();
		service = null;
		await startService();
		await vi.advanceTimersByTimeAsync(2_000);

		expect(await stores.get(INDEX)?.countNotes()).toBe(4);
		expect(indexStats.documentCount).toBe(4);
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));
	});

	it("a routine catch-up leaves an existing build date alone", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md")];
		const svc = await startService();
		const build = svc.ensureIndex(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await build).toBe(true);
		const builtAt = indexStats.lastBuiltAt;
		expect(builtAt).toEqual(expect.any(Number));

		vaultFiles.push(file("c.md"));
		await svc.cleanup();
		service = null;
		await vi.advanceTimersByTimeAsync(60_000); // a later launch
		await startService();
		await vi.advanceTimersByTimeAsync(2_000);

		expect(await stores.get(INDEX)?.countNotes()).toBe(3);
		expect(indexStats.lastBuiltAt).toBe(builtAt);
	});

	it("re-syncs the cached count from the store when an index is opened", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md")];
		// An index whose build was interrupted by a quit: rows on disk, no count
		// ever cached. The count must be right before validation gets around to it.
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		expect(indexStats.documentCount).toBe(0);
		await store.setMetadata("fake", "embed-model", 2);
		await store.putNote([
			{
				id: "a.md#0",
				path: "a.md",
				mtime: 1_000,
				chunkIndex: 0,
				vector: new Float32Array(3),
			},
		]);
		await svc.cleanup();
		service = null;

		await startService();
		expect(indexStats.documentCount).toBe(1);
	});

	it("a fresh index gets exactly one full build when startup validation fires before ensureIndex", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md")];
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		// The real store answers over a worker round-trip, so `ensureIndex`'s reads
		// land after the zero-delay validation timer registered at open. Model that
		// by parking the two reads on a (fake) macrotask.
		for (const method of ["getMetadata", "count"] as const) {
			const original = store[method].bind(store);
			(store as unknown as Record<string, unknown>)[method] = async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
				return original();
			};
		}

		const run = svc.ensureIndex(INDEX);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(await run).toBe(true);

		// Every note embedded once — one build, not a validation run racing a build.
		const embedded = embedDocuments.mock.calls.flatMap(([texts]) => texts);
		expect(embedded).toHaveLength(3);
		expect(await store.countNotes()).toBe(3);
		// And it was the *full build*: the metadata record and the build date exist.
		expect(store.meta).not.toBeNull();
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));
	});

	it("writes the missing metadata record of a store that has rows, even with nothing to embed", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		// Built through the old validation path: a row, no record.
		await store.putNote([
			{
				id: "a.md#0",
				path: "a.md",
				mtime: 1_000,
				chunkIndex: 0,
				vector: new Float32Array(3),
			},
		]);
		expect(store.meta).toBeNull();

		expect(await svc.ensureIndex(INDEX)).toBe(true);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(embedDocuments).not.toHaveBeenCalled();
		expect(store.meta).toMatchObject({ providerId: "fake", modelId: "embed-model" });
	});
});

/** The service's private per-file hooks, reached directly: the fake vault registers no events. */
type EventHooks = {
	handleFileModify(file: FakeFile): void;
	/** What a create or modify event runs once its debounce elapses. */
	reindexModifiedFile(file: FakeFile): Promise<void>;
	handleFileRename(file: FakeFile, oldPath: string): Promise<void>;
};

function seeded(path: string, mtime: number, chunkIndex = 0): DocumentVector {
	return { id: `${path}#${chunkIndex}`, path, mtime, chunkIndex, vector: new Float32Array(3) };
}

describe("vault events during a bulk run", () => {
	it("stores the mtime the note was read at, not the one it has when the row is written", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		let release: (() => void) | null = null;
		embedDocuments.mockImplementationOnce(
			(texts: string[]) =>
				new Promise<number[][]>((resolve) => {
					release = () => resolve(texts.map(() => [1, 0, 0]));
				}),
		);
		const svc = await startService();

		const run = svc.ensureIndex(INDEX); // empty index → full build
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(1));
		// The note is edited while its embedding call is in flight: Obsidian
		// updates the TFile's stat in place.
		vaultFiles[0].stat.mtime = 2_000;
		if (!release) throw new Error("embedding call never started");
		(release as () => void)();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await run).toBe(true);

		// The row carries the read-time stamp, so it reads as stale against the file …
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(1_000);

		// … and the next launch's validation re-indexes it. (Stamping at write
		// time stored 2_000 here, and the edit was never picked up.)
		await svc.cleanup();
		service = null;
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(2);
		expect(embedDocuments.mock.calls[1][0][0]).toContain("content of a.md");
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(2_000);
	});

	it("an edit dropped during a full build is applied by a catch-up validation once the build ends", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000), file("b.md", 1_000), file("c.md", 1_000), file("d.md", 1_000)];
		// batchSize is 2: the first batch (a, b) lands, the second hangs until released.
		let release: (() => void) | null = null;
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(
				(texts: string[]) =>
					new Promise<number[][]>((resolve) => {
						release = () => resolve(texts.map(() => [1, 0, 0]));
					}),
			);
		const svc = await startService();

		const run = svc.ensureIndex(INDEX); // empty index → full build
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(1_000);

		// a.md — already written by the build — is edited while the build runs.
		vaultFiles[0].stat.mtime = 2_000;
		(svc as unknown as EventHooks).handleFileModify(vaultFiles[0]);
		await vi.advanceTimersByTimeAsync(5_000); // the modify debounce
		// The event was not applied to a store a bulk run is writing …
		expect(embedDocuments).toHaveBeenCalledTimes(2);
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(1_000);

		if (!release) throw new Error("embedding call never started");
		(release as () => void)();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await run).toBe(true);
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));

		// … but the build, once complete, scheduled a validation that repairs exactly that note.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(3);
		expect(embedDocuments.mock.calls[2][0]).toHaveLength(1);
		expect(embedDocuments.mock.calls[2][0][0]).toContain("content of a.md");
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(2_000);
		expect(await stores.get(INDEX)?.countNotes()).toBe(4);
	});

	it("a cancelled build schedules no catch-up, but leaves the partial index unvalidated so a retry finishes it", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000), file("b.md", 1_000), file("c.md", 1_000), file("d.md", 1_000)];
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(() => new Promise<number[][]>(() => {}));
		const svc = await startService();

		const run = svc.ensureIndex(INDEX);
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));
		vaultFiles[0].stat.mtime = 2_000;
		(svc as unknown as EventHooks).handleFileModify(vaultFiles[0]);
		await vi.advanceTimersByTimeAsync(5_000);
		svc.cancelIndexing(INDEX);
		await vi.advanceTimersByTimeAsync(1_000);
		await run;

		// The user asked for the writes to stop: nothing resumes on its own.
		await vi.advanceTimersByTimeAsync(5_000);
		expect(embedDocuments).toHaveBeenCalledTimes(2);
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(1_000);

		// But a and b are not a validated index. The next `ensureIndex` — a
		// search, or the settings row's re-index — schedules the validation that
		// finishes the build: c and d are missing, a is stale.
		expect(await svc.ensureIndex(INDEX)).toBe(true);
		await vi.advanceTimersByTimeAsync(1_000);
		const resumed = embedDocuments.mock.calls.slice(2).flatMap(([texts]) => texts);
		expect(resumed.map((text) => text.match(/content of (\S+)/)?.[1]).sort()).toEqual(["a.md", "c.md", "d.md"]);
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(2_000);
		expect(await stores.get(INDEX)?.countNotes()).toBe(4);
	});
});

describe("unreachable provider", () => {
	it("a refused connection stops the run after the first batch, with no per-entry retries", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		// What reaches the indexer through the OpenAI client when the local
		// server is not running: the SDK's wrapper, Electron's error on `cause`.
		embedDocuments.mockImplementation(async () => {
			throw Object.assign(new Error("Connection error."), { cause: new Error("net::ERR_CONNECTION_REFUSED") });
		});
		// Desktop start: the open schedules the startup validation, which finds
		// an empty store and runs the full build itself.
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		// One batch, then stop: no second batch, no entry-by-entry fallback.
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		expect(embedQuery).not.toHaveBeenCalled();
		expect(showActionNotice).toHaveBeenCalledWith(
			expect.stringMatching(/not reachable/),
			expect.anything(),
			expect.anything(),
		);
		// Nothing was written, and the run does not count as a build.
		expect(await stores.get(INDEX)?.countNotes()).toBe(0);
		expect(indexStats.lastBuiltAt).toBeUndefined();
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});

	it("a persistent timeout splits the batch down to one chunk, retries that once, then stops", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md"), file("e.md"), file("f.md")];
		embedDocuments.mockImplementation(async () => {
			throw new DOMException("Request timed out after 60000ms", "TimeoutError");
		});
		await startService();
		await vi.advanceTimersByTimeAsync(10_000);

		// [a, b] timed out, so it was split; [a] alone timed out, was retried
		// once as the same request, and the second failure stopped the run.
		expect(embedDocuments).toHaveBeenCalledTimes(3);
		expect(embedDocuments.mock.calls[0][0]).toHaveLength(2);
		expect(embedDocuments.mock.calls[1][0]).toEqual([embedDocuments.mock.calls[0][0][0]]);
		expect(embedDocuments.mock.calls[2][0]).toEqual(embedDocuments.mock.calls[1][0]);
		expect(embedQuery).not.toHaveBeenCalled();
		expect(showActionNotice).toHaveBeenCalledTimes(1);
		expect(await stores.get(INDEX)?.countNotes()).toBe(0);
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});

	it("a timed-out batch is split, the smaller size sticks, and the build completes whole", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		embedDocuments.mockImplementationOnce(async () => {
			throw new DOMException("Request timed out after 60000ms", "TimeoutError");
		});
		await startService();
		await vi.advanceTimersByTimeAsync(10_000);

		// [a, b] timed out and went again as [a], [b]; the rest of the run kept
		// the batch size that worked rather than timing out on every batch.
		const [first, ...rest] = embedDocuments.mock.calls.map(([texts]) => texts);
		expect(first).toHaveLength(2);
		expect(rest.slice(0, 2)).toEqual([[first[0]], [first[1]]]);
		expect(rest.every((texts) => texts.length === 1)).toBe(true);
		expect(rest).toHaveLength(4);
		expect(showActionNotice).not.toHaveBeenCalled();
		expect(await stores.get(INDEX)?.countNotes()).toBe(4);
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));
		const report = await service?.getReport(INDEX);
		expect(report?.skippedFiles).toEqual([]);
	});
	it("after a nested split, the rest of the batch goes out at the smallest size that worked", async () => {
		platform.isMobile = false;
		configuredBatchSize = 8;
		vaultFiles = ["a", "b", "c", "d", "e", "f", "g", "h"].map((name) => file(`${name}.md`));
		// Anything over two chunks times out.
		embedDocuments.mockImplementation(async (texts: string[]) => {
			if (texts.length > 2) throw new DOMException("Request timed out after 60000ms", "TimeoutError");
			return texts.map(() => [1, 0, 0]);
		});
		await startService();
		await vi.advanceTimersByTimeAsync(30_000);

		// 8 timed out → 4 timed out → 2, 2 worked → the other half goes as 2, 2,
		// never again as one request of 4.
		expect(embedDocuments.mock.calls.map(([texts]) => texts.length)).toEqual([8, 4, 2, 2, 2, 2]);
		expect(showActionNotice).not.toHaveBeenCalled();
		expect(await stores.get(INDEX)?.countNotes()).toBe(8);
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});
});

describe("indexing review follow-ups", () => {
	it("re-indexes a note whose stored mtime is newer than the file's (restored from a backup)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		await store.setMetadata("fake", "embed-model", 2);
		// Indexed at 5_000, then the note was put back from a backup dated 1_000.
		await store.putNote([seeded("a.md", 5_000)]);

		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		expect(store.docs.get("a.md#0")?.mtime).toBe(1_000);
	});

	it("a note the provider rejects is left alone on later launches until it changes", async () => {
		platform.isMobile = false;
		vaultFiles = [file("ok.md", 1_000), file("bad.md", 1_000)];
		const rejectBad = async (texts: string[]) => {
			if (texts.some((text) => text.includes("content of bad.md")))
				throw Object.assign(new Error("400 content policy"), { status: 400 });
			return texts.map(() => [1, 0, 0]);
		};
		embedDocuments.mockImplementation(rejectBad);
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		// The batch failed, the per-entry fallback wrote ok.md and gave up on bad.md.
		const store = stores.get(INDEX);
		expect(store?.docs.has("ok.md#0")).toBe(true);
		expect(store?.docs.has("bad.md#0")).toBe(false);
		expect(indexStats.failedNotes).toEqual({ "bad.md": 1_000 });
		// The bar reaches 100 %: the failed note left the total.
		expect(svc.getProgress(INDEX)).toMatchObject({ total: 1, indexed: 1, skipped: 1, percentage: 100 });
		expect((await svc.getReport(INDEX))?.skippedFiles).toEqual([{ path: "bad.md", reason: "embed-error" }]);
		const attempts = embedDocuments.mock.calls.length;

		// Next launch: the note is missing from the index, but not retried.
		await svc.cleanup();
		service = null;
		const relaunched = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(attempts);
		expect((await relaunched.getReport(INDEX))?.skippedFiles).toEqual([{ path: "bad.md", reason: "embed-error" }]);

		// An edit puts it back in play; it succeeds now and the entry is gone.
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
		vaultFiles[1].stat.mtime = 2_000;
		await relaunched.cleanup();
		service = null;
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.get("bad.md#0")?.mtime).toBe(2_000);
		expect(indexStats.failedNotes).toEqual({});
	});

	it("a rejected re-embed of an edited note drops its stale vectors and is not retried", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.get("a.md#0")?.mtime).toBe(1_000);

		// The edit is rejected: the pre-edit vectors must not keep the note
		// searchable, nor make validation see a stale note to retry.
		embedDocuments.mockImplementation(async () => {
			throw Object.assign(new Error("400 content policy"), { status: 400 });
		});
		vaultFiles[0].stat.mtime = 2_000;
		(svc as unknown as EventHooks).handleFileModify(vaultFiles[0]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(stores.get(INDEX)?.docs.size).toBe(0);
		expect(indexStats.failedNotes).toEqual({ "a.md": 2_000 });
		const attempts = embedDocuments.mock.calls.length;

		await svc.cleanup();
		service = null;
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(attempts);
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});

	it("a provider-wide failure is not remembered against the note", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000), file("b.md", 1_000)];
		// An expired key: every request fails, none of them says anything about a note.
		embedDocuments.mockImplementation(async () => {
			throw Object.assign(new Error("401 Incorrect API key provided"), { status: 401 });
		});
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.size).toBe(0);
		expect(indexStats.failedNotes).toBeUndefined();

		// Same on the incremental path.
		const created = file("c.md");
		vaultFiles.push(created);
		await (svc as unknown as EventHooks).reindexModifiedFile(created);
		expect(indexStats.failedNotes).toBeUndefined();

		// The key is fixed: the next launch indexes every note.
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
		await svc.cleanup();
		service = null;
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await stores.get(INDEX)?.countNotes()).toBe(3);
	});

	it("a failed read or store write on the incremental path is not recorded as a rejection", async () => {
		platform.isMobile = false;
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		const unreadable = file("a.md");
		vaultFiles.push(unreadable);
		readFailures.add("a.md");
		await (svc as unknown as EventHooks).reindexModifiedFile(unreadable);
		expect(embedDocuments).not.toHaveBeenCalled();
		expect(indexStats.failedNotes).toBeUndefined();

		// Readable now; the write fails instead.
		readFailures.clear();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		const putNote = store.putNote.bind(store);
		store.putNote = async () => {
			throw new Error("QuotaExceededError");
		};
		await (svc as unknown as EventHooks).reindexModifiedFile(unreadable);
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		expect(indexStats.failedNotes).toBeUndefined();
		store.putNote = putNote;
	});

	it("a privacy-rule change re-validates: notes now private go, notes now allowed come in", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("secret.md")];
		providerTrusted = false;
		privatePaths = new Set(["secret.md"]);
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		const store = stores.get(INDEX);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["a.md#0"]);

		// The user swaps which note is private.
		privatePaths = new Set(["a.md"]);
		for (const listener of privacyListeners) listener();
		await vi.advanceTimersByTimeAsync(1_000);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["secret.md#0"]);
	});

	it("a content-indexing change re-validates: a group switched on comes in, switched off goes", async () => {
		platform.isMobile = false;
		const pdf: FakeFile = { ...file("paper.pdf"), basename: "paper", extension: "pdf" };
		vaultFiles = [file("a.md"), pdf];
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		const store = stores.get(INDEX);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["a.md#0"]);

		pdfContent = true;
		for (const listener of contentIndexingListeners) listener();
		await vi.advanceTimersByTimeAsync(1_000);
		expect([...(store?.docs.keys() ?? [])].sort()).toEqual(["a.md#0", "paper.pdf#0"]);

		pdfContent = false;
		for (const listener of contentIndexingListeners) listener();
		await vi.advanceTimersByTimeAsync(1_000);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["a.md#0"]);
	});

	it("reports the PDF tail as its own phase, and clears it when the run ends", async () => {
		platform.isMobile = false;
		pdfContent = true;
		const pdf = (path: string): FakeFile => ({ ...file(path), basename: path, extension: "pdf" });
		vaultFiles = [pdf("one.pdf"), file("a.md"), file("b.md"), pdf("two.pdf")];
		const svc = await startService();
		const seen: Array<{ done: number; total: number; active: boolean } | null | undefined> = [];
		svc.onProgress((progress) => seen.push(progress.extraction && { ...progress.extraction }), INDEX);
		await vi.advanceTimersByTimeAsync(1_000);

		// Announced from the start, entered once the notes are read, counted per PDF.
		expect(seen).toContainEqual({ done: 0, total: 2, active: false });
		expect(seen).toContainEqual({ done: 0, total: 2, active: true });
		expect(seen).toContainEqual({ done: 2, total: 2, active: true });
		expect(svc.getProgress(INDEX).extraction ?? null).toBeNull();
		expect(stores.get(INDEX)?.docs.size).toBe(4);
	});

	it("a note that stopped being indexable is dropped when its next event arrives", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.size).toBe(1);

		providerTrusted = false;
		privatePaths = new Set(["a.md"]);
		vaultFiles[0].stat.mtime = 2_000;
		(svc as unknown as EventHooks).handleFileModify(vaultFiles[0]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(stores.get(INDEX)?.docs.size).toBe(0);
		expect(embedDocuments).toHaveBeenCalledTimes(1);
	});

	it("a full build over a store holding only an interrupted build's partial rows purges them first", async () => {
		platform.isMobile = false;
		vaultFiles = [file("big.md", 1_000)];
		await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		await store.setMetadata("fake", "embed-model", 2);
		// Killed after two of three chunks: rows exist, but no chunk 0 — so the
		// index reads as empty and the full build runs. The note is one chunk now.
		await store.putNote([seeded("big.md", 1_000, 1)]);
		await store.putNote([seeded("big.md", 1_000, 2)]);

		await vi.advanceTimersByTimeAsync(1_000);
		expect([...store.docs.keys()]).toEqual(["big.md#0"]);
		expect(indexStats.lastBuiltAt).toEqual(expect.any(Number));
	});

	it("deleteIndex stops the run in flight and waits for it before clearing the store", async () => {
		platform.isMobile = false;
		// `deleteIndex` ends by dropping the IndexedDB databases; the fake store
		// has none, so a request that succeeds at once stands in for the factory
		// (fake-indexeddb runs on `setImmediate`, which the fake timers hold).
		vi.stubGlobal("indexedDB", {
			deleteDatabase: () => {
				const request: { onsuccess?: () => void } = {};
				queueMicrotask(() => request.onsuccess?.());
				return request;
			},
		});
		vaultFiles = [file("a.md"), file("b.md"), file("c.md"), file("d.md")];
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(() => new Promise<number[][]>(() => {}));
		const svc = await startService();
		const build = svc.ensureIndex(INDEX);
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));
		const store = stores.get(INDEX);
		expect(store?.docs.size).toBe(2);

		await svc.deleteIndex(INDEX);
		// The run had settled before the store was cleared, so nothing lands after.
		expect(await build).toBe(true);
		expect(store?.docs.size).toBe(0);
		expect(store?.close).toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(store?.docs.size).toBe(0);
		expect(svc.getProgress(INDEX).isIndexing).toBe(false);
	});

	it("embeds a note through embedDocuments on the incremental path too, never embedQuery", async () => {
		platform.isMobile = false;
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000); // nothing to validate
		const created = file("a.md");
		vaultFiles.push(created);
		await (svc as unknown as EventHooks).reindexModifiedFile(created);
		expect(embedQuery).not.toHaveBeenCalled();
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		expect(stores.get(INDEX)?.docs.has("a.md#0")).toBe(true);
	});
});

describe("atomic notes and renames", () => {
	it("a multi-chunk note whose chunks span batches is written once, whole", async () => {
		platform.isMobile = false;
		vaultFiles = [file("long.md"), file("short.md")];
		// ~60k chars against a ~6k-char chunk budget: many chunks, more than the batch size of 2.
		longContent = "word ".repeat(12_000);
		const svc = await startService();
		const store = stores.get(INDEX);
		if (!store) throw new Error("store not opened");
		const putNote = vi.spyOn(store, "putNote");
		await vi.advanceTimersByTimeAsync(1_000);

		const longWrites = putNote.mock.calls.filter(([chunks]) => chunks[0].path === "long.md");
		expect(longWrites).toHaveLength(1);
		expect(longWrites[0][0].length).toBeGreaterThan(2);
		expect(longWrites[0][0].map((c) => c.chunkIndex)).toEqual(longWrites[0][0].map((_, i) => i));
		expect(embedDocuments.mock.calls.length).toBeGreaterThan(1);
		expect(svc.getProgress(INDEX)).toMatchObject({ indexed: 2, total: 2, percentage: 100 });
	});

	it("chunks stay small even when the model's window is large (#543)", async () => {
		platform.isMobile = false;
		vaultFiles = [file("long.md")];
		// 20k chars would fit one 8191-token window (~24.5k chars) as a single
		// chunk; the per-chunk cap splits it so no request carries a whole note.
		longContent = "word ".repeat(4_000);
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		const texts = embedDocuments.mock.calls.flatMap(([batch]) => batch);
		expect(texts.length).toBeGreaterThan(2);
		expect(Math.max(...texts.map((text) => text.length))).toBeLessThanOrEqual(2048 * 3);
	});

	it("a note that fails one chunk reaches the store not at all", async () => {
		platform.isMobile = false;
		vaultFiles = [file("long.md")];
		longContent = "word ".repeat(6_000);
		embedDocuments.mockImplementation(async (texts: string[]) => {
			// The batch fails; on the per-entry retry the provider rejects every chunk of the note.
			if (texts.length === 1) throw Object.assign(new Error("400 content policy"), { status: 400 });
			throw new Error("batch failed");
		});
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.size).toBe(0);
		expect(indexStats.failedNotes).toEqual({ "long.md": 1_000 });
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});

	it("a rename re-keys the stored rows without a provider call", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(1);

		const renamed = file("folder/b.md", 1_000);
		vaultFiles = [renamed];
		await (svc as unknown as EventHooks).handleFileRename(renamed, "a.md");
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		const store = stores.get(INDEX);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["folder/b.md#0"]);
		expect(store?.docs.get("folder/b.md#0")?.mtime).toBe(1_000);
	});

	it("a rename during a bulk run waits for the run, so a note the run writes back moves too", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000), file("b.md", 1_000), file("c.md", 1_000), file("d.md", 1_000)];
		// batchSize 2: the first batch (a, b) lands, the second hangs until released.
		let release: (() => void) | null = null;
		embedDocuments
			.mockImplementationOnce(async (texts: string[]) => texts.map(() => [1, 0, 0]))
			.mockImplementationOnce(
				(texts: string[]) =>
					new Promise<number[][]>((resolve) => {
						release = () => resolve(texts.map(() => [1, 0, 0]));
					}),
			);
		const svc = await startService();
		const build = svc.ensureIndex(INDEX);
		await vi.waitFor(() => expect(embedDocuments).toHaveBeenCalledTimes(2));

		// c.md — read by the run, not yet written — is renamed while the batch is in flight.
		const renamed = file("moved/c.md", 1_000);
		vaultFiles = [vaultFiles[0], vaultFiles[1], renamed, vaultFiles[3]];
		const rename = (svc as unknown as EventHooks).handleFileRename(renamed, "c.md");
		await vi.advanceTimersByTimeAsync(10);
		// Deferred: nothing moved yet, and the run still owns the store.
		expect(stores.get(INDEX)?.docs.has("moved/c.md#0")).toBe(false);

		if (!release) throw new Error("embedding call never started");
		(release as () => void)();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await build).toBe(true);
		await rename;
		// The run wrote c.md under its old path; the rename moved it, leaving no orphan.
		expect([...(stores.get(INDEX)?.docs.keys() ?? [])].sort()).toEqual([
			"a.md#0",
			"b.md#0",
			"d.md#0",
			"moved/c.md#0",
		]);
		expect(embedDocuments).toHaveBeenCalledTimes(2);
	});

	it("a rename onto a private path drops the vectors; a rename of an unindexed note embeds it", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		providerTrusted = false;
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		const hooks = svc as unknown as EventHooks;

		privatePaths = new Set(["private/a.md"]);
		const hidden = file("private/a.md", 1_000);
		vaultFiles = [hidden];
		await hooks.handleFileRename(hidden, "a.md");
		expect(stores.get(INDEX)?.docs.size).toBe(0);
		expect(embedDocuments).toHaveBeenCalledTimes(1);

		const back = file("a.md", 1_000);
		vaultFiles = [back];
		await hooks.handleFileRename(back, "private/a.md");
		expect(embedDocuments).toHaveBeenCalledTimes(2);
		expect([...(stores.get(INDEX)?.docs.keys() ?? [])]).toEqual(["a.md#0"]);
	});
});

describe("provider rename", () => {
	it("moves the index's vectors to the new id instead of rebuilding", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md"), file("b.md"), file("c.md")];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		const oldStore = stores.get(INDEX);
		expect(oldStore?.docs.size).toBe(3);
		const embedCalls = embedDocuments.mock.calls.length;

		// `renameProvider` re-keys the config first, then awaits the listeners.
		const renamed = "fake-renamed:embed-model";
		indexIds = [renamed];
		fakeData.searchEmbedIndex = renamed;
		await Promise.all([...renameListeners].map((listener) => listener("fake", "fake-renamed")));

		expect(oldStore?.close).toHaveBeenCalled();
		expect(stores.get(renamed)?.docs.size).toBe(3);
		expect((await svc.getStats(renamed)).documentCount).toBe(3);
		// Nothing was re-embedded, and the validation that follows finds nothing to do.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(embedCalls);
		expect(oldStore?.docs.size).toBe(0);
	});
});

describe("notes with no text to embed (#541)", () => {
	it("are skipped instead of embedded title-only, and not re-read on later launches until they change", async () => {
		platform.isMobile = false;
		vaultFiles = [file("ok.md", 1_000), file("Sketch.excalidraw.md", 1_000)];
		emptyPaths = new Set(["Sketch.excalidraw.md"]);
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		const store = stores.get(INDEX);
		expect([...(store?.docs.keys() ?? [])]).toEqual(["ok.md#0"]);
		expect(embedDocuments.mock.calls.flat(2).some((text) => String(text).includes("Sketch"))).toBe(false);
		expect(indexStats.emptyNotes).toEqual({ "Sketch.excalidraw.md": 1_000 });
		expect(indexStats.failedNotes).toEqual({});
		expect((await svc.getReport(INDEX))?.skippedFiles).toEqual([{ path: "Sketch.excalidraw.md", reason: "empty" }]);

		// Next launch: still absent from the store, but not read or embedded again.
		const attempts = embedDocuments.mock.calls.length;
		await svc.cleanup();
		service = null;
		const relaunched = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(embedDocuments).toHaveBeenCalledTimes(attempts);
		expect((await relaunched.getReport(INDEX))?.skippedFiles).toEqual([
			{ path: "Sketch.excalidraw.md", reason: "empty" },
		]);

		// The user writes on the back of the note: it is embedded and the verdict goes.
		emptyPaths = new Set();
		vaultFiles[1].stat.mtime = 2_000;
		await (relaunched as unknown as EventHooks).reindexModifiedFile(vaultFiles[1]);
		expect(stores.get(INDEX)?.docs.get("Sketch.excalidraw.md#0")?.mtime).toBe(2_000);
		expect(indexStats.emptyNotes).toEqual({});
	});

	it("an indexed note that is emptied drops its stale vectors", async () => {
		platform.isMobile = false;
		vaultFiles = [file("a.md", 1_000)];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(stores.get(INDEX)?.docs.has("a.md#0")).toBe(true);

		emptyPaths = new Set(["a.md"]);
		vaultFiles[0].stat.mtime = 2_000;
		await (svc as unknown as EventHooks).reindexModifiedFile(vaultFiles[0]);
		expect(stores.get(INDEX)?.docs.has("a.md#0")).toBe(false);
		expect(indexStats.emptyNotes).toEqual({ "a.md": 2_000 });
	});

	it("a drawing being drawn is re-read once it is left alone, not on every autosave", async () => {
		platform.isMobile = false;
		vaultFiles = [file("Sketch.excalidraw.md", 1_000)];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		embedDocuments.mockClear();
		const hooks = svc as unknown as EventHooks;

		// Excalidraw autosaves every few seconds while the user draws.
		for (let mtime = 2_000; mtime <= 6_000; mtime += 1_000) {
			vaultFiles[0].stat.mtime = mtime;
			hooks.handleFileModify(vaultFiles[0]);
			await vi.advanceTimersByTimeAsync(5_000);
		}
		expect(embedDocuments).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(25_000);
		expect(embedDocuments).toHaveBeenCalledTimes(1);
		expect(stores.get(INDEX)?.docs.get("Sketch.excalidraw.md#0")?.mtime).toBe(6_000);
	});
});

describe("document-side prefixes (EmbeddingGemma)", () => {
	const EG_INDEX = "fake:embeddinggemma-2";
	const DOC_PREFIX = "title: none | text: ";

	beforeEach(() => {
		indexIds = [EG_INDEX];
		fakeData.searchEmbedIndex = EG_INDEX;
		platform.isMobile = false;
	});

	const embeddedTexts = () => embedDocuments.mock.calls.flatMap(([texts]) => texts);

	it("prefixes every chunk of a bulk build", async () => {
		vaultFiles = [file("a.md"), file("b.md"), file("c.md")];
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		const texts = embeddedTexts();
		expect(texts).toHaveLength(3);
		for (const text of texts) expect(text.startsWith(DOC_PREFIX)).toBe(true);
	});

	it("prefixes the per-entry retry after a failed batch", async () => {
		vaultFiles = [file("a.md"), file("b.md")];
		embedDocuments.mockRejectedValueOnce(new Error("batch exploded"));
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		// One failed batch of two, then one call per entry.
		const singles = embedDocuments.mock.calls.slice(1).map(([texts]) => texts);
		expect(singles).toHaveLength(2);
		for (const [text] of singles) expect(text.startsWith(DOC_PREFIX)).toBe(true);
		expect(stores.get(EG_INDEX)?.docs.has("a.md#0")).toBe(true);
	});

	it("prefixes a single-note reindex", async () => {
		vaultFiles = [file("a.md")];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(1_000);
		embedDocuments.mockClear();

		vaultFiles[0].stat.mtime = 2_000;
		await (svc as unknown as EventHooks).reindexModifiedFile(vaultFiles[0]);

		expect(embedDocuments).toHaveBeenCalledTimes(1);
		const [text] = embedDocuments.mock.calls[0][0];
		expect(text.startsWith(DOC_PREFIX)).toBe(true);
		expect(text).toContain("content of a.md");
	});

	it("keeps prefixed chunks inside the chunk budget", async () => {
		// 2048 tokens × 3 chars: the cap a prefixed chunk must still fit under.
		const chunkCap = 2048 * 3;
		vaultFiles = [file("long.md")];
		longContent = "word ".repeat(12_000);
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		const texts = embeddedTexts();
		expect(texts.length).toBeGreaterThan(1);
		for (const text of texts) expect(text.length).toBeLessThanOrEqual(chunkCap);
		// Packed right up to the cap, so a budget that forgot the prefix would overflow it.
		expect(Math.max(...texts.map((text) => text.length))).toBeGreaterThan(chunkCap - DOC_PREFIX.length * 2);
	});

	it("leaves documents raw for a model without a document prefix", async () => {
		indexIds = [INDEX];
		fakeData.searchEmbedIndex = INDEX;
		vaultFiles = [file("a.md")];
		await startService();
		await vi.advanceTimersByTimeAsync(1_000);

		for (const text of embeddedTexts()) expect(text.startsWith(DOC_PREFIX)).toBe(false);
	});
});

describe("notes the provider finds too large (#543)", () => {
	/** A llama.cpp-like server: refuses the whole request if any input is over `limit` characters. */
	const limitTo = (limit: number) =>
		embedDocuments.mockImplementation(async (texts: string[]) => {
			if (texts.some((text) => text.length > limit)) {
				throw Object.assign(new Error("input (3102 tokens) is too large to process."), { status: 400 });
			}
			return texts.map(() => [1, 0, 0]);
		});
	afterEach(() => {
		embedDocuments.mockImplementation(async (texts: string[]) => texts.map(() => [1, 0, 0]));
	});
	const rowsOf = (path: string) => [...(stores.get(INDEX)?.docs.values() ?? [])].filter((doc) => doc.path === path);

	it("a build splits the note smaller until it fits, and stores it whole beside its neighbours", async () => {
		platform.isMobile = false;
		longContent = "Some sentence of the note. ".repeat(600); // ~16k chars: several chunks of 6144
		vaultFiles = [file("a.md"), file("long.md"), file("z.md")];
		limitTo(2_000);
		await startService();
		await vi.advanceTimersByTimeAsync(30_000);

		const rows = rowsOf("long.md");
		expect(rows.length).toBeGreaterThanOrEqual(8);
		expect(rows.map((row) => row.chunkIndex).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual(rows.map((_, i) => i));
		expect(await stores.get(INDEX)?.countNotes()).toBe(3);
		expect(indexStats.failedNotes ?? {}).toEqual({});
		expect((await service?.getReport(INDEX))?.skippedFiles).toEqual([]);
		// Once re-embedded, the note's original chunks are not sent again.
		const lastOversized = embedDocuments.mock.calls.findLastIndex(([texts]) => texts.some((t) => t.length > 2_000));
		const firstSmall = embedDocuments.mock.calls.findIndex(
			([texts]) => texts[0].includes("Some sentence") && texts.every((t) => t.length <= 2_000),
		);
		expect(lastOversized).toBeLessThan(firstSmall);
	});

	it("re-indexing one edited note splits it the same way", async () => {
		platform.isMobile = false;
		vaultFiles = [file("long.md")];
		const svc = await startService();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(rowsOf("long.md")).toHaveLength(1);

		longContent = "Some sentence of the note. ".repeat(600);
		limitTo(2_000);
		vaultFiles[0].stat.mtime = 2_000;
		(svc as unknown as EventHooks).handleFileModify(vaultFiles[0]);
		await vi.advanceTimersByTimeAsync(10_000);

		const rows = rowsOf("long.md");
		expect(rows.length).toBeGreaterThanOrEqual(8);
		expect(rows.every((row) => row.mtime === 2_000)).toBe(true);
	});

	it("gives up on a note whose smallest chunks are still refused, and remembers it", async () => {
		platform.isMobile = false;
		longContent = "Some sentence of the note. ".repeat(100);
		vaultFiles = [file("a.md"), file("long.md")];
		limitTo(50);
		await startService();
		await vi.advanceTimersByTimeAsync(30_000);

		expect(rowsOf("long.md")).toEqual([]);
		expect(rowsOf("a.md")).toHaveLength(1);
		expect(indexStats.failedNotes).toEqual({ "long.md": 1_000 });
		expect(embedDocuments.mock.calls.length).toBeLessThan(10);
	});

	it("tries the smallest chunk size before giving up, when halving would step over it", async () => {
		platform.isMobile = false;
		// One chunk of ~700 characters: half is 350, under the 384 minimum.
		longContent = "Some sentence of the note. ".repeat(25);
		vaultFiles = [file("long.md")];
		limitTo(384);
		await startService();
		await vi.advanceTimersByTimeAsync(30_000);

		expect(rowsOf("long.md").length).toBeGreaterThan(1);
		expect(indexStats.failedNotes ?? {}).toEqual({});
	});

	it("halves a smaller-chunk batch that times out, and keeps that size for the rest of the run", async () => {
		platform.isMobile = false;
		configuredBatchSize = 4;
		longContent = "Some sentence of the note. ".repeat(600);
		vaultFiles = [file("long.md"), ...["p", "q", "r", "s"].map((name) => file(`${name}.md`))];
		// Refuses long inputs, and is too slow for more than two at once.
		embedDocuments.mockImplementation(async (texts: string[]) => {
			if (texts.some((text) => text.length > 2_000)) {
				throw Object.assign(new Error("input is too large to process"), { status: 400 });
			}
			if (texts.length > 2) throw new DOMException("Request timed out after 60000ms", "TimeoutError");
			return texts.map(() => [1, 0, 0]);
		});
		await startService();
		await vi.advanceTimersByTimeAsync(60_000);

		expect(rowsOf("long.md").length).toBeGreaterThanOrEqual(8);
		expect(await stores.get(INDEX)?.countNotes()).toBe(5);
		expect((await service?.getReport(INDEX))?.skippedFiles).toEqual([]);
		// One timeout taught it the size; no later batch repeated it.
		const timedOut = embedDocuments.mock.calls.filter(
			([texts]) => texts.length > 2 && texts.every((text) => text.length <= 2_000),
		);
		expect(timedOut).toHaveLength(1);
	});

	it("cancelling while a timed-out retry batch waits sends no further request", async () => {
		platform.isMobile = false;
		configuredBatchSize = 4;
		longContent = "Some sentence of the note. ".repeat(600);
		vaultFiles = [file("long.md")];
		let timeouts = 0;
		embedDocuments.mockImplementation(async (texts: string[]) => {
			if (texts.some((text) => text.length > 2_000)) {
				throw Object.assign(new Error("input is too large to process"), { status: 400 });
			}
			timeouts++;
			throw new DOMException("Request timed out after 60000ms", "TimeoutError");
		});
		const svc = await startService();
		for (let i = 0; i < 100 && timeouts === 0; i++) await vi.advanceTimersByTimeAsync(100);
		expect(timeouts).toBe(1);

		const sent = embedDocuments.mock.calls.length;
		svc.cancelIndexing(INDEX);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(embedDocuments).toHaveBeenCalledTimes(sent);
		expect(rowsOf("long.md")).toEqual([]);
		expect(indexStats.failedNotes ?? {}).toEqual({});
	});
});
