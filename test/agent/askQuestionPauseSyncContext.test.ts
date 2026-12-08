import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, ToolMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("obsidian", () => import("../__mocks__/obsidian"));

import { Agent, type AgentStreamChunk } from "../../src/agent/Agent";
import { PAUSES_FOR_USER } from "../../src/agent/toolInterrupts";
import { SyncAsyncLocalStorage } from "../../src/lib/asyncLocalStorage";
import { buildCheckpointGraph, pendingToolInterrupts } from "../../src/stores/chatTimeline";

/*
 * #602: the ask_question pause must not depend on the ambient AsyncLocalStorage context
 * surviving an await. Under the synchronous shim (what mobile runs, and what a desktop
 * that loses the context amounts to), LangChain's human-in-the-loop middleware threw
 * "Called interrupt() outside the context of a graph" and the turn failed.
 */

const ALS_KEY = Symbol.for("ls:tracing_async_local_storage");
const THREAD_ID = "Chats/sync-context.chat";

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
						],
					})
				: new AIMessage("Thanks.");
		return { generations: [{ message, text: String(message.content) }] };
	}
}

async function collect(stream: AsyncGenerator<AgentStreamChunk>): Promise<AgentStreamChunk[]> {
	const out: AgentStreamChunk[] = [];
	for await (const chunk of stream) out.push(chunk);
	return out;
}

describe("ask_question pause without an ambient async context (#602)", () => {
	const globals = globalThis as Record<symbol, unknown>;
	let previous: unknown;

	beforeAll(() => {
		previous = globals[ALS_KEY];
		globals[ALS_KEY] = new SyncAsyncLocalStorage();
	});

	afterAll(() => {
		globals[ALS_KEY] = previous;
	});

	it("pauses and resumes under the synchronous AsyncLocalStorage shim", async () => {
		const askBody = vi.fn(async () => "must never run");
		const tools = [
			tool(askBody, {
				name: "ask_question",
				description: "Ask the user.",
				schema: z.object({ questions: z.array(z.unknown()) }),
				metadata: { [PAUSES_FOR_USER]: true },
			}),
		];
		const agent = new Agent({ registry: { createChatInstance: () => new AskingModel({}) } as never });
		const resolve = () =>
			agent.resolveRun({
				provider: "fake",
				chatModel: "fake-model",
				options: { contextWindow: 128_000 },
				cacheKey: "ask-question-sync",
				systemPrompt: "You are helpful.",
				tools,
				subAgents: [],
			});

		const paused = await collect(
			agent.streamTokens({ query: "hi", resolved: await resolve(), threadId: THREAD_ID }),
		);
		expect(paused.some((c) => c.type === "result")).toBe(true);

		const graph = buildCheckpointGraph(await agent.getCheckpointHistory(THREAD_ID));
		graph.activeCheckpointId = await agent.getLatestCheckpointId(THREAD_ID);
		const [pending] = pendingToolInterrupts(graph);
		expect(pending).toMatchObject({ toolCallId: "call_ask", toolName: "ask_question" });

		const resumed = await collect(
			agent.resumeFromInterrupt({
				resolved: await resolve(),
				threadId: THREAD_ID,
				checkpointId: graph.activeCheckpointId as string,
				responses: [{ interrupt: pending, message: "the answer" }],
			}),
		);
		expect(resumed[0]).toMatchObject({ type: "tool_end", toolCallId: "call_ask", output: "the answer" });
		expect(askBody).not.toHaveBeenCalled();

		const settled = buildCheckpointGraph(await agent.getCheckpointHistory(THREAD_ID));
		settled.activeCheckpointId = await agent.getLatestCheckpointId(THREAD_ID);
		const messages = settled.nodes.get(settled.activeCheckpointId as string)?.messages ?? [];
		const answer = messages.find((m) => ToolMessage.isInstance(m) && m.tool_call_id === "call_ask");
		expect(answer?.content).toBe("the answer");
		expect(messages.at(-1)?.content).toBe("Thanks.");
	});
});
