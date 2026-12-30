/**
 * Structure-aware, paragraph-level text chunker for the embedding index.
 *
 * Large notes cannot be embedded as a single vector once they exceed the
 * embedding model's input cap, so we split them into multiple chunks. To
 * preserve semantic context, every chunk is prefixed with the note title and
 * the markdown-header breadcrumb of the section it lives under, and splits
 * happen on paragraph boundaries rather than mid-sentence.
 *
 * Pure module: no Obsidian / DOM dependencies so it is trivially unit-testable.
 */

/** A single chunk ready to be embedded. */
export interface TextChunk {
	/** The full embedded text: `# <title>` + header breadcrumb + body. */
	content: string;
	/** Ordinal position of this chunk within the note (0-based). */
	chunkIndex: number;
}

/** Matches an ATX markdown heading line, capturing its level and text. */
const HEADING_RE = /^(#{1,6})\s+(.*)$/;

interface HeadingFrame {
	level: number;
	text: string;
}

/**
 * Matches a fenced code block delimiter, capturing the run and any trailing text.
 *
 * At most three leading spaces: four or more make the line an *indented* code
 * block, not a fence. Accepting arbitrary indentation let a ``` inside indented
 * example code open a fence that never closed, swallowing every heading after it
 * — a note with three sections collapsed into one chunk.
 */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** The delimiter that opened the current fenced block. */
interface OpenFence {
	/** "`" or "~". */
	char: string;
	/** How many delimiter characters opened the block. */
	length: number;
}

/**
 * Track fenced-code state across lines, remembering *how* the block was opened.
 *
 * Both parts of the delimiter matter, and getting either wrong lets a `#` line
 * inside code be read as a real heading — which then becomes a breadcrumb
 * ancestor of every later section:
 *
 *   - **Character.** CommonMark closes a fence only with the same character, so
 *     a `~~~` line inside a ```` ```markdown ```` block is content.
 *   - **Length.** A closing fence must be *at least as long* as the opener, so a
 *     three-backtick line inside a four-backtick block is content too. That is
 *     the ordinary way to show fenced code inside fenced code, so it turns up in
 *     real notes rather than only in edge cases.
 *   - **Trailing text.** An info string (```` ```text ````) is legal only on the
 *     *opening* delimiter; a closer permits nothing but whitespace after the run.
 *     So a ```` ```text ```` line inside an open block is content, and treating
 *     it as a closer would additionally let the *real* closer re-open a fence and
 *     swallow every following section.
 *
 * @param line The line to inspect.
 * @param open The fence currently open, or null when outside one.
 * @returns The fence still open after this line (null when the line closed it).
 */
function nextFenceState(line: string, open: OpenFence | null): OpenFence | null {
	const match = line.match(FENCE_RE);
	if (!match) return open;

	const run = match[1];
	const trailing = match[2];
	if (open === null) {
		// Opening delimiter: an info string is allowed. A backtick fence's info
		// string may not itself contain a backtick (it would be inline code).
		if (run[0] === "`" && trailing.includes("`")) return null;
		return { char: run[0], length: run.length };
	}

	// Closing delimiter: same character, at least as long, nothing but whitespace
	// after it. Anything else is code content inside the open block.
	const closes = run[0] === open.char && run.length >= open.length && trailing.trim() === "";
	return closes ? null : open;
}

/**
 * Count the markdown sections in a note body.
 *
 * Used to decide whether a note that fits the embedding budget should still be
 * split: more than one section means more than one topic averaged into a single
 * vector. Heading lines inside fenced code blocks don't open a section — a shell
 * comment or a Python `#` line would otherwise fragment a note spuriously.
 *
 * Returns the number of top-level-ish sections: any leading prose before the
 * first heading counts as one.
 */
function countSections(content: string): number {
	let sections = 0;
	let openFence: OpenFence | null = null;
	let sawLeadingProse = false;
	let seenHeading = false;

	for (const line of content.split("\n")) {
		const nextFence = nextFenceState(line, openFence);
		const insideFence = openFence !== null || nextFence !== openFence;
		if (insideFence) {
			// Fenced code before the first heading is still leading content: a note
			// that opens with a code block and then has one heading holds two
			// topics, and must not take the single-chunk fast path.
			if (!seenHeading && line.trim()) sawLeadingProse = true;
			openFence = nextFence;
			continue;
		}

		if (HEADING_RE.test(line)) {
			seenHeading = true;
			sections++;
		} else if (!seenHeading && line.trim()) {
			sawLeadingProse = true;
		}
	}

	return sections + (sawLeadingProse ? 1 : 0);
}

/**
 * Render the note title for a chunk prefix.
 *
 * Deliberately NOT `# <title>`. A level-one heading is ordinary note content, so
 * a note containing `# Appendix` would yield a chunk with two sibling H1s and
 * nothing marking which one is the document's identity — the title becomes
 * indistinguishable from a section. A `Note:` label keeps the title unambiguous
 * and reads naturally to an embedding model.
 */
function formatTitleLine(title: string): string {
	return `Note: ${title}`;
}

/**
 * Build the prefix string (title + active heading breadcrumb) for a chunk.
 * Guards against a pathologically deep/long breadcrumb by dropping the
 * shallowest headings first (keeping the title and the nearest headings) so the
 * prefix can never consume the entire budget.
 */
function buildPrefix(title: string, headings: HeadingFrame[], maxPrefixChars: number): string {
	const titleLine = formatTitleLine(title);
	if (headings.length === 0) return titleLine;

	let frames = headings;
	let prefix = "";
	// Drop from the front (shallowest) until the breadcrumb fits the budget.
	while (frames.length > 0) {
		const crumb = frames.map((h) => `${"#".repeat(Math.min(h.level, 6))} ${h.text}`).join("\n");
		prefix = `${titleLine}\n${crumb}`;
		if (textSize(prefix) <= maxPrefixChars) return prefix;
		frames = frames.slice(1);
	}
	// Even the title alone may be long; the caller's budget guard handles that.
	return titleLine;
}

/**
 * Split raw note content into paragraphs on blank lines, preserving order.
 *
 * Only *trailing* whitespace is trimmed. Leading indentation is structural
 * markdown — four spaces mark an indented code block, and list continuations rely
 * on it — so stripping it changes what the text means. A `    ```` ``` ```` ` line
 * correctly rejected as a fence (indented code, not a delimiter) would otherwise
 * be re-emitted as a bare ```` ``` ````, turning the chunk body into an
 * unterminated fence that swallows the following heading.
 */
function splitParagraphs(content: string): string[] {
	return content
		.split(/\n[ \t]*\n/)
		.map((p) => p.replace(/\s+$/, ""))
		.filter((p) => p.trim().length > 0);
}

/**
 * Characters that tokenize at about one token each: Chinese, Japanese and Korean
 * script, plus CJK punctuation and full-width forms. Matched by Unicode script,
 * so no language has to be detected and mixed-language text sizes correctly.
 */
const DENSE_CHAR_RE =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu;

/** What one dense character counts for, where any other character counts 1. */
const DENSE_CHAR_SIZE = 3;

/**
 * Size of a text against a chunk budget, in characters of ordinary text.
 *
 * Budgets are a token limit times 3 chars per token. That holds for Latin text,
 * but CJK script runs at 1-2 chars per token, so a "2048-token" Korean chunk came
 * out at 3100 (#543). Counting each dense character as 3 makes it one token.
 * Text without such characters sizes to exactly its `length`.
 */
export function textSize(text: string): number {
	let size = text.length;
	for (const match of text.matchAll(DENSE_CHAR_RE)) size += DENSE_CHAR_SIZE - match[0].length;
	return size;
}

/** Cut `text` after each match of `boundary`. The pieces concatenate back to `text`. */
function splitAfter(text: string, boundary: RegExp): string[] {
	const parts: string[] = [];
	let start = 0;
	for (const match of text.matchAll(boundary)) {
		const cut = match.index + match[0].length;
		parts.push(text.slice(start, cut));
		start = cut;
	}
	if (start < text.length) parts.push(text.slice(start));
	return parts;
}

/**
 * Where an oversized paragraph may be cut, best first: lines, sentences, words.
 *
 * Chinese and Japanese put no space after a sentence terminator, so theirs ends a
 * sentence on its own, together with any closing quote or bracket. Written without
 * regex lookbehind, which throws at parse time on iOS < 16.4.
 */
const SPLIT_BOUNDARIES = [/\n/g, /[.!?]\s+|[。！？｡]+[」』）】》〉”’]*\s*/g, /\s+/g];

/** Cut text into pieces within `maxSize` at character boundaries, keeping surrogate pairs whole. */
function hardSplit(text: string, maxSize: number): string[] {
	const pieces: string[] = [];
	let current = "";
	let size = 0;
	for (const char of text) {
		const charSize = textSize(char);
		if (current && size + charSize > maxSize) {
			pieces.push(current);
			current = "";
			size = 0;
		}
		current += char;
		size += charSize;
	}
	if (current) pieces.push(current);
	return pieces;
}

/**
 * Break a single oversized unit (a paragraph too large for the body budget)
 * into pieces no larger than `maxBodySize`, preferring line, then sentence,
 * then word, then hard character boundaries.
 */
function splitOversizedUnit(unit: string, maxBodySize: number): string[] {
	if (textSize(unit) <= maxBodySize) return [unit];

	for (const boundary of SPLIT_BOUNDARIES) {
		const parts = splitAfter(unit, boundary);
		if (parts.length < 2) continue;

		const packed: string[] = [];
		let current = "";
		let currentSize = 0;
		const flush = () => {
			const piece = current.trimEnd();
			if (piece) packed.push(piece);
			current = "";
			currentSize = 0;
		};
		for (const part of parts) {
			// Trailing whitespace is trimmed if the piece ends here, so it need not fit.
			const trimmedSize = textSize(part.trimEnd());
			if (currentSize + trimmedSize > maxBodySize) flush();
			if (trimmedSize > maxBodySize) {
				// A single part may still be too large; recurse to the next boundary.
				packed.push(...splitOversizedUnit(part.trimEnd(), maxBodySize));
				continue;
			}
			current += part;
			currentSize += textSize(part);
		}
		flush();
		if (packed.length > 0) return packed;
	}

	return hardSplit(unit, maxBodySize);
}

/**
 * Split note content into embedding-ready chunks.
 *
 * Each returned chunk's `content` already includes the title + header
 * breadcrumb prefix and is guaranteed to be `<= maxChars` in {@link textSize}.
 *
 * @param content Raw note body (without the title).
 * @param title Note title (basename), prepended to every chunk.
 * @param maxChars Hard upper bound on the full chunk's `textSize` (prefix + body): characters, with CJK ones counting 3.
 */
export function chunkText(content: string, title: string, maxChars: number): TextChunk[] {
	const titleLine = formatTitleLine(title);

	// Normalize line endings once, up front. Every downstream rule is expressed in
	// terms of `\n`, and a stray `\r` defeats them silently: `HEADING_RE` does not
	// match `"## A\r"` (its `$` anchors after the carriage return), so a CRLF note
	// got *no* section splitting at all — every heading was invisible and the whole
	// note collapsed into one vector. Handling `\r` in each regex separately is how
	// that class of bug returns; converting here means the rest of the file can
	// assume `\n`.
	const normalized = content.replace(/\r\n?/g, "\n");

	// Strip blank leading/trailing *lines*, but never a line's own indentation:
	// `"    ```".trim()` yields a real fence delimiter, which would make
	// `countSections` read indented example code as an unterminated fence and
	// swallow every heading after it.
	const trimmed = normalized.replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");

	// Fast path: a note that fits the budget AND covers a single topic becomes one
	// vector, as before.
	//
	// Size alone is the wrong test. An embedding averages everything it is given, so
	// a note holding several unrelated sections yields a vector near the centroid of
	// all of them and close to none. Measured on "Cooking Mediterranean Recipes"
	// (1234 chars — comfortably inside a ~32k budget, so previously one chunk): the
	// query "griechenland" scores 0.492 against its Greek-salad section in isolation
	// but only 0.200 against the whole note, because shakshuka, hummus and grilled
	// fish are averaged in. The note ranked 286/337 and never surfaced.
	//
	// So split on section headings whenever the note has more than one, regardless
	// of length. Every level counts (H1-H6, see HEADING_RE): a note organised with
	// top-level `#` sections splits exactly like one using `##`, and deeper levels
	// nest rather than being flattened — a chunk under `### Install` carries the
	// `## Setup` breadcrumb above it. The packing loop below already emits one
	// chunk per heading breadcrumb; it was simply unreachable for notes under the
	// budget.
	const single = trimmed ? `${titleLine}\n\n${trimmed}` : titleLine;
	if (textSize(single) <= maxChars && countSections(trimmed) <= 1) {
		return [{ content: single, chunkIndex: 0 }];
	}

	// Reserve at most ~40% of the budget for the prefix so the body always has room.
	const maxPrefixChars = Math.max(textSize(titleLine), Math.floor(maxChars * 0.4));

	// `normalized`, not `content`: the raw text may use CRLF, which would leave a
	// stray `\r` on every line and defeat the heading and fence matchers below.
	const lines = normalized.split("\n");
	const headings: HeadingFrame[] = [];
	// Rebuild paragraphs while tracking the heading stack at each paragraph.
	interface Unit {
		body: string;
		headings: HeadingFrame[];
	}
	const units: Unit[] = [];
	let buffer: string[] = [];

	const flushBuffer = () => {
		// Trim blank edges only — see `splitParagraphs` on why leading indentation
		// must survive.
		const text = buffer
			.join("\n")
			.replace(/^[ \t]*\n/, "")
			.replace(/\s+$/, "");
		buffer = [];
		if (!text.trim()) return;
		for (const para of splitParagraphs(text)) {
			units.push({ body: para, headings: [...headings] });
		}
	};

	// Fence state must be tracked here as well as in `countSections`. A `#` line
	// inside a fenced block is code, not a heading: treating it as one would push a
	// shell comment onto the breadcrumb stack, where it becomes a permanent
	// ancestor of every following real section, and would split the fence markers
	// across separate chunks.
	let openFence: OpenFence | null = null;

	for (const line of lines) {
		const nextFence = nextFenceState(line, openFence);
		if (nextFence !== openFence) {
			openFence = nextFence;
			buffer.push(line);
			continue;
		}

		const m = openFence !== null ? null : line.match(HEADING_RE);
		if (m) {
			flushBuffer();
			const level = m[1].length;
			const text = m[2].trim();
			// Pop headings at the same or deeper level, then push this one.
			while (headings.length > 0 && headings[headings.length - 1].level >= level) {
				headings.pop();
			}
			headings.push({ level, text });
		} else {
			buffer.push(line);
		}
	}
	flushBuffer();

	// Greedily pack units into chunks. A chunk only spans units that share the
	// same heading breadcrumb, so the prefix always matches the body's section.
	const chunks: TextChunk[] = [];
	let chunkIndex = 0;
	let i = 0;

	const headingsEqual = (a: HeadingFrame[], b: HeadingFrame[]): boolean =>
		a.length === b.length && a.every((h, idx) => h.level === b[idx].level && h.text === b[idx].text);

	while (i < units.length) {
		const sectionHeadings = units[i].headings;
		const prefix = buildPrefix(title, sectionHeadings, maxPrefixChars);
		const separatorLen = 2; // "\n\n" between prefix and body
		const maxBodyChars = Math.max(1, maxChars - textSize(prefix) - separatorLen);

		const bodyParts: string[] = [];
		let bodyLen = 0;

		// Pack consecutive units of THIS section until the budget is hit.
		while (i < units.length && headingsEqual(units[i].headings, sectionHeadings)) {
			const unit = units[i];
			const unitSize = textSize(unit.body);
			if (unitSize > maxBodyChars) {
				// Oversized lone paragraph. If a chunk is already accumulating,
				// close it first; otherwise hard-split this paragraph in place.
				if (bodyParts.length > 0) break;
				for (const piece of splitOversizedUnit(unit.body, maxBodyChars)) {
					chunks.push({ content: `${prefix}\n\n${piece}`, chunkIndex: chunkIndex++ });
				}
				i++;
				continue;
			}
			const addLen = unitSize + (bodyParts.length > 0 ? 2 : 0);
			if (bodyLen + addLen > maxBodyChars) break;
			bodyParts.push(unit.body);
			bodyLen += addLen;
			i++;
		}

		if (bodyParts.length > 0) {
			chunks.push({ content: `${prefix}\n\n${bodyParts.join("\n\n")}`, chunkIndex: chunkIndex++ });
		}
	}

	// Defensive: never return zero chunks for non-empty content.
	if (chunks.length === 0) {
		return [{ content: hardSplit(single, maxChars)[0], chunkIndex: 0 }];
	}
	return chunks;
}
