# Klide brand guidelines

28 December 2026. This file covers the idea, names, logo, wording and artwork. [Design.md](Design.md) covers colour, type, shape and motion in the interface. Each rule lives in one of the two; other documents link here.

## The idea: stones in a river

The mark is six stones around open water: your agents, around your work. The water keeps moving and the stones hold still, which is how Klide should feel with several agents running.

Use the idea to decide, not to decorate. It gives Klide its colour (water), its artwork (stones and water) and its pace (slow, never bouncing). Don't write river metaphors in the interface.

## What Klide is

**One workspace for your coding agents.**

Use this line wherever Klide is described: README, GitHub, package metadata, the website. When there is room for more:

> Run Claude Code, Codex, OpenCode, Vibe, Hermes and Kit, the Klide agent, side by side on your Mac. See which one needs you, review the changes, and merge.

Say what Klide is before how it works. Don't headline "local-first": Klide also runs hosted models and remote machines. Explain what stays on the Mac where trust is discussed.

## Names

| Name | Use |
| --- | --- |
| **Klide** | The product. Always written this way in prose. |
| **Kit**, the **Klide agent** | Klide's own agent. See below. |
| `klide` | The command, in code type. |
| KLIDE | Only in the repository address. |
| KIDE | Never in public: screenshots, docs or releases. |

**Kit and Klide agent are a pair.** "Kit" is the name and "Klide agent" the role. Show both where a person meets the agent: Settings, pickers, empty states, tooltips, the first mention on a page. The role follows the name, quieter, after a gap. After that, and in sentences ("Kit is looking into it"), the name is enough. "Klide agent" never means any other agent. The words live in `src/agent/kit.ts`.

Kit wears the Klide mark and has no logo of its own. The otter is Kit's character for onboarding, docs and launches; it stays off working screens.

Klide and Kit are the only brand names. New features get plain names that say what they do.

## Logo

The mark is the ring of six stones. The wordmark is "Klide" in Inter SemiBold with normal spacing, independent of the interface font.

| File | Use |
| --- | --- |
| `docs/brand/assets/klide-mark-light.svg`, `-dark.svg` | The mark, for light and dark grounds |
| `docs/brand/assets/klide-lockup-light.svg`, `-dark.svg` | The mark with the wordmark |
| `src-tauri/icons/Klide.icon` | The app icon |
| `docs/brand/assets/archive-first-symbol.png` | The first symbol, retired in November 2026. Don't use it. |

- One ink: `#1C1C1C` on light, white on dark. No colour, gradient, outline or tile behind it.
- Keep one stone's width clear on every side.
- Smallest size: 16 px for the mark, 20 px high for the lockup. Below that the stones merge.
- Don't redraw, rotate, stretch or rearrange the stones.
- In artwork the stones may be real objects. The logo itself stays flat.

## Colour

Cerulean is the main theme: light-grey chrome, white content, charcoal ink, and water blue `#2596BE` only where something is highlighted. Its dark side, Cerulean Dark, keeps the same order: grey chrome, a black page, and a lighter water blue `#4FB4D8`. Public images use Cerulean. The other themes are choices for the person, not faces of the brand. Values and rules are in Design.md.

## Artwork

One place at a time, from the river up to the stars: stones and water, valleys and shores, clouds, then the moon and the edge of a planet. A door may open onto another sky. Each picture has one calm subject, a single light and a lot of dark. The set lives in `public/scenes` and is listed in `src/components/brandScenes.ts`.

- The six stones in water are the key picture. Use them where Klide shows only one: banners, the first setup step, the website.
- Welcome opens on Star trails until the person picks another picture or Shuffle. Setup uses only water. The phone's pairing page shows Signal.
- Portrait, 3:4. Keep the top and bottom fifth dark and plain enough for white text and the logo.
- No faces, animals, text, brands or recognisable landmarks. A single distant figure is fine for scale. Nature carries the mood, not a message.
- Pictures fade slowly into one another and drift a little. They hold still under reduced motion.
- The pictures are rendered or generated. Never present one as a photograph of a real place.
- No pixel art, dotted or drawn effects, stock gradients or glossy 3D.

**Checking a new picture:** look at it at full size. Reject repeated textures, impossible reflections and stray objects. Beside the others it should feel like the same photographer on another morning.

## Screenshots

Show real screens, in Cerulean, with a demo project and believable tasks. No test conversations, private names or "KIDE". Say when data is sample data.

## Voice

Direct, calm and specific. Lead with what happened or what the person can do next.

- "Review changes."
- "Needs your approval."
- When something fails, say what failed and offer the next step.

Don't claim universal model support, or that every workflow stays on the Mac. No superlatives, invented performance numbers or vague AI promises.
