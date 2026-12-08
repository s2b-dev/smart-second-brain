<script lang="ts">
import { Notice } from "obsidian";
import { t } from "../../i18n";
import Button from "../ui/Button.svelte";
import { Logger } from "../../utils/logging";

interface Props {
	report: string;
	onCopied: () => void;
}

let { report, onCopied }: Props = $props();

async function copy() {
	try {
		await navigator.clipboard.writeText(report);
		new Notice(t("modals.diagnostics.copied"));
		onCopied();
	} catch (error) {
		Logger.error("[Troubleshooting] Failed to copy diagnostics:", error);
		new Notice(t("modals.diagnostics.copy_failed"));
	}
}
</script>

<div class="s2b-flex s2b-flex-col s2b-gap-3">
  <p class="s2b-m-0 s2b-text-text-muted">{t("modals.diagnostics.check_private")}</p>
  <textarea
    class="s2b-diagnostics-report s2b-w-full s2b-font-mono s2b-text-xs"
    rows="18"
    readonly
    spellcheck="false"
    value={report}
  ></textarea>
  <div class="s2b-flex s2b-justify-end">
    <Button cta buttonText={t("modals.diagnostics.copy")} onClick={() => void copy()} />
  </div>
</div>

<style>
  .s2b-diagnostics-report {
    resize: vertical;
    white-space: pre;
  }
</style>
