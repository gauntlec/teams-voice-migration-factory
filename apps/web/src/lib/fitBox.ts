/**
 * How tall a list's scroll box may be (DataTable's `stickyHeader` / `fitScreen`): from where it starts to the bottom of the page area,
 * so its column headings and sideways scrollbar are on screen.
 *
 * Once the box's top has scrolled up past the top of the page area it is exactly as tall as that area. Measured from its own top it
 * would grow by every pixel the page scrolls, pushing whatever is below it (the pager) down just as fast, so that could never be reached.
 */
export function fitBoxHeight(m: {
  /** the window's height */
  windowHeight: number;
  /** the box's top, relative to the window */
  boxTop: number;
  /** the page area that scrolls (relative to the window), and the space kept below its content; null when the window itself scrolls */
  area: { top: number; bottom: number; below: number } | null;
}): number {
  const bottom = m.area ? Math.min(m.windowHeight, m.area.bottom - m.area.below) : m.windowHeight;
  const top = Math.max(m.boxTop, m.area ? Math.max(0, m.area.top) : 0);
  return Math.max(220, Math.floor(bottom - top - 2));
}
