import type { App, Menu } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import {
	installMobileNewChatEntryPoints,
	MENU_ICON,
	QUICK_ACTION_ID,
	NEW_CHAT_SF_SYMBOL,
} from "../../src/lib/mobileNewChatEntryPoints";

interface FakeItem {
	title?: string;
	icon?: string;
	onClick?: () => void;
}

function fakeMenu(titles: string[]) {
	const items: FakeItem[] = titles.map((title) => ({ title }));
	const menu = {
		items,
		addItem(cb: (item: unknown) => void) {
			const entry: FakeItem = {};
			const item = {
				setTitle(t: string) {
					entry.title = t;
					return item;
				},
				setIcon(i: string) {
					entry.icon = i;
					return item;
				},
				onClick(fn: () => void) {
					entry.onClick = fn;
					return item;
				},
			};
			cb(item);
			items.push(entry);
			return menu;
		},
	};
	return menu;
}

function fakeMobileApp() {
	const navbar = {
		label: "navbar",
		createNewMenu: vi.fn(function (this: { label: string }) {
			// Core's method reads instance state, so `this` must be the navbar.
			expect(this.label).toBe("navbar");
			return fakeMenu(["New note", "New tab"]) as unknown as Menu;
		}),
	};
	const registered = new Map<string, { title: string; iconName: string; callback: () => void }>();
	const quickActions = {
		registerQuickAction: vi.fn((id: string, spec: { title: string; iconName: string; callback: () => void }) =>
			registered.set(id, spec),
		),
		unregisterQuickAction: vi.fn((id: string) => registered.delete(id)),
	};
	const refreshBarMenus = vi.fn();
	const app = {
		mobileNavbar: navbar,
		mobileQuickActions: quickActions,
		nativeChrome: { menus: { refreshBarMenus } },
	};
	return { app: app as unknown as App, navbar, registered, quickActions, refreshBarMenus };
}

const items = (menu: Menu) => (menu as unknown as { items: FakeItem[] }).items;

describe("installMobileNewChatEntryPoints", () => {
	it("appends Chat to the plus-button menu and refreshes the native bar", () => {
		const { app, navbar, refreshBarMenus } = fakeMobileApp();
		const onNewChat = vi.fn();
		installMobileNewChatEntryPoints(app, { menuTitle: "Chat", quickActionTitle: "New chat", onNewChat });

		expect(refreshBarMenus).toHaveBeenCalledTimes(1);
		const menu = navbar.createNewMenu();
		expect(items(menu).map((i) => i.title)).toEqual(["New note", "New tab", "Chat"]);
		const added = items(menu)[2];
		expect(added?.icon).toBe(MENU_ICON);
		added?.onClick?.();
		expect(onNewChat).toHaveBeenCalledTimes(1);
	});

	it("registers a home-screen quick action that starts a chat", () => {
		const { app, registered } = fakeMobileApp();
		const onNewChat = vi.fn();
		installMobileNewChatEntryPoints(app, { menuTitle: "Chat", quickActionTitle: "New chat", onNewChat });

		const spec = registered.get(QUICK_ACTION_ID);
		expect(spec).toMatchObject({ title: "New chat", iconName: NEW_CHAT_SF_SYMBOL });
		spec?.callback();
		expect(onNewChat).toHaveBeenCalledTimes(1);
	});

	it("cleanup restores the original menu, unregisters the action and refreshes again", () => {
		const { app, navbar, registered, refreshBarMenus } = fakeMobileApp();
		const original = navbar.createNewMenu;
		const cleanup = installMobileNewChatEntryPoints(app, {
			menuTitle: "Chat",
			quickActionTitle: "New chat",
			onNewChat: vi.fn(),
		});
		expect(navbar.createNewMenu).not.toBe(original);

		cleanup();
		expect(navbar.createNewMenu).toBe(original);
		expect(registered.has(QUICK_ACTION_ID)).toBe(false);
		expect(refreshBarMenus).toHaveBeenCalledTimes(2);
	});

	it("cleanup leaves a later wrapper in place but stops adding the item", () => {
		const { app, navbar } = fakeMobileApp();
		const cleanup = installMobileNewChatEntryPoints(app, {
			menuTitle: "Chat",
			quickActionTitle: "New chat",
			onNewChat: vi.fn(),
		});
		const ours = navbar.createNewMenu;
		const theirs = vi.fn(function (this: unknown) {
			return ours.call(this);
		});
		navbar.createNewMenu = theirs;

		cleanup();
		expect(navbar.createNewMenu).toBe(theirs);
		// Theirs still calls ours, which must no longer add the item.
		expect(items(navbar.createNewMenu()).map((i) => i.title)).toEqual(["New note", "New tab"]);
	});

	it("does nothing on desktop, where the mobile internals are null", () => {
		const app = { mobileNavbar: null, mobileQuickActions: null, nativeChrome: null } as unknown as App;
		const cleanup = installMobileNewChatEntryPoints(app, {
			menuTitle: "Chat",
			quickActionTitle: "New chat",
			onNewChat: vi.fn(),
		});
		expect(() => cleanup()).not.toThrow();
	});

	it("still installs the menu item when the quick-action API is missing", () => {
		const { app, navbar } = fakeMobileApp();
		(app as unknown as { mobileQuickActions: unknown }).mobileQuickActions = {};
		installMobileNewChatEntryPoints(app, { menuTitle: "Chat", quickActionTitle: "New chat", onNewChat: vi.fn() });
		expect(items(navbar.createNewMenu()).map((i) => i.title)).toContain("Chat");
	});
});
