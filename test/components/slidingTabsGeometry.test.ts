import { describe, expect, it } from "vitest";
import {
	computeIndicatorGeometry,
	cubicBezier,
	lerpGeometry,
	sameGeometry,
} from "../../src/components/ui/slidingTabsGeometry";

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

describe("lerpGeometry", () => {
	const from = { left: 0, top: 4, width: 40, height: 34 };
	const to = { left: 200, top: 4, width: 100, height: 34 };

	it("returns the endpoints at 0 and 1 and blends in between", () => {
		expect(lerpGeometry(from, to, 0)).toEqual(from);
		expect(lerpGeometry(from, to, 1)).toEqual(to);
		expect(lerpGeometry(from, to, 0.5)).toEqual({ left: 100, top: 4, width: 70, height: 34 });
	});
});

describe("cubicBezier", () => {
	it("is the identity for the linear curve", () => {
		const linear = cubicBezier(0, 0, 1, 1);
		for (const x of [0, 0.1, 0.25, 0.5, 0.9, 1]) expect(linear(x)).toBeCloseTo(x, 5);
	});

	it("pins the endpoints and clamps outside [0, 1]", () => {
		const ease = cubicBezier(0.32, 0.72, 0, 1);
		expect(ease(0)).toBe(0);
		expect(ease(1)).toBe(1);
		expect(ease(-0.5)).toBe(0);
		expect(ease(2)).toBe(1);
	});

	it("matches CSS ease (0.25, 0.1, 0.25, 1) at its midpoint", () => {
		// Reference value of CSS `ease` at 50% progress.
		expect(cubicBezier(0.25, 0.1, 0.25, 1)(0.5)).toBeCloseTo(0.8024, 3);
	});

	it("is monotonic for the glide curve, so the pill never backtracks", () => {
		const ease = cubicBezier(0.32, 0.72, 0, 1);
		let prev = 0;
		for (let i = 1; i <= 100; i++) {
			const y = ease(i / 100);
			expect(y).toBeGreaterThanOrEqual(prev);
			prev = y;
		}
	});
});
