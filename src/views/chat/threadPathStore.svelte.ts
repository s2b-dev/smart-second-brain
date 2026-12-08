/** Tiny per-tab reactive holder for the thread path.
 * Created in Chat.ts (plain TS) and passed into Chat.svelte as a prop so the
 * component stays pinned to its own file rather than any global pointer. */
export class ThreadPathStore {
	current: string | null = $state(null);
	/** Bumped to ask this tab's composer to take focus (see `ChatView.focusComposer`). */
	focusRequest = $state(0);
}
