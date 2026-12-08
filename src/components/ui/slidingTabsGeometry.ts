/** Indicator geometry (CSS px) in the tab list's own layout coordinates. */
export interface IndicatorGeometry {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface Box {
	left: number;
	top: number;
	width: number;
	height: number;
}

/**
 * Where the sliding pill must sit to cover `trigger`, given both elements' viewport rects.
 *
 * The pill is absolutely positioned inside the list, so its coordinates are the list's
 * *layout* px, not the viewport px `getBoundingClientRect` reports. The two differ whenever
 * an ancestor is transformed: Obsidian's mobile settings slide/scale the pane in, and a
 * measure taken mid-animation used to leave the pill stuck at a shrunken, shifted spot (no
 * layout size changes afterwards, so the ResizeObserver never corrected it). Dividing by the
 * list's own rect-to-layout ratio undoes any ancestor scale; a pure translate cancels out in
 * the subtraction. Scroll offsets are added back because the pill scrolls with the content.
 */
export function computeIndicatorGeometry(
	list: Box,
	trigger: Box,
	listLayout: { width: number; height: number; scrollLeft: number; scrollTop: number },
): IndicatorGeometry | null {
	if (trigger.width === 0 || list.width === 0) return null; // not laid out yet
	// offsetWidth/offsetHeight are rounded to whole px, so a sub-pixel difference is
	// rounding, not a transform; treating it as scale would drift the pill by up to ~0.5px.
	const ratio = (rect: number, layout: number) => (layout > 0 && Math.abs(rect - layout) >= 1 ? rect / layout : 1);
	const scaleX = ratio(list.width, listLayout.width);
	const scaleY = list.height > 0 ? ratio(list.height, listLayout.height) : scaleX;
	return {
		left: (trigger.left - list.left) / scaleX + listLayout.scrollLeft,
		top: (trigger.top - list.top) / scaleY + listLayout.scrollTop,
		width: trigger.width / scaleX,
		height: trigger.height / scaleY,
	};
}

/** True when two geometries are equal to within a hundredth of a pixel. */
export function sameGeometry(a: IndicatorGeometry, b: IndicatorGeometry): boolean {
	const eq = (x: number, y: number) => Math.abs(x - y) < 0.01;
	return eq(a.left, b.left) && eq(a.top, b.top) && eq(a.width, b.width) && eq(a.height, b.height);
}

/** Linear interpolation between two geometries; `p` 0 gives `from`, 1 gives `to`. */
export function lerpGeometry(from: IndicatorGeometry, to: IndicatorGeometry, p: number): IndicatorGeometry {
	const mix = (a: number, b: number) => a + (b - a) * p;
	return {
		left: mix(from.left, to.left),
		top: mix(from.top, to.top),
		width: mix(from.width, to.width),
		height: mix(from.height, to.height),
	};
}

/**
 * The CSS `cubic-bezier(x1, y1, x2, y2)` timing function as a JS easing, so a
 * frame-driven animation can follow the same curve as a CSS transition beside it.
 * Solves x(t) = progress by Newton's method with a bisection fallback.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (progress: number) => number {
	const coord = (a: number, b: number, t: number) => ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
	const slopeX = (t: number) => 3 * (1 - 3 * x2 + 3 * x1) * t * t + 2 * (3 * x2 - 6 * x1) * t + 3 * x1;
	return (progress) => {
		if (progress <= 0) return 0;
		if (progress >= 1) return 1;
		let t = progress;
		for (let i = 0; i < 8; i++) {
			const err = coord(x1, x2, t) - progress;
			if (Math.abs(err) < 1e-6) return coord(y1, y2, t);
			const slope = slopeX(t);
			if (Math.abs(slope) < 1e-6) break;
			t -= err / slope;
		}
		let lo = 0;
		let hi = 1;
		t = progress;
		for (let i = 0; i < 40; i++) {
			const x = coord(x1, x2, t);
			if (Math.abs(x - progress) < 1e-6) break;
			if (x < progress) lo = t;
			else hi = t;
			t = (lo + hi) / 2;
		}
		return coord(y1, y2, t);
	};
}
