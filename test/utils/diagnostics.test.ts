import { describe, expect, it } from "vitest";
import { type DiagnosticsPlatform, buildDiagnosticsLine } from "../../src/utils/diagnostics";

const none: DiagnosticsPlatform = {
	isMobileApp: false,
	isIosApp: false,
	isAndroidApp: false,
	isMacOS: false,
	isWin: false,
	isLinux: false,
};

function line(platform: Partial<DiagnosticsPlatform>): string {
	return buildDiagnosticsLine({ pluginVersion: "2.7.2", appVersion: "1.11.4", platform: { ...none, ...platform } });
}

describe("buildDiagnosticsLine", () => {
	it("formats plugin version, Obsidian version, OS and form factor", () => {
		expect(line({ isMacOS: true })).toBe("Smart Second Brain 2.7.2 · Obsidian 1.11.4 · macOS (desktop)");
	});

	it("names each desktop OS", () => {
		expect(line({ isWin: true })).toBe("Smart Second Brain 2.7.2 · Obsidian 1.11.4 · Windows (desktop)");
		expect(line({ isLinux: true })).toBe("Smart Second Brain 2.7.2 · Obsidian 1.11.4 · Linux (desktop)");
	});

	it("reports mobile apps, preferring the app flag over a Mac user agent on iPad", () => {
		expect(line({ isMobileApp: true, isIosApp: true, isMacOS: true })).toBe(
			"Smart Second Brain 2.7.2 · Obsidian 1.11.4 · iOS (mobile)",
		);
		expect(line({ isMobileApp: true, isAndroidApp: true, isLinux: true })).toBe(
			"Smart Second Brain 2.7.2 · Obsidian 1.11.4 · Android (mobile)",
		);
	});

	it("falls back when no OS flag is set", () => {
		expect(line({})).toBe("Smart Second Brain 2.7.2 · Obsidian 1.11.4 · Unknown OS (desktop)");
	});

	it("passes pre-release versions through verbatim", () => {
		expect(
			buildDiagnosticsLine({
				pluginVersion: "2.8.0-beta.3",
				appVersion: "1.12.0",
				platform: { ...none, isWin: true },
			}),
		).toBe("Smart Second Brain 2.8.0-beta.3 · Obsidian 1.12.0 · Windows (desktop)");
	});
});
