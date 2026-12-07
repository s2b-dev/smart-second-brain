import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { Command, MemorySaver } from "@langchain/langgraph";
import { createAgent, humanInTheLoopMiddleware } from "langchain";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createPauseForUserMiddleware } from "../../src/agent/pauseForUser";
import { buildResumeValue, parseToolInterrupts } from "../../src/agent/toolInterrupts";

/*
 * A question paused by LangChain's `humanInTheLoopMiddleware` (before #602) must still be
 * answerable once the plugin pauses through `createPauseForUserMiddleware`: same saved
 * checkpoint, a graph without the old middleware's `after_model` node, and the paused
 * step's other tool call must not run again.
 */

class AskingModel extends BaseChatModel {
	_llmType() {
		return "asking-fake";
	}

	bindTools() {
		return this as never;
	}

	async _generate(messages: BaseMessage[]) {
		const last = messages[messages.length - 1];
		const message =
			last.type === "human"
				? new AIMessage({
						content: "",
						tool_calls: [
							{ id: "call_ask", name: "ask_question", args: { questions: [] }, type: "tool_call" },
							{ id: "call_search", name: "search", args: { q: "plan" }, type: "tool_call" },
						],
					})
				: new AIMessage("All done.");
		return { generations: [{ message, text: String(message.content) }] };
	}
}

describe("questions paused before the pause middleware swap (#602)", () => {
	it("resume under the new middleware without re-running sibling calls", async () => {
		const askBody = vi.fn(async () => "must never run");
		const searchBody = vi.fn(async ({ q }: { q: string }) => `results for ${q}`);
		const tools = [
			tool(askBody, {
				name: "ask_question",
				description: "Ask.",
				schema: z.object({ questions: z.array(z.unknown()) }),
			}),
			tool(searchBody, { name: "search", description: "Search.", schema: z.object({ q: z.string() }) }),
		];
		const checkpointer = new MemorySaver();
		const config = { configurable: { thread_id: "upgrade" } };

		const before = createAgent({
			model: new AskingModel({}),
			tools,
			checkpointer,
			middleware: [
				humanInTheLoopMiddleware({
					interruptMode: "per_call",
					interruptOn: { ask_question: { allowedDecisions: ["respond"], description: "Waiting." } },
				}),
			],
		});
		const paused = await before.invoke({ messages: [{ role: "user", content: "file it" }] }, config);
		const [interrupt] = parseToolInterrupts((paused as { __interrupt__?: unknown }).__interrupt__);
		expect(interrupt).toMatchObject({ toolCallId: "call_ask", toolName: "ask_question" });
		expect(searchBody).toHaveBeenCalledTimes(1);

		const after = createAgent({
			model: new AskingModel({}),
			tools,
			checkpointer,
			middleware: [createPauseForUserMiddleware(["ask_question"])],
		});
		const result = await after.invoke(
			new Command({ resume: buildResumeValue([{ interrupt, message: "the user picked B" }]) }),
			config,
		);

		const messages = result.messages as BaseMessage[];
		const answer = messages.find((m) => ToolMessage.isInstance(m) && m.tool_call_id === "call_ask");
		expect(answer?.content).toBe("the user picked B");
		expect(messages.at(-1)?.content).toBe("All done.");
		expect(askBody).not.toHaveBeenCalled();
		expect(searchBody).toHaveBeenCalledTimes(1);
	});
});
