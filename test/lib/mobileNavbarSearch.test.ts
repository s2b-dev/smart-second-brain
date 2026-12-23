import type { App } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installMobileNavbarSearch, NAVBAR_TAP_WINDOW_MS } from "../../src/lib/mobileNavbarSearch";

function fakeApp({ withNavbarMethod }: { withNavbarMethod: boolean }) {
	const coreOpen = vi.fn();
	const switcher = { onOpen: () => coreOpen() };
	const navbar = {
		label: "navbar",
		...(withNavbarMethod && {
			openQuickSwitcher(this: { label: string }) {
				// Core's method reads instance state, so `this` must be the navbar.
				expect(this.label).toBe("navbar");
				switcher.onOpen();
			},
		}),
	} as { label: string; openQuickSwitcher: () => void };
	const app = {
		mobileNavbar: navbar,
		internalPlugins: { getPluginById: (id: string) => (id === "switcher" ? { instance: switcher } : undefined) },
	} as unknown as App;
	return { app, navbar, switcher, coreOpen };
}

const options = (enabled = true) => ({ isEnabled: vi.fn(() => enabled), openSearch: vi.fn() });

describe("installMobileNavbarSearch on Obsidian 1.16+", () => {
	it("opens our search from the button, with no DOM tap needed", () => {
		const { app, navbar, coreOpen } = fakeApp({ withNavbarMethod: true });
		const opts = options();
		installMobileNavbarSearch(app, opts);
		navbar.openQuickSwitcher();
		expect(opts.openSearch).toHaveBeenCalledTimes(1);
		expect(coreOpen).not.toHaveBeenCalled();
	});

	it("keeps the quick switcher when the setting is off, and follows a change at once", () => {
		const { app, navbar, coreOpen } = fakeApp({ withNavbarMethod: true });
		const opts = options(false);
		installMobileNavbarSearch(app, opts);
		navbar.openQuickSwitcher();
		expect(coreOpen).toHaveBeenCalledTimes(1);
		opts.isEnabled.mockReturnValue(true);
		navbar.openQuickSwitcher();
		expect(opts.openSearch).toHaveBeenCalledTimes(1);
	});

	it("leaves the hotkey and command palette on the quick switcher", () => {
		const { app, switcher, coreOpen } = fakeApp({ withNavbarMethod: true });
		const opts = options();
		installMobileNavbarSearch(app, opts);
		switcher.onOpen();
		expect(coreOpen).toHaveBeenCalledTimes(1);
		expect(opts.openSearch).not.toHaveBeenCalled();
	});

	it("cleanup restores the original, or goes quiet under a later wrapper", () => {
		const { app, navbar, coreOpen } = fakeApp({ withNavbarMethod: true });
		const original = navbar.openQuickSwitcher;
		installMobileNavbarSearch(app, options())();
		expect(navbar.openQuickSwitcher).toBe(original);

		const opts = options();
		const cleanup = installMobileNavbarSearch(app, opts);
		const ours = navbar.openQuickSwitcher;
		const theirs = function (this: typeof navbar) {
			ours.call(this);
		};
		navbar.openQuickSwitcher = theirs;
		cleanup();
		expect(navbar.openQuickSwitcher).toBe(theirs);
		navbar.openQuickSwitcher();
		expect(opts.openSearch).not.toHaveBeenCalled();
		expect(coreOpen).toHaveBeenCalledTimes(1);
	});
});

describe("installMobileNavbarSearch on older Obsidian", () => {
	afterEach(() => {
		vi.useRealTimers();
		document.body.replaceChildren();
	});

	const tapButton = () => {
		const button = document.createElement("div");
		button.className = "mobile-navbar-action-quick-switcher";
		const icon = button.appendChild(document.createElement("span"));
		document.body.append(button);
		icon.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	};

	it("redirects one open right after a tap on the button, and nothing else", () => {
		vi.useFakeTimers();
		const { app, switcher, coreOpen } = fakeApp({ withNavbarMethod: false });
		const opts = options();
		const cleanup = installMobileNavbarSearch(app, opts);

		switcher.onOpen();
		expect(coreOpen).toHaveBeenCalledTimes(1);

		tapButton();
		vi.advanceTimersByTime(200);
		switcher.onOpen();
		expect(opts.openSearch).toHaveBeenCalledTimes(1);
		switcher.onOpen();
		expect(coreOpen).toHaveBeenCalledTimes(2);

		tapButton();
		vi.advanceTimersByTime(NAVBAR_TAP_WINDOW_MS);
		switcher.onOpen();
		expect(coreOpen).toHaveBeenCalledTimes(3);
		cleanup();
	});
});
