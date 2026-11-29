import { addIcon } from 'obsidian';

/** Custom icon id; registered through `addIcon` so every `setIcon` call can use it. */
export const DSH_ICON = 'dsh-whale';

const SHAPE = 'fill="currentColor" stroke="none"';

/**
 * Stylised whale (DeepSeek's mark), drawn inside a 100×100 box because that is
 * the view box Obsidian gives every registered icon. The eye is punched out with
 * the panel background so the silhouette stays single-colour at small sizes.
 */
export const WHALE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
  <circle ${SHAPE} cx="22" cy="8" r="2.2"/>
  <circle ${SHAPE} cx="32" cy="14" r="3.2"/>
  <circle ${SHAPE} cx="42" cy="7" r="2.4"/>
  <path ${SHAPE} d="M9 51C9 36 22 26 40 25C57 24 69 30 74 40L95 26C95 40 90 50 82 55C90 61 94 71 95 84C87 78 79 70 73 62C66 70 54 74 40 71C20 69 9 63 9 51Z"/>
  <path ${SHAPE} d="M34 70C38 79 47 85 56 84C49 78 44 73 42 68Z"/>
  <circle fill="var(--background-primary, #fff)" cx="25" cy="44" r="3.5"/>
</svg>`;

export function registerDshIcons(): void {
  addIcon(DSH_ICON, WHALE_SVG);
}
