import { describe, expect, it } from "vitest";
import { computeIndicatorGeometry, sameGeometry } from "../../src/components/ui/slidingTabsGeometry";

const layout = (width: number, height: number, scrollLeft = 0, scrollTop = 0) => ({
	width,
	height,
	scrollLeft,
	scrollTop,
});

describe("computeIndicatorGeometry", () => {
	it("places the pill over the trigger relative to the list", () => {
		const list = { left: 16, top: 200, width: 370, height: 44 };
		const trigger = { left: 228, top: 204, width: 72, height: 34 };
		expect(computeIndicatorGeometry(list, trigger, layout(370, 44))).toEqual({
			left: 212,
			top: 4,
			width: 72,
			height: 34,
		});
	});

	it("adds the list's scroll offset, since the pill scrolls with the content", () => {
		const list = { left: 0, top: 0, width: 300, height: 40 };
		const trigger = { left: 50, top: 3, width: 60, height: 34 };
		expect(computeIndicatorGeometry(list, trigger, layout(300, 40, 120, 0))?.left).toBe(170);
	});

	it("undoes an ancestor scale transform (pane animating in) so the pill lands in layout px", () => {
		// Layout: list 370x44, trigger at x=212 w=72. Rendered at 0.9 scale mid-animation.
		const s = 0.9;
		const list = { left: 30, top: 100, width: 370 * s, height: 44 * s };
		const trigger = { left: 30 + 212 * s, top: 100 + 4 * s, width: 72 * s, height: 34 * s };
		const g = computeIndicatorGeometry(list, trigger, layout(370, 44));
		expect(g?.left).toBeCloseTo(212);
		expect(g?.top).toBeCloseTo(4);
		expect(g?.width).toBeCloseTo(72);
		expect(g?.height).toBeCloseTo(34);
	});

	it("treats a sub-pixel rect/offset mismatch as rounding, not scale", () => {
		const list = { left: 0, top: 0, width: 370.5, height: 44.25 };
		const trigger = { left: 300.25, top: 4.5, width: 40.5, height: 34 };
		expect(computeIndicatorGeometry(list, trigger, layout(371, 44))).toEqual({
			left: 300.25,
			top: 4.5,
			width: 40.5,
			height: 34,
		});
	});

	it("returns null until the trigger is laid out", () => {
		const list = { left: 0, top: 0, width: 300, height: 40 };
		expect(computeIndicatorGeometry(list, { left: 0, top: 0, width: 0, height: 0 }, layout(300, 40))).toBeNull();
		expect(
			computeIndicatorGeometry({ ...list, width: 0 }, { left: 0, top: 0, width: 40, height: 34 }, layout(0, 0)),
		).toBeNull();
	});
});

describe("sameGeometry", () => {
	const g = { left: 10, top: 2, width: 40, height: 34 };
	it("ignores float noise below a hundredth of a pixel", () => {
		expect(sameGeometry(g, { ...g, left: 10.004 })).toBe(true);
	});
	it("detects a real move or resize", () => {
		expect(sameGeometry(g, { ...g, left: 54 })).toBe(false);
		expect(sameGeometry(g, { ...g, width: 72 })).toBe(false);
	});
});
