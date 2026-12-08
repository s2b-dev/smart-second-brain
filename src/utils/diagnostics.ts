/**
 * The diagnostics report behind Settings → Troubleshooting → "Copy diagnostics": everything a
 * bug report needs, as one Markdown block the user pastes into the issue form.
 *
 * This module is the pure half: it formats a {@link DiagnosticsSnapshot} that the caller has
 * already gathered (`views/settings/collectDiagnostics.ts`), so tests can drive it with fixed
 * inputs. The text is deliberately English, like the issue templates it is pasted into.
 *
 * What it must never contain: API keys or secret IDs, endpoint URLs, the vault name or path,
 * or note content. The snapshot carries none of those by construction (template names, model
 * names and counts only); the one free-text part, the logged problems, is scrubbed here: every
 * string in `redact` (secrets, their IDs, configured endpoints, the vault name and path) is
 * replaced, and so is anything shaped like a URL or a bearer key.
 */

/** The subset of Obsidian's `Platform` this needs, so tests can pass a plain object. */
export interface DiagnosticsPlatform {
	isMobileApp: boolean;
	isIosApp: boolean;
	isAndroidApp: boolean;
	isMacOS: boolean;
	isWin: boolean;
	isLinux: boolean;
}

export interface DiagnosticsProblem {
	/** ms since epoch */
	time: number;
	level: "warn" | "error";
	message: string;
}

export interface DiagnosticsIndex {
	/** Provider template name, e.g. "Ollama" (never the instance's user-chosen name). */
	provider: string;
	model: string;
	documentCount: number;
	/** null when the index has never been fully built */
	lastBuiltAt: number | null;
	usedForSearch: boolean;
	usedForGraph: boolean;
}

export interface DiagnosticsSnapshot {
	build: {
		pluginVersion: string;
		/** Obsidian's `apiVersion`, which tracks the running app version. */
		appVersion: string;
		/** The desktop installer (Electron app) version, when known. */
		installerVersion: string | null;
		platform: DiagnosticsPlatform;
		osVersion: string | null;
		/** Obsidian's UI language code, e.g. "en". */
		language: string;
		/** Whether the verbose-logging toggle is on. */
		verboseLogging: boolean;
	};
	/** null when the host's plugin registry could not be read. */
	plugins: { name: string; version: string }[] | null;
	/** Active theme name; "" is Obsidian's default theme, null when unreadable. */
	theme: string | null;
	setup: {
		/** Provider template name of each configured provider instance, one entry per instance. */
		providers: string[];
		/** `Provider · model`, or null when the active agent has no chat model. */
		chatModel: string | null;
		indexes: DiagnosticsIndex[];
		privacy: {
			mode: "private-by-default" | "public-by-default";
			/** Whether any note or rule is listed in the privacy filter. */
			hasListedNotes: boolean;
		};
		/** null when skills have not been discovered yet. */
		skillsOn: string[] | null;
		toolsOff: string[];
	};
	problems: { entries: readonly DiagnosticsProblem[]; dropped: number };
	/** Literal strings to scrub from free text (secrets, secret IDs, endpoints, vault name/path). */
	redact: readonly string[];
}

const UNKNOWN = "unknown";

/**
 * The OS name. Mobile apps are checked first: on an iPad, Obsidian's `isMacOS` can also be
 * true (iPadOS reports a Mac user agent), and the app flag is the authoritative one.
 */
export function diagnosticsOsName(platform: DiagnosticsPlatform): string {
	if (platform.isIosApp) return "iOS";
	if (platform.isAndroidApp) return "Android";
	if (platform.isMacOS) return "macOS";
	if (platform.isWin) return "Windows";
	if (platform.isLinux) return "Linux";
	return "Unknown OS";
}

/**
 * The OS version from a user agent, for where Electron's `process.getSystemVersion()` is
 * unavailable (mobile). Desktop user agents freeze the macOS/Windows version, so this is
 * only a fallback.
 */
export function osVersionFromUserAgent(userAgent: string): string | null {
	const ios = /\bOS (\d+(?:_\d+)*) like Mac OS X/.exec(userAgent);
	if (ios) return ios[1].replace(/_/g, ".");
	const android = /\bAndroid (\d+(?:\.\d+)*)/.exec(userAgent);
	if (android) return android[1];
	return null;
}

/** The desktop installer version Obsidian puts in its user agent (`obsidian/1.8.10`). */
export function installerVersionFromUserAgent(userAgent: string): string | null {
	return /\bobsidian\/(\d+(?:\.\d+)+\S*)/i.exec(userAgent)?.[1] ?? null;
}

/** `Ollama ×1, OpenRouter ×2`, sorted by name. */
export function countProviders(providers: readonly string[]): string {
	const counts = new Map<string, number>();
	for (const provider of providers) counts.set(provider, (counts.get(provider) ?? 0) + 1);
	return [...counts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([provider, count]) => `${provider} ×${count}`)
		.join(", ");
}

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'`<>)\]]+/gi;
const KEY_PATTERNS = [
	/\bBearer\s+[A-Za-z0-9._~+/=-]+/g,
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g,
	/\b(?:api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi,
];
/** Redactions shorter than this are skipped: replacing "a" everywhere would wreck the text. */
const MIN_REDACTION_LENGTH = 4;

/** Scrub secrets, endpoints, URLs and the vault's name/path from free text. */
export function redactDiagnosticsText(text: string, redact: readonly string[]): string {
	let result = text;
	// Longest first, so a base path is replaced before the vault name inside it.
	const literals = [...new Set(redact.map((value) => value.trim()))]
		.filter((value) => value.length >= MIN_REDACTION_LENGTH)
		.sort((a, b) => b.length - a.length);
	for (const literal of literals) result = result.split(literal).join("<redacted>");
	result = result.replace(URL_PATTERN, "<url>");
	for (const pattern of KEY_PATTERNS) {
		result = result.replace(pattern, (match, separator?: string) =>
			typeof separator === "string"
				? `${match.slice(0, match.indexOf(separator))}${separator}<redacted>`
				: "<redacted>",
		);
	}
	return result;
}

function formatTimestamp(ms: number | null): string {
	if (ms === null || !Number.isFinite(ms)) return UNKNOWN;
	return new Date(ms).toISOString();
}

/** A code fence longer than any backtick run in `text`, so logged text can't close it early. */
function fenceFor(text: string): string {
	let longest = 0;
	for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	return "`".repeat(Math.max(3, longest + 1));
}

function listOrNone(items: readonly string[]): string {
	return items.length > 0 ? items.join(", ") : "none";
}

function buildSection(snapshot: DiagnosticsSnapshot): string[] {
	const { build } = snapshot;
	const formFactor = build.platform.isMobileApp ? "mobile" : "desktop";
	const os = [diagnosticsOsName(build.platform), build.osVersion].filter(Boolean).join(" ");
	const obsidian = build.installerVersion
		? `${build.appVersion} (installer ${build.installerVersion})`
		: build.appVersion;
	return [
		"**Build**",
		`- Smart Second Brain: ${build.pluginVersion}`,
		`- Obsidian: ${obsidian}`,
		`- OS: ${os} (${formFactor})`,
		`- Language: ${build.language || UNKNOWN}`,
		`- Verbose logging: ${build.verboseLogging ? "on" : "off"}`,
	];
}

function pluginsSection(snapshot: DiagnosticsSnapshot): string[] {
	const theme = snapshot.theme === null ? UNKNOWN : snapshot.theme || "Default";
	const lines = ["**Other plugins**", `- Theme: ${theme}`];
	if (snapshot.plugins === null) {
		lines.push(`- Community plugins: ${UNKNOWN}`);
	} else if (snapshot.plugins.length === 0) {
		lines.push("- Community plugins: none");
	} else {
		lines.push(`- Community plugins (${snapshot.plugins.length}):`);
		const sorted = [...snapshot.plugins].sort((a, b) => a.name.localeCompare(b.name));
		for (const plugin of sorted) lines.push(`  - ${plugin.name} ${plugin.version || UNKNOWN}`);
	}
	return lines;
}

function privacyLine(privacy: DiagnosticsSnapshot["setup"]["privacy"]): string {
	if (privacy.mode === "private-by-default") {
		return privacy.hasListedNotes
			? "on (private by default; some notes listed as public)"
			: "on (private by default; no notes listed as public)";
	}
	return privacy.hasListedNotes
		? "on (public by default; some notes listed as private)"
		: "off (public by default; no notes listed as private)";
}

function indexLine(index: DiagnosticsIndex): string {
	const uses = [index.usedForSearch ? "search" : null, index.usedForGraph ? "graph" : null].filter(Boolean);
	const built = index.lastBuiltAt === null ? "never fully built" : `last built ${formatTimestamp(index.lastBuiltAt)}`;
	const usedFor = uses.length > 0 ? `, used for ${uses.join(" and ")}` : "";
	return `  - ${index.provider} · ${index.model}: ${index.documentCount} notes indexed, ${built}${usedFor}`;
}

function setupSection(snapshot: DiagnosticsSnapshot): string[] {
	const { setup } = snapshot;
	const lines = [
		"**S2B setup**",
		`- Providers: ${setup.providers.length > 0 ? countProviders(setup.providers) : "none"}`,
		`- Chat model: ${setup.chatModel ?? "none"}`,
	];
	if (setup.indexes.length === 0) {
		lines.push("- Embedding indexes: none");
	} else {
		lines.push("- Embedding indexes:");
		for (const index of setup.indexes) lines.push(indexLine(index));
	}
	lines.push(`- Privacy filter: ${privacyLine(setup.privacy)}`);
	lines.push(
		`- Active agent skills on: ${setup.skillsOn === null ? "unknown (not loaded yet)" : listOrNone(setup.skillsOn)}`,
	);
	lines.push(`- Active agent tools turned off: ${listOrNone(setup.toolsOff)}`);
	return lines;
}

function problemsSection(snapshot: DiagnosticsSnapshot): string[] {
	const { entries, dropped } = snapshot.problems;
	const droppedNote = dropped > 0 ? `; ${dropped} older dropped` : "";
	const lines = [`**Recent problems** (${entries.length}${droppedNote})`];
	if (entries.length === 0) {
		lines.push("- none");
		return lines;
	}
	const body = entries
		.map(
			(entry) =>
				`${formatTimestamp(entry.time)} ${entry.level.toUpperCase()} ${redactDiagnosticsText(entry.message, snapshot.redact)}`,
		)
		.join("\n");
	const fence = fenceFor(body);
	lines.push(`${fence}text`, body, fence);
	return lines;
}

/** The full Markdown report. */
export function buildDiagnosticsReport(snapshot: DiagnosticsSnapshot): string {
	const sections = [
		["### Smart Second Brain diagnostics"],
		buildSection(snapshot),
		pluginsSection(snapshot),
		setupSection(snapshot),
		problemsSection(snapshot),
	];
	return sections.map((lines) => lines.join("\n")).join("\n\n");
}
