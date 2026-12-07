/**
 * The one-line build/platform summary behind Settings → Troubleshooting → "Copy diagnostics",
 * meant to be pasted into a bug report. Deliberately English (like the issue templates it is
 * pasted into) and free of anything personal: plugin version, Obsidian version, OS, form factor.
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

export interface DiagnosticsInput {
	pluginVersion: string;
	/** Obsidian's `apiVersion`, which tracks the running app version. */
	appVersion: string;
	platform: DiagnosticsPlatform;
}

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

/** e.g. `Smart Second Brain 2.7.2 · Obsidian 1.11.4 · macOS (desktop)`. */
export function buildDiagnosticsLine({ pluginVersion, appVersion, platform }: DiagnosticsInput): string {
	const formFactor = platform.isMobileApp ? "mobile" : "desktop";
	return `Smart Second Brain ${pluginVersion} · Obsidian ${appVersion} · ${diagnosticsOsName(platform)} (${formFactor})`;
}
