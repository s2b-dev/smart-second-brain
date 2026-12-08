export enum LogLvl {
	DEBUG = 1,
	INFO = 2,
	WARN = 3,
	ERROR = 4,
	DISABLED = 5,
}

let logLevel = LogLvl.DEBUG;

/** Current log level. Exposed so other modules (e.g. the startup profiler) can gate work. */
export function getLogLevel(): LogLvl {
	return logLevel;
}

/**
 * Apply the "Developer Console logging" (verbose) preference to the Logger.
 * Verbose on → DEBUG (everything). Verbose off → WARN (warnings + errors only),
 * so the console isn't flooded during normal use.
 */
export function applyVerboseLogging(verbose: boolean): void {
	logLevel = verbose ? LogLvl.DEBUG : LogLvl.WARN;
}

/** A `[S2B]` warning or error, kept for the diagnostics report. */
export interface LoggedProblem {
	/** When it was logged (ms since epoch). */
	time: number;
	level: "warn" | "error";
	/** The logged arguments joined into one string; an Error contributes its first stack frames too. */
	message: string;
}

/** How many problems the ring buffer keeps; older ones are dropped and counted. */
export const PROBLEM_BUFFER_LIMIT = 50;
/** Stack frames kept per Error argument. */
const STACK_FRAMES_KEPT = 5;

const problems: LoggedProblem[] = [];
let droppedProblems = 0;

/**
 * The most recent warnings and errors, oldest first, plus how many older ones fell out of
 * the buffer. Recorded whatever the log level is, so a user who never turned on verbose
 * logging can still paste them into a bug report (Settings → Troubleshooting).
 */
export function getRecentProblems(): { entries: readonly LoggedProblem[]; dropped: number } {
	return { entries: [...problems], dropped: droppedProblems };
}

/** Empty the problem buffer. For tests. */
export function clearRecentProblems(): void {
	problems.length = 0;
	droppedProblems = 0;
}

/**
 * One log argument as text. An Error is `Name: message` followed by its first stack frames
 * (whole lines, never cut mid-way); objects go through JSON, falling back to `String()`.
 */
export function formatLogArg(arg: unknown): string {
	if (typeof arg === "string") return arg;
	if (arg instanceof Error) {
		const header = `${arg.name}: ${arg.message}`;
		const messageLines = new Set(header.split("\n").map((line) => line.trim()));
		const frames = (arg.stack ?? "")
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.length > 0 && !messageLines.has(line))
			.slice(0, STACK_FRAMES_KEPT);
		return [header, ...frames.map((frame) => `    ${frame}`)].join("\n");
	}
	if (arg === undefined) return "undefined";
	try {
		return JSON.stringify(arg) ?? String(arg);
	} catch {
		return String(arg);
	}
}

function recordProblem(level: LoggedProblem["level"], args: unknown[]): void {
	try {
		problems.push({ time: Date.now(), level, message: args.map(formatLogArg).join(" ") });
		if (problems.length > PROBLEM_BUFFER_LIMIT) {
			problems.shift();
			droppedProblems++;
		}
	} catch {
		// Recording is best-effort: a logging call must never throw.
	}
}

export const Logger = {
	setLogLevel(level: LogLvl) {
		logLevel = level;
	},

	debug(...args: unknown[]) {
		if (logLevel <= LogLvl.DEBUG) console.debug("[S2B]", ...args);
	},

	// INFO-level output also goes through `console.debug`: Obsidian's plugin
	// guidelines reserve the console's default (non-verbose) level for warnings
	// and errors, so routine progress lines must not surface there.
	log(...args: unknown[]) {
		if (logLevel <= LogLvl.INFO) console.debug("[S2B]", ...args);
	},

	info(...args: unknown[]) {
		if (logLevel <= LogLvl.INFO) console.debug("[S2B]", ...args);
	},

	warn(...args: unknown[]) {
		recordProblem("warn", args);
		if (logLevel <= LogLvl.WARN) console.warn("[S2B]", ...args);
	},

	error(...args: unknown[]) {
		recordProblem("error", args);
		if (logLevel <= LogLvl.ERROR) console.error("[S2B]", ...args);
	},
};
