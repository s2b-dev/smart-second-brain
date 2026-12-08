import type { App } from "obsidian";
import { t } from "../../i18n";
import DiagnosticsModalComponent from "./DiagnosticsModal.svelte";
import { SvelteModal } from "./SvelteModal";

/**
 * Shows the diagnostics report exactly as it will be copied, read-only, so the user can check
 * it for anything private (error messages can contain note paths) before posting it publicly.
 */
export class DiagnosticsModal extends SvelteModal {
	constructor(
		app: App,
		private readonly report: string,
	) {
		super(app);
	}

	onOpen() {
		this.setTitle(t("modals.diagnostics.title"));
		this.mountComponent(
			DiagnosticsModalComponent,
			{ report: this.report, onCopied: () => this.close() },
			{ width: "min(720px, 90vw)", maxWidth: "90vw", contentFill: false },
		);
	}
}
