import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LogLvl,
	Logger,
	PROBLEM_BUFFER_LIMIT,
	clearRecentProblems,
	formatLogArg,
	getRecentProblems,
} from "../../src/utils/logging";

describe("Logger problem ring buffer", () => {
	beforeEach(() => {
		clearRecentProblems();
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "debug").mockImplementation(() => {});
	});

	afterEach(() => {
		Logger.setLogLevel(LogLvl.DEBUG);
		vi.restoreAllMocks();
	});

	it("records warnings and errors regardless of the log level, but not debug or info", () => {
		Logger.setLogLevel(LogLvl.DISABLED);
		Logger.debug("debug");
		Logger.info("info");
		Logger.warn("careful", 3);
		Logger.error("broke");
		const { entries, dropped } = getRecentProblems();
		expect(entries.map((e) => [e.level, e.message])).toEqual([
			["warn", "careful 3"],
			["error", "broke"],
		]);
		expect(entries.every((e) => typeof e.time === "number")).toBe(true);
		expect(dropped).toBe(0);
		expect(console.warn).not.toHaveBeenCalled();
	});

	it(`keeps the last ${PROBLEM_BUFFER_LIMIT} and counts the dropped ones`, () => {
		for (let i = 0; i < PROBLEM_BUFFER_LIMIT + 7; i++) Logger.error(`problem ${i}`);
		const { entries, dropped } = getRecentProblems();
		expect(entries).toHaveLength(PROBLEM_BUFFER_LIMIT);
		expect(dropped).toBe(7);
		expect(entries[0].message).toBe("problem 7");
		expect(entries.at(-1)?.message).toBe(`problem ${PROBLEM_BUFFER_LIMIT + 6}`);
	});

	it("keeps an Error's message whole plus its first stack frames", () => {
		const error = new Error("first line\nsecond line");
		error.stack = [
			"Error: first line",
			"second line",
			...Array.from({ length: 8 }, (_, i) => `    at frame${i} (plugin:smart-second-brain:${i}:1)`),
		].join("\n");
		const text = formatLogArg(error);
		expect(text.startsWith("Error: first line\nsecond line\n    at frame0")).toBe(true);
		expect(text).toContain("at frame4");
		expect(text).not.toContain("at frame5");
	});

	it("formats objects as JSON and survives unserializable ones", () => {
		expect(formatLogArg({ a: 1 })).toBe('{"a":1}');
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(formatLogArg(cyclic)).toBe("[object Object]");
		expect(formatLogArg(undefined)).toBe("undefined");
	});
});
