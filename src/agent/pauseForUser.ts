import { ToolMessage, addNotificationMetadata } from "@langchain/core/messages";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { interrupt } from "@langchain/langgraph";
import { createMiddleware } from "langchain";

/**
 * Pauses every call to a tool that waits for the user (`ask_question`) before it runs,
 * one interrupt per call, and writes the user's answer as the tool result.
 *
 * This replaces LangChain's `humanInTheLoopMiddleware` in `per_call` mode, and keeps its
 * checkpoint format (the `tool_approval` interrupt value and the decision `ToolMessage`),
 * so threads paused before the switch still resume. The difference is where `interrupt()`
 * finds its graph context. LangGraph's `interrupt()` reads the run's config only from the
 * ambient AsyncLocalStorage, and LangChain's middleware awaits before it calls it. Any host
 * where that context does not survive the await fails the pause with "Called interrupt()
 * outside the context of a graph" (#602): always on mobile, whose synchronous shim cannot
 * carry a store across an await, and on some Windows desktops. Here `interrupt()` runs
 * synchronously inside a scope built from the config the tool node hands every call
 * (`runtime.configurable` holds the scratchpad, checkpointer and send channel it needs),
 * so it no longer depends on the ambient context at all.
 */

/** What the middleware raises for a paused call; `parseToolInterrupts` reads it back. */
interface ToolApprovalRequest {
	type: "tool_approval";
	tool_call_id: string;
	name: string;
	args: Record<string, unknown>;
	description: string;
}

const DESCRIPTION = "Waiting for the user's answer.";

/** The resume value for a paused call: `buildResumeValue` sends `{ type: "respond", message }`. */
function readAnswer(decision: unknown, toolName: string): string {
	const value = decision as { type?: unknown; message?: unknown } | null | undefined;
	if (value?.type !== "respond" || typeof value.message !== "string") {
		throw new Error(`Invalid answer for \`${toolName}\`: expected { type: "respond", message: string }.`);
	}
	return value.message;
}

/**
 * Raises the pause for one call with the run's config as the ambient context, synchronously,
 * so the lookup inside `interrupt()` cannot miss it. Returns the resume value on replay and
 * throws LangGraph's `GraphInterrupt` on the first pass, exactly like a bare `interrupt()`.
 */
function interruptInRunContext(configurable: Record<string, unknown> | undefined, value: ToolApprovalRequest) {
	if (!configurable) return interrupt(value);
	return AsyncLocalStorageProviderSingleton.runWithConfig({ configurable }, () => interrupt(value));
}

/** The middleware pausing every call to one of `toolNames` for the user's answer. */
export function createPauseForUserMiddleware(toolNames: readonly string[]) {
	const gated = new Set(toolNames);
	return createMiddleware({
		name: "PauseForUserMiddleware",
		wrapToolCall: async (request, handler) => {
			const { toolCall } = request;
			if (!gated.has(toolCall.name)) return handler(request);
			if (toolCall.id == null) {
				throw new Error(
					`Tool call \`${toolCall.name}\` has no ID, so the user's answer can't be matched to it. Make sure the chat model returns tool call IDs.`,
				);
			}
			const decision = interruptInRunContext(
				request.runtime.configurable as Record<string, unknown> | undefined,
				{
					type: "tool_approval",
					tool_call_id: toolCall.id,
					name: toolCall.name,
					args: toolCall.args,
					description: DESCRIPTION,
				},
			);
			return addNotificationMetadata(
				new ToolMessage({
					content: readAnswer(decision, toolCall.name),
					name: toolCall.name,
					tool_call_id: toolCall.id,
					status: "success",
				}),
				{ source: "hitl_interrupt_decision", data: { decision: "respond" } },
			);
		},
	});
}
