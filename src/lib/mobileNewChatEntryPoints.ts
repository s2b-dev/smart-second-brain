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
 *   stale menu (verified on-device). The item follows its neighbours there ("Note", "Base", "Canvas"): a bare
 *   noun and an icon from Obsidian's Lucide-to-SF-Symbol table. An icon missing
 *   from that table is sent as a PNG that looks heavier than the others.
 * - **The same button under Android's native chrome** doesn't use that menu.
 *   `app.nativeChrome.getAndroidToolbar()` describes the bar for the native side
 *   on every render, with the button's entries as plain `{ id, title, symbol }`
 *   options, and a tap comes back as `pick(id)` on the button it registered in
 *   `nativeChrome.sources`. We wrap that method, append our option and answer its
 *   id (verified on an emulator).
 * - **Home-screen quick actions** (long-press the app icon), via
 *   `app.mobileQuickActions.registerQuickAction`. Core registers New note and
 *   Daily note the same way. It must be registered synchronously during
 *   `onload`: on a cold launch from the shortcut, Obsidian fires the pending
 *   action once, after plugins have loaded.
 *
 * None of this is public API, so every hook checks its shape first and silently
 * does nothing when Obsidian changes it.
 */

/** iOS SF Symbol for the home-screen quick action. */
export const NEW_CHAT_SF_SYMBOL = "plus.bubble";
export const QUICK_ACTION_ID = "smart-second-brain:new-chat";
/** Obsidian 1.16.2 maps this to the `bubble.left` SF Symbol on iOS. */
export const MENU_ICON = "message-square";
/** Material symbol for the Android button; what Obsidian maps `MENU_ICON` to there. */
export const ANDROID_MENU_SYMBOL = "chat_bubble";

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

interface AndroidToolbar {
	fab?: { id?: string; options?: Array<{ id: string; title: string; symbol?: string }> } | null;
}

interface NativeButton {
	pick?: (id: string) => void;
}

interface NativeChrome {
	menus?: { refreshBarMenus?: () => void };
	getAndroidToolbar?: (...args: unknown[]) => AndroidToolbar | null;
	sources?: Map<string, NativeButton>;
	requestPost?: () => void;
}

interface MobileInternals {
	mobileNavbar?: MobileNavbar | null;
	mobileQuickActions?: MobileQuickActions | null;
	nativeChrome?: NativeChrome | null;
}

export interface NewChatEntryPointOptions {
	/** Localized plus-button menu label, e.g. "Chat". */
	menuTitle: string;
	/** Localized home-screen quick action label, e.g. "New chat". */
	quickActionTitle: string;
	onNewChat: () => void;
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
				.setTitle(options.menuTitle)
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

function hookAndroidPlusButton(internals: MobileInternals, options: NewChatEntryPointOptions): (() => void) | null {
	const chrome = internals.nativeChrome;
	const original = chrome?.getAndroidToolbar;
	if (!chrome || typeof original !== "function") return null;

	let active = true;
	const answered = new WeakSet<NativeButton>();
	const ours = function (this: NativeChrome, ...args: unknown[]): AndroidToolbar | null {
		const toolbar = original.apply(this, args);
		const fab = toolbar?.fab;
		if (!active || !fab?.id || !Array.isArray(fab.options)) return toolbar;
		// Without the button that receives the tap, our entry would do nothing.
		const button = this.sources?.get(fab.id);
		if (!button || typeof button.pick !== "function") return toolbar;
		if (!answered.has(button)) {
			answered.add(button);
			const pick = button.pick;
			button.pick = function (this: NativeButton, id: string) {
				if (active && id === QUICK_ACTION_ID) options.onNewChat();
				else pick.call(this, id);
			};
		}
		fab.options.push({ id: QUICK_ACTION_ID, title: options.menuTitle, symbol: ANDROID_MENU_SYMBOL });
		return toolbar;
	};
	chrome.getAndroidToolbar = ours;
	chrome.requestPost?.();

	return () => {
		active = false;
		// As in `hookPlusMenu`: only undo our own wrapper.
		if (chrome.getAndroidToolbar === ours) chrome.getAndroidToolbar = original;
		chrome.requestPost?.();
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
		title: options.quickActionTitle,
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
	for (const hook of [hookPlusMenu, hookAndroidPlusButton, hookQuickAction]) {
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
