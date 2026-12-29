// The space between two facts on one line ("main   3 files"). Design.md: no
// middle dots. An em space, because HTML folds ordinary spaces into one.
export const GAP = "\u2003";

/** For text written with the old separator: saved names, and what a machine
 *  with an older Klide sends. */
export const spaced = (text: string): string => text.split(" · ").join(GAP);
