import { describe, expect, it } from "vitest";
import {
	type DiagnosticsPlatform,
	type DiagnosticsSnapshot,
	buildDiagnosticsReport,
	countProviders,
	diagnosticsOsName,
	installerVersionFromUserAgent,
	osVersionFromUserAgent,
	redactDiagnosticsText,
} from "../../src/utils/diagnostics";

const none: DiagnosticsPlatform = {
	isMobileApp: false,
	isIosApp: false,
	isAndroidApp: false,
	isMacOS: false,
	isWin: false,
	isLinux: false,
};

const API_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const SECRET_ID = "openrouter-api-key";
const ENDPOINT = "http://192.168.1.20:11434";
const VAULT_PATH = "/Users/alex/Documents/My Private Vault";

function snapshot(overrides: Partial<DiagnosticsSnapshot> = {}): DiagnosticsSnapshot {
	return {
		build: {
			pluginVersion: "2.7.3",
			appVersion: "1.11.4",
			installerVersion: "1.8.10",
			platform: { ...none, isMacOS: true },
			osVersion: "14.4.1",
			language: "de",
			verboseLogging: false,
		},
		plugins: [
			{ name: "Excalidraw", version: "2.1.0" },
			{ name: "Dataview", version: "0.5.66" },
		],
		theme: "Minimal",
		setup: {
			providers: ["OpenRouter", "Ollama", "OpenRouter"],
			chatModel: "OpenRouter · anthropic/claude-sonnet-5.5",
			indexes: [
				{
					provider: "Ollama",
					model: "nomic-embed-text",
					documentCount: 1234,
					lastBuiltAt: Date.UTC(2026, 11, 1, 12, 0, 0),
					usedForSearch: true,
					usedForGraph: true,
				},
				{
					provider: "OpenAI",
					model: "text-embedding-3-small",
					documentCount: 0,
					lastBuiltAt: null,
					usedForSearch: false,
					usedForGraph: false,
				},
			],
			privacy: { mode: "private-by-default", hasListedNotes: true },
			skillsOn: ["notes", "vault"],
			toolsOff: ["web_search"],
		},
		problems: {
			entries: [
				{
					time: Date.UTC(2026, 11, 7, 9, 30, 0),
					level: "error",
					message: `Request to ${ENDPOINT}/api/embed failed with key ${API_KEY} (secret ${SECRET_ID})`,
				},
				{
					time: Date.UTC(2026, 11, 7, 9, 31, 0),
					level: "warn",
					message: `Could not read ${VAULT_PATH}/Journal/today.md\n    at readNote (plugin:smart-second-brain:1:2)`,
				},
			],
			dropped: 0,
		},
		redact: [API_KEY, SECRET_ID, ENDPOINT, "My Private Vault", VAULT_PATH],
		...overrides,
	};
}

describe("buildDiagnosticsReport", () => {
	const report = buildDiagnosticsReport(snapshot());

	it("has every section", () => {
		expect(report).toContain("### Smart Second Brain diagnostics");
		for (const heading of ["**Build**", "**Other plugins**", "**S2B setup**", "**Recent problems** (2)"]) {
			expect(report).toContain(heading);
		}
	});

	it("reports the build", () => {
		expect(report).toContain("- Smart Second Brain: 2.7.3");
		expect(report).toContain("- Obsidian: 1.11.4 (installer 1.8.10)");
		expect(report).toContain("- OS: macOS 14.4.1 (desktop)");
		expect(report).toContain("- Language: de");
		expect(report).toContain("- Verbose logging: off");
	});

	it("lists plugins sorted by name, and the theme", () => {
		expect(report).toContain("- Theme: Minimal");
		expect(report).toContain("- Community plugins (2):\n  - Dataview 0.5.66\n  - Excalidraw 2.1.0");
	});

	it("reports the S2B setup", () => {
		expect(report).toContain("- Providers: Ollama ×1, OpenRouter ×2");
		expect(report).toContain("- Chat model: OpenRouter · anthropic/claude-sonnet-5.5");
		expect(report).toContain(
			"  - Ollama · nomic-embed-text: 1234 notes indexed, last built 2026-12-01T12:00:00.000Z, used for search and graph",
		);
		expect(report).toContain("  - OpenAI · text-embedding-3-small: 0 notes indexed, never fully built");
		expect(report).toContain("- Privacy filter: on (private by default; some notes listed as public)");
		expect(report).toContain("- Active agent skills on: notes, vault");
		expect(report).toContain("- Active agent tools turned off: web_search");
	});

	it("keeps each problem whole, with timestamp and level, inside a code block", () => {
		expect(report).toContain(
			"```text\n2026-12-07T09:30:00.000Z ERROR Request to <redacted>/api/embed failed with key <redacted> (secret <redacted>)",
		);
		expect(report).toContain("2026-12-07T09:31:00.000Z WARN Could not read <redacted>/Journal/today.md");
		expect(report).toContain("    at readNote (plugin:smart-second-brain:1:2)\n```");
	});

	it("never contains secrets, secret IDs, endpoints or the vault location", () => {
		for (const leaked of [API_KEY, SECRET_ID, "192.168.1.20", "11434", VAULT_PATH, "My Private Vault"]) {
			expect(report).not.toContain(leaked);
		}
	});

	it("says how many older problems were dropped", () => {
		const text = buildDiagnosticsReport(
			snapshot({ problems: { entries: snapshot().problems.entries, dropped: 7 } }),
		);
		expect(text).toContain("**Recent problems** (2; 7 older dropped)");
	});

	it("degrades missing host data to unknown and empty setup to none", () => {
		const text = buildDiagnosticsReport(
			snapshot({
				plugins: null,
				theme: null,
				setup: {
					providers: [],
					chatModel: null,
					indexes: [],
					privacy: { mode: "public-by-default", hasListedNotes: false },
					skillsOn: null,
					toolsOff: [],
				},
				problems: { entries: [], dropped: 0 },
			}),
		);
		expect(text).toContain("- Theme: unknown");
		expect(text).toContain("- Community plugins: unknown");
		expect(text).toContain("- Providers: none");
		expect(text).toContain("- Chat model: none");
		expect(text).toContain("- Embedding indexes: none");
		expect(text).toContain("- Privacy filter: off (public by default; no notes listed as private)");
		expect(text).toContain("- Active agent skills on: unknown (not loaded yet)");
		expect(text).toContain("- Active agent tools turned off: none");
		expect(text).toContain("**Recent problems** (0)\n- none");
	});

	it("uses a longer fence when a problem contains backticks", () => {
		const text = buildDiagnosticsReport(
			snapshot({
				problems: { entries: [{ time: 0, level: "error", message: "bad ```json``` block" }], dropped: 0 },
			}),
		);
		expect(text).toContain("````text\n");
		expect(text.trimEnd().endsWith("````")).toBe(true);
	});
});

describe("redactDiagnosticsText", () => {
	it("scrubs URLs, bearer tokens and key-shaped values", () => {
		expect(redactDiagnosticsText("GET https://api.example.com/v1?x=1 failed", [])).toBe("GET <url> failed");
		expect(redactDiagnosticsText("Authorization: Bearer abc.def-123", [])).toBe("Authorization: <redacted>");
		expect(redactDiagnosticsText("key sk-proj-abcdefghijklmnop leaked", [])).toBe("key <redacted> leaked");
		expect(redactDiagnosticsText('{"apiKey":"hunter2hunter2"}', [])).toBe('{"apiKey":"<redacted>"}');
	});

	it("ignores redactions too short to be meaningful", () => {
		expect(redactDiagnosticsText("a b c", ["a"])).toBe("a b c");
	});
});

describe("platform helpers", () => {
	it("names the OS, preferring the mobile app flag over a Mac user agent on iPad", () => {
		expect(diagnosticsOsName({ ...none, isMobileApp: true, isIosApp: true, isMacOS: true })).toBe("iOS");
		expect(diagnosticsOsName({ ...none, isMobileApp: true, isAndroidApp: true, isLinux: true })).toBe("Android");
		expect(diagnosticsOsName({ ...none, isWin: true })).toBe("Windows");
		expect(diagnosticsOsName(none)).toBe("Unknown OS");
	});

	it("reads mobile OS versions and the installer version from user agents", () => {
		expect(
			osVersionFromUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15"),
		).toBe("17.4.1");
		expect(osVersionFromUserAgent("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36")).toBe("14");
		expect(osVersionFromUserAgent("Mozilla/5.0 (X11; Linux x86_64)")).toBeNull();
		expect(
			installerVersionFromUserAgent(
				"Mozilla/5.0 (Macintosh) AppleWebKit/537.36 obsidian/1.8.10 Chrome/132.0 Electron/34.3.0 Safari/537.36",
			),
		).toBe("1.8.10");
		expect(installerVersionFromUserAgent("Mozilla/5.0 (Macintosh) Chrome/132.0")).toBeNull();
	});

	it("counts providers by type", () => {
		expect(countProviders(["OpenRouter", "Ollama", "OpenRouter"])).toBe("Ollama ×1, OpenRouter ×2");
	});
});
