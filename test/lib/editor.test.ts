import { describe, expect, it, vi } from "vitest";
import { EmbeddableMarkdownEditor } from "../../src/lib/editor";

/** An instance without its constructor, which needs Obsidian's internal editor class. */
function editorWith(workspace: object) {
	const owner = {};
	const calls: string[] = [];
	const editor = Object.assign(Object.create(EmbeddableMarkdownEditor.prototype), {
		app: { keymap: { popScope: vi.fn() }, workspace },
		scope: {},
		containerEl: { empty: () => calls.push("empty") },
		baseEditor: { owner, _loaded: true, unload: vi.fn(), destroy: () => calls.push("destroy") },
	}) as EmbeddableMarkdownEditor;
	return { editor, owner, calls };
}

describe("EmbeddableMarkdownEditor.destroy", () => {
	it("gives up being the workspace's active editor, after the DOM is gone", () => {
		const unsetActiveEditor = vi.fn();
		const { editor, owner, calls } = editorWith({ unsetActiveEditor });
		unsetActiveEditor.mockImplementation(() => calls.push("unset"));
		editor.destroy();
		expect(unsetActiveEditor).toHaveBeenCalledExactlyOnceWith(owner);
		expect(calls).toEqual(["empty", "destroy", "unset"]);
	});

	it("does not throw on an Obsidian version without that internal call", () => {
		const { editor } = editorWith({});
		expect(() => editor.destroy()).not.toThrow();
	});
});
