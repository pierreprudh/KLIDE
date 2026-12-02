// The Welcome film's landscapes and the order setting's vocabulary. Kept out of
// pixelNatureEngine.ts (70 kB) so settingsStore can validate a stored order
// without pulling the renderer onto first paint; the engine loads with the film.

export type PixelNatureSceneId = "dawn" | "forest" | "lake" | "deep" | "meadow" | "pagoda" | "fuji" | "moonsea" | "karst";
export type PixelNatureOrder = "shuffle" | "fixed" | PixelNatureSceneId;

/** The landscapes, in authored order, with the words Settings shows. */
export const PIXEL_NATURE_SCENES: ReadonlyArray<{ id: PixelNatureSceneId; label: string }> = [
  { id: "dawn", label: "Dawn" },
  { id: "forest", label: "Forest" },
  { id: "lake", label: "Lake" },
  { id: "deep", label: "Under the surface" },
  { id: "meadow", label: "Meadow" },
  { id: "pagoda", label: "Autumn temple" },
  { id: "fuji", label: "Fuji at dawn" },
  { id: "moonsea", label: "Moonsea" },
  { id: "karst", label: "Karst valley" },
];

export function isPixelNatureOrder(v: unknown): v is PixelNatureOrder {
  return v === "shuffle" || v === "fixed" || PIXEL_NATURE_SCENES.some((s) => s.id === v);
}
