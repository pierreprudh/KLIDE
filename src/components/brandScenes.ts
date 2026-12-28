/** The pictures beside Welcome and setup: quiet places, one calm subject, low
 *  light, and dark enough at the top and bottom for white text.
 *
 *  A scene is one row here plus two files in public/scenes: `<id>.webp`
 *  (portrait 3:4, up to 1500 px wide) and `<id>-thumb.webp` (360 × 240, for
 *  Settings). `night` names the picture dark themes show instead. */
export type BrandScene = { id: string; label: string; night?: string };

// From the river up to the stars.
export const BRAND_SCENES = [
  { id: "stones", label: "Stones", night: "stones-night" },
  { id: "blue-hour", label: "Blue hour" },
  { id: "swell", label: "Swell" },
  { id: "rain", label: "Rain" },
  { id: "garden", label: "Garden" },
  { id: "river", label: "River" },
  { id: "delta", label: "Delta" },
  { id: "shoreline", label: "Shoreline" },
  { id: "tide", label: "Tide" },
  { id: "village", label: "Village" },
  { id: "lights", label: "Lights" },
  { id: "night-wood", label: "Night wood" },
  { id: "horizon", label: "Horizon" },
  { id: "beacon", label: "Beacon" },
  { id: "clouds", label: "Clouds" },
  { id: "last-light", label: "Last light" },
  { id: "meteors", label: "Meteors" },
  { id: "star-trails", label: "Star trails" },
  { id: "comet", label: "Comet" },
  { id: "moon", label: "Moon" },
  { id: "crescent", label: "Crescent" },
  { id: "orbit", label: "Orbit" },
] as const satisfies readonly BrandScene[];

export type BrandSceneId = (typeof BRAND_SCENES)[number]["id"];
/** Welcome's setting: a new order each launch, or one scene kept. */
export type WelcomeScene = "shuffle" | BrandSceneId;

export const isWelcomeScene = (value: unknown): value is WelcomeScene =>
  value === "shuffle" || BRAND_SCENES.some((scene) => scene.id === value);

export function sceneSrc(id: BrandSceneId, dark: boolean, thumb = false) {
  const scene: BrandScene = BRAND_SCENES.find((item) => item.id === id)!;
  return `/scenes/${(dark && scene.night) || id}${thumb ? "-thumb" : ""}.webp`;
}

export function dealScenes(random = Math.random): BrandSceneId[] {
  const deck = BRAND_SCENES.map((scene) => scene.id);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
