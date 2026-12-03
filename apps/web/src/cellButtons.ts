import { makeStaticStyles, mergeClasses } from '@fluentui/react-components';

/**
 * Text buttons inside a table ("View diagram", "Refresh from Teams", "Copy to Site Data"...) are mostly drawn `subtle`, with no edge,
 * so in a row of data they read as more data (bug report "Buttons in views"). Every subtle or transparent button that has words on it
 * is tagged here, and inside a table cell the tag draws a faint outline. One rule for the whole app, so new tables get it too.
 * Icon-only buttons (the "..." menus, delete icons) keep their look: an icon already reads as a button.
 */
const CELL_BUTTON = 'vx-text-button';

type ButtonLikeState = { appearance?: string; iconOnly?: boolean; root: { className?: string } };

function tagTextButton(state: unknown) {
  const s = state as ButtonLikeState;
  if (!s?.root || s.iconOnly || (s.appearance !== 'subtle' && s.appearance !== 'transparent')) return;
  s.root.className = mergeClasses(s.root.className, CELL_BUTTON);
}

/** Passed to the outer FluentProvider (main.tsx); nested providers inherit it. */
export const cellButtonStyleHooks = {
  useButtonStyles_unstable: tagTextButton,
  useMenuButtonStyles_unstable: tagTextButton,
  useToggleButtonStyles_unstable: tagTextButton,
};

// An inset shadow, not a border: it takes no room, so nothing in the row moves, and the button's own hover styles don't remove it.
export const useCellButtonStyles = makeStaticStyles({
  [`:is(td, [role="cell"], [role="gridcell"]) .${CELL_BUTTON}`]: {
    boxShadow: 'inset 0 0 0 1px var(--colorNeutralStroke1)',
  },
  [`:is(td, [role="cell"], [role="gridcell"]) .${CELL_BUTTON}:hover`]: {
    boxShadow: 'inset 0 0 0 1px var(--colorNeutralStroke1Hover)',
  },
  [`:is(td, [role="cell"], [role="gridcell"]) .${CELL_BUTTON}:disabled`]: {
    boxShadow: 'inset 0 0 0 1px var(--colorNeutralStrokeDisabled)',
  },
});
