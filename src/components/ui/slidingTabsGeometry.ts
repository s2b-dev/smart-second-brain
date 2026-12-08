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
