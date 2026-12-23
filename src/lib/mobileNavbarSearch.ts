import type { App } from "obsidian";
import { Logger } from "../utils/logging";

/**
 * Lets the search button in Obsidian's mobile bottom bar open our search.
 *
 * That button draws a `lucide-search` icon, but it is NOT global search: it opens
 * the quick switcher by calling the switcher internal plugin directly, without
 * dispatching a command. The switcher is also reachable by hotkey and from the
 * command palette, and those must still open the real one, so only the button may
 * be redirected.
 *
 * - **Obsidian 1.16+** routes the button through `app.mobileNavbar.openQuickSwitcher()`,
 *   which nothing else calls, so we wrap that. It has to be this one: the native
 *   interface draws the button outside the web view, so no DOM event reaches us
 *   (verified on an Android emulator).
 * - **Older versions** have no such method. There we wrap the switcher's `onOpen`
 *   and redirect it only right after a tap on the button.
 *
 * None of this is public API, so every hook checks its shape first.
 */

/** How long after a navbar tap an `onOpen` still counts as coming from it. */
export const NAVBAR_TAP_WINDOW_MS = 700;

interface MobileNavbar {
	openQuickSwitcher?: (...args: unknown[]) => unknown;
}

interface SwitcherInstance {
	onOpen?: (...args: unknown[]) => unknown;
}

interface Internals {
	mobileNavbar?: MobileNavbar | null;
	internalPlugins?: { getPluginById?: (id: string) => { instance?: SwitcherInstance } | null | undefined };
}

export interface NavbarSearchOptions {
	/** Read on every tap, so the setting applies without a reload. */
	isEnabled: () => boolean;
	openSearch: () => void;
}

function hookNavbar(navbar: MobileNavbar, options: NavbarSearchOptions): (() => void) | null {
	const original = navbar.openQuickSwitcher;
	if (typeof original !== "function") return null;

	// Cleared on cleanup: a wrapper installed after ours keeps calling ours.
	let active = true;
	const ours = function (this: MobileNavbar, ...args: unknown[]) {
		if (!active || !options.isEnabled()) return original.apply(this, args);
		options.openSearch();
	};
	navbar.openQuickSwitcher = ours;

	return () => {
		active = false;
		// Restore only if OUR wrapper is still installed: writing the original
		// back over someone else's would silently uninstall theirs.
		if (navbar.openQuickSwitcher === ours) navbar.openQuickSwitcher = original;
	};
}

function hookSwitcher(switcher: SwitcherInstance, options: NavbarSearchOptions): (() => void) | null {
	const original = switcher.onOpen;
	if (typeof original !== "function") return null;

	// The tap is remembered for a time window, not a microtask: core's handler is
	// bound to `click`, which on a real finger tap lands 50–300ms after
	// `pointerdown` (verified on-device).
	let active = true;
	let navbarTapAt = 0;
	const onPointerDown = (evt: PointerEvent) => {
		const target = evt.target;
		// Match the ancestor so a tap on the inner icon/svg counts too.
		if (target instanceof Element && target.closest(".mobile-navbar-action-quick-switcher")) {
			navbarTapAt = Date.now();
		}
	};
	document.addEventListener("pointerdown", onPointerDown, { capture: true });

	const ours = function (this: SwitcherInstance, ...args: unknown[]) {
		const fromNavbar = navbarTapAt > 0 && Date.now() - navbarTapAt < NAVBAR_TAP_WINDOW_MS;
		// Consume it either way: one tap may only ever redirect one open, so a
		// hotkey press moments later can't ride on a stale tap.
		navbarTapAt = 0;
		if (!active || !fromNavbar || !options.isEnabled()) return original.apply(this, args);
		options.openSearch();
	};
	switcher.onOpen = ours;

	return () => {
		active = false;
		document.removeEventListener("pointerdown", onPointerDown, { capture: true });
		if (switcher.onOpen === ours) switcher.onOpen = original;
	};
}

/** Install the override. Returns a cleanup; a no-op when Obsidian offers neither hook. */
export function installMobileNavbarSearch(app: App, options: NavbarSearchOptions): () => void {
	const internals = app as unknown as Internals;
	const switcher = internals.internalPlugins?.getPluginById?.("switcher")?.instance;
	const cleanup =
		(internals.mobileNavbar && hookNavbar(internals.mobileNavbar, options)) ||
		(switcher && hookSwitcher(switcher, options));
	if (cleanup) return cleanup;
	Logger.warn("[S2B] Could not hook the mobile search button; the navbar search override is unavailable.");
	return () => {};
}
