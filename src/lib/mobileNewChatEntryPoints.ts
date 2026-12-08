import type { App, Menu } from "obsidian";

/**
 * "New chat" in Obsidian's own mobile entry points (Obsidian 1.16+):
 *
 * - **The plus button** in the mobile bottom bar. Its menu is a hardcoded list
 *   (new note / base / canvas / tab) built by the internal
 *   `app.mobileNavbar.createNewMenu()`, which returns an ordinary `Menu`. We wrap
 *   that method and append our item. On iOS the bar is drawn natively and the
 *   native side caches each button's menu; it only rebuilds them when the app
 *   posts `refreshMenus`, which `app.nativeChrome.menus.refreshBarMenus()` does.
 *   Without that refresh, a patch installed after the first render shows the
 *   stale menu (verified on-device). Android's floating button reads the list
 *   from a module-private function instead, so there the patch is inert.
 * - **The item's icon on iOS.** Before handing a menu to the native side,
 *   Obsidian swaps each icon for a real SF Symbol through a fixed table of
 *   ~150 Lucide names; anything missing (every chat icon) is sent as a
 *   rasterized Lucide PNG, which looks heavier than its system-drawn
 *   neighbours. We wrap the native bridge's `postMessage` and, in menu
 *   payloads, replace the image of our item with the `plus.bubble` symbol.
 * - **Home-screen quick actions** (long-press the app icon), via
 *   `app.mobileQuickActions.registerQuickAction`. Core registers New note and
 *   Daily note the same way. It must be registered synchronously during
 *   `onload`: on a cold launch from the shortcut, Obsidian fires the pending
 *   action once, after plugins have loaded.
 *
 * None of this is public API, so every hook checks its shape first and silently
 * does nothing when Obsidian changes it.
 */

/** iOS SF Symbol for the quick action and the native plus-button menu item. */
export const NEW_CHAT_SF_SYMBOL = "plus.bubble";
export const QUICK_ACTION_ID = "smart-second-brain:new-chat";
export const MENU_ICON = "message-square-plus";

interface MobileNavbar {
	createNewMenu?: (...args: unknown[]) => Menu;
}

interface QuickActionSpec {
	title: string;
	iconName: string;
	callback: () => void;
}

interface MobileQuickActions {
	registerQuickAction?: (id: string, spec: QuickActionSpec) => void;
	unregisterQuickAction?: (id: string) => void;
}

interface NativeBridge {
	postMessage?: (message: unknown) => unknown;
}

interface MobileInternals {
	mobileNavbar?: MobileNavbar | null;
	mobileQuickActions?: MobileQuickActions | null;
	nativeChrome?: { handler?: NativeBridge | null; menus?: { refreshBarMenus?: () => void } } | null;
}

/** One menu item as Obsidian serializes it for the native side. */
interface NativeMenuItem {
	title?: unknown;
	image?: unknown;
	symbol?: unknown;
}

export interface NewChatEntryPointOptions {
	/** Localized label, e.g. "New chat". */
	title: string;
	onNewChat: () => void;
	/** Only iOS reads SF Symbol names; Android's native menus use Material icons. */
	isIos: boolean;
}

function refreshNativeBarMenus(internals: MobileInternals): void {
	try {
		internals.nativeChrome?.menus?.refreshBarMenus?.();
	} catch {
		// The native bar keeps its old menu; the item appears after Obsidian's
		// next own refresh (plugin or bookmark change).
	}
}

function hookPlusMenu(internals: MobileInternals, options: NewChatEntryPointOptions): (() => void) | null {
	const navbar = internals.mobileNavbar;
	const original = navbar?.createNewMenu;
	if (!navbar || typeof original !== "function") return null;

	// Cleared on cleanup. A wrapper installed after ours keeps calling ours, so
	// once unloaded it must pass straight through instead of adding a dead item.
	let active = true;
	// Called as a method on the navbar, so forward `this` rather than binding.
	const ours = function (this: MobileNavbar, ...args: unknown[]): Menu {
		const menu = original.apply(this, args);
		if (!active) return menu;
		menu.addItem((item) =>
			item
				.setTitle(options.title)
				.setIcon(MENU_ICON)
				.onClick(() => options.onNewChat()),
		);
		return menu;
	};
	navbar.createNewMenu = ours;
	refreshNativeBarMenus(internals);

	return () => {
		active = false;
		// Restore only if OUR wrapper is still installed: if someone wrapped it
		// after us, writing the original back would silently uninstall theirs.
		if (navbar.createNewMenu === ours) navbar.createNewMenu = original;
		refreshNativeBarMenus(internals);
	};
}

/** In a native menu payload, give our item the SF Symbol instead of a PNG. */
function useSymbolForOurItem(message: unknown, title: string): void {
	const items = (message as { menu?: { items?: unknown } } | null)?.menu?.items;
	if (!Array.isArray(items)) return;
	for (const item of items as Array<NativeMenuItem | null>) {
		// Only an item Obsidian could not map (it carries an image): if a later
		// Obsidian maps the icon itself, its choice wins.
		if (!item || item.title !== title || item.image === undefined) continue;
		// biome-ignore lint/performance/noDelete: send the exact shape Obsidian uses for a mapped icon ({symbol}, no image key); an `image: undefined` key is not that shape.
		delete item.image;
		item.symbol = NEW_CHAT_SF_SYMBOL;
	}
}

function hookNativeMenuIcon(internals: MobileInternals, options: NewChatEntryPointOptions): (() => void) | null {
	if (!options.isIos) return null;
	const bridge = internals.nativeChrome?.handler;
	const original = bridge?.postMessage;
	if (!bridge || typeof original !== "function") return null;

	let active = true;
	const ours = function (this: NativeBridge, message: unknown): unknown {
		if (active) {
			try {
				useSymbolForOurItem(message, options.title);
			} catch {
				// Never let the icon tweak break a message to the native side.
			}
		}
		return original.call(this, message);
	};
	bridge.postMessage = ours;

	return () => {
		active = false;
		if (bridge.postMessage === ours) bridge.postMessage = original;
	};
}

function hookQuickAction(internals: MobileInternals, options: NewChatEntryPointOptions): (() => void) | null {
	const quickActions = internals.mobileQuickActions;
	if (
		!quickActions ||
		typeof quickActions.registerQuickAction !== "function" ||
		typeof quickActions.unregisterQuickAction !== "function"
	) {
		return null;
	}
	quickActions.registerQuickAction(QUICK_ACTION_ID, {
		title: options.title,
		iconName: NEW_CHAT_SF_SYMBOL,
		callback: () => options.onNewChat(),
	});
	return () => quickActions.unregisterQuickAction?.(QUICK_ACTION_ID);
}

/**
 * Install the entry points. Returns a cleanup that removes whatever was
 * installed; safe to call when neither hook was available (desktop, older
 * Obsidian).
 */
export function installMobileNewChatEntryPoints(app: App, options: NewChatEntryPointOptions): () => void {
	const internals = app as unknown as MobileInternals;
	const cleanups: Array<() => void> = [];
	// The icon hook goes first so the menu refresh hookPlusMenu triggers already
	// passes through it.
	for (const hook of [hookNativeMenuIcon, hookPlusMenu, hookQuickAction]) {
		try {
			const cleanup = hook(internals, options);
			if (cleanup) cleanups.push(cleanup);
		} catch {
			// An internal changed shape in a way the checks above missed; leave
			// Obsidian's own entry points as they are.
		}
	}
	return () => {
		for (const cleanup of cleanups) {
			try {
				cleanup();
			} catch {
				// Unload must never throw.
			}
		}
	};
}
