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
	const sent: unknown[] = [];
	const bridgePost = vi.fn((message: unknown) => {
		sent.push(structuredClone(message));
	});
	const handler = { postMessage: bridgePost };
	const app = {
		mobileNavbar: navbar,
		mobileQuickActions: quickActions,
		nativeChrome: { handler, menus: { refreshBarMenus } },
	};
	return { app: app as unknown as App, navbar, registered, quickActions, refreshBarMenus, handler, bridgePost, sent };
}

const items = (menu: Menu) => (menu as unknown as { items: FakeItem[] }).items;

describe("installMobileNewChatEntryPoints", () => {
	it("appends New chat to the plus-button menu and refreshes the native bar", () => {
		const { app, navbar, refreshBarMenus } = fakeMobileApp();
		const onNewChat = vi.fn();
		installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat, isIos: true });

		expect(refreshBarMenus).toHaveBeenCalledTimes(1);
		const menu = navbar.createNewMenu();
		expect(items(menu).map((i) => i.title)).toEqual(["New note", "New tab", "New chat"]);
		const added = items(menu)[2];
		expect(added?.icon).toBe(MENU_ICON);
		added?.onClick?.();
		expect(onNewChat).toHaveBeenCalledTimes(1);
	});

	it("registers a home-screen quick action that starts a chat", () => {
		const { app, registered } = fakeMobileApp();
		const onNewChat = vi.fn();
		installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat, isIos: true });

		const spec = registered.get(QUICK_ACTION_ID);
		expect(spec).toMatchObject({ title: "New chat", iconName: NEW_CHAT_SF_SYMBOL });
		spec?.callback();
		expect(onNewChat).toHaveBeenCalledTimes(1);
	});

	it("cleanup restores the original menu, unregisters the action and refreshes again", () => {
		const { app, navbar, registered, refreshBarMenus } = fakeMobileApp();
		const original = navbar.createNewMenu;
		const cleanup = installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });
		expect(navbar.createNewMenu).not.toBe(original);

		cleanup();
		expect(navbar.createNewMenu).toBe(original);
		expect(registered.has(QUICK_ACTION_ID)).toBe(false);
		expect(refreshBarMenus).toHaveBeenCalledTimes(2);
	});

	it("cleanup leaves a later wrapper in place but stops adding the item", () => {
		const { app, navbar } = fakeMobileApp();
		const cleanup = installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });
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
		const cleanup = installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });
		expect(() => cleanup()).not.toThrow();
	});

	it("still installs the menu item when the quick-action API is missing", () => {
		const { app, navbar } = fakeMobileApp();
		(app as unknown as { mobileQuickActions: unknown }).mobileQuickActions = {};
		installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });
		expect(items(navbar.createNewMenu()).map((i) => i.title)).toContain("New chat");
	});

	describe("native menu icon (iOS)", () => {
		const menuMessage = () => ({
			menu: {
				id: 1,
				items: [
					{ id: "0", title: "New note", symbol: "square.and.pencil" },
					{ id: "1", title: "New chat", image: "iVBORw0KGgo=" },
				],
			},
		});

		it("sends our item as the plus.bubble SF Symbol instead of a PNG", () => {
			const { app, handler, sent } = fakeMobileApp();
			installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });

			handler.postMessage(menuMessage());
			const items = (sent[0] as ReturnType<typeof menuMessage>).menu.items;
			expect(items[0]).toEqual({ id: "0", title: "New note", symbol: "square.and.pencil" });
			expect(items[1]).toEqual({ id: "1", title: "New chat", symbol: NEW_CHAT_SF_SYMBOL });
		});

		it("leaves an item Obsidian already mapped to a symbol alone", () => {
			const { app, handler, sent } = fakeMobileApp();
			installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });

			handler.postMessage({ menu: { items: [{ title: "New chat", symbol: "bubble" }] } });
			expect(sent[0]).toEqual({ menu: { items: [{ title: "New chat", symbol: "bubble" }] } });
		});

		it("passes other messages through untouched", () => {
			const { app, handler, sent } = fakeMobileApp();
			installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: true });

			handler.postMessage({ refreshMenus: true });
			handler.postMessage(null);
			expect(sent).toEqual([{ refreshMenus: true }, null]);
		});

		it("does not touch the bridge on Android", () => {
			const { app, handler, bridgePost } = fakeMobileApp();
			installMobileNewChatEntryPoints(app, { title: "New chat", onNewChat: vi.fn(), isIos: false });
			expect(handler.postMessage).toBe(bridgePost);
		});

		it("cleanup restores the bridge, or turns ours off behind a later wrapper", () => {
			const first = fakeMobileApp();
			installMobileNewChatEntryPoints(first.app, { title: "New chat", onNewChat: vi.fn(), isIos: true })();
			expect(first.handler.postMessage).toBe(first.bridgePost);

			const second = fakeMobileApp();
			const cleanup = installMobileNewChatEntryPoints(second.app, {
				title: "New chat",
				onNewChat: vi.fn(),
				isIos: true,
			});
			const ours = second.handler.postMessage;
			const theirs = vi.fn((message: unknown) => ours(message));
			second.handler.postMessage = theirs;
			cleanup();
			expect(second.handler.postMessage).toBe(theirs);
			second.handler.postMessage(menuMessage());
			const items = (second.sent[0] as ReturnType<typeof menuMessage>).menu.items;
			expect(items[1]).toEqual({ id: "1", title: "New chat", image: "iVBORw0KGgo=" });
		});
	});
});
