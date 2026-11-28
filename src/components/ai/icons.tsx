import { useState } from "react";
import type { ReactElement } from "react";
import type { ProviderId } from "../../agent/types";
import { providerBrand, type ProviderBrand } from "../../agent/providerCatalog";

/** What a mark hangs on. A registry row names its `brand`; every table in
 *  this file is keyed by that, so two providers may share one mark and a
 *  maker that is not a Provider (Google's Gemini star, worn by Gemma models on
 *  a local runtime) can have one too. The drawing stays hand-made here; the
 *  registry only says which key a provider wears. */
export type BrandKey = ProviderBrand | "gemini";

/**
 * The one `<img>` every brand mark is drawn with.
 *
 * A mark is a network resource, and a network resource can fail to arrive:
 * a dev server that died under a still-open window, a custom protocol that
 * drops a request in a burst. WebKit answers a failed image with a hollow 1px
 * box, which is how the Focus rail grew empty squares where model marks
 * belong — the rows already on screen had their logo, and the ones revealed by
 * "More" asked for theirs too late and got the placeholder instead.
 *
 * A mark that cannot load has nothing to say, so it says nothing: the row
 * reads as unbranded, exactly like a model with no mark of its own. That is
 * the same absence the rail already knows how to draw, and it is never a
 * shape the eye has to decode.
 */
export function BrandImage({
  src,
  size,
  className,
}: {
  src: string;
  size: number;
  /** Theme behaviour for the mark — see the `*-logo-img` rules in tokens.css. */
  className?: string;
}) {
  // Remembered as the failing src rather than a boolean, so a component that
  // swaps marks starts each new one hopeful instead of inheriting the last
  // one's failure.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) return null;

  return (
    <img
      className={className}
      src={src}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      onError={() => setFailedSrc(src)}
      style={{ width: size, height: size, objectFit: "contain", flexShrink: 0 }}
    />
  );
}

/**
 * A mark supplied as a light/dark pair. Both variants are stacked in one grid
 * cell and the theme rules in tokens.css decide which one shows — four
 * surfaces used to spell that wrapper out by hand, each with its own copy of
 * the two `<img>`s.
 */
export function TwoToneMark({
  light,
  dark,
  size,
}: {
  light: string;
  dark: string;
  size: number;
}) {
  return (
    <span
      className="opencode-logo"
      aria-hidden="true"
      style={{ width: size, height: size, flexShrink: 0 }}
    >
      <BrandImage className="opencode-logo-light" src={light} size={size} />
      <BrandImage className="opencode-logo-dark" src={dark} size={size} />
    </span>
  );
}

/**
 * Klide's own mark — the app icon, the honest brand for anything this app ran
 * itself: a Klide-harness response, the Focus start stage, a saved thread with
 * no provider recorded. It lives here because this file owns every brand mark,
 * and it exists because four surfaces used to type the letter K by hand — the
 * app has a logo, so nothing should be spelling its initial.
 */
export function KlideMark({ size = 13 }: { size?: number }) {
  // Ink on light themes, paper on dark — the same two fills as the app icon
  // (`Klide Logo.icon`), switched by the theme rules TwoToneMark already uses.
  return <TwoToneMark light="/klide-logo-light.svg" dark="/klide-logo-dark.svg" size={size} />;
}

// Official OpenRouter glyph (openrouter.ai/brand, 2026 identity): the ring
// and the routed tail, one path. The 1024×730 art is scaled to the 24-box by
// width and centred vertically.
const OPENROUTER_PATH =
  "M18.654 3.445C21.463 3.445 23.741 5.742 23.741 8.575C23.741 11.409 21.463 13.705 18.654 13.705L23.7 18.794C24.341 19.44 23.887 20.545 22.981 20.545H8.479C3.796 20.545 0 16.717 0 11.995C0 7.273 3.796 3.445 8.479 3.445L18.654 3.445ZM8.479 6.865C5.669 6.865 3.392 9.162 3.392 11.995C3.392 14.829 5.669 17.125 8.479 17.125C11.289 17.125 13.566 14.829 13.566 11.995C13.566 9.162 11.289 6.865 8.479 6.865Z";

export const BRAND_LOGO_PATHS: Partial<Record<BrandKey, string>> = {
  ollama:
    "M16.361 10.26a.894.894 0 0 0-.558.47l-.072.148.001.207c0 .193.004.217.059.353.076.193.152.312.291.448.24.238.51.3.872.205a.86.86 0 0 0 .517-.436.752.752 0 0 0 .08-.498c-.064-.453-.33-.782-.724-.897a1.06 1.06 0 0 0-.466 0zm-9.203.005c-.305.096-.533.32-.65.639a1.187 1.187 0 0 0-.06.52c.057.309.31.59.598.667.362.095.632.033.872-.205.14-.136.215-.255.291-.448.055-.136.059-.16.059-.353l.001-.207-.072-.148a.894.894 0 0 0-.565-.472 1.02 1.02 0 0 0-.474.007ZM12 11.13c-.131.071-.223.25-.195.383.031.143.157.288.353.407.105.063.112.072.117.136.004.038-.01.146-.029.243-.02.094-.036.194-.036.222.002.074.07.195.143.253.064.052.076.054.255.059.164.005.198.001.264-.03.169-.082.212-.234.15-.525-.052-.243-.042-.28.087-.355.137-.08.281-.219.324-.314a.365.365 0 0 0-.175-.48.394.394 0 0 0-.181-.033c-.126 0-.207.03-.355.124l-.085.053-.053-.032c-.219-.13-.259-.145-.391-.143a.396.396 0 0 0-.193.032zm.39-2.195c-.373.036-.475.05-.654.086-.291.06-.68.195-.951.328-.94.46-1.589 1.226-1.787 2.114-.04.176-.045.234-.045.53 0 .294.005.357.043.524.264 1.16 1.332 2.017 2.714 2.173.3.033 1.596.033 1.896 0 1.11-.125 2.064-.727 2.493-1.571.114-.226.169-.372.22-.602.039-.167.044-.23.044-.523 0-.297-.005-.355-.045-.531-.288-1.29-1.539-2.304-3.072-2.497a6.873 6.873 0 0 0-.855-.031zm.645.937a3.283 3.283 0 0 1 1.44.514c.223.148.537.458.671.662.166.251.26.508.303.82.02.143.01.251-.043.482-.08.345-.332.705-.672.957a3.115 3.115 0 0 1-.689.348c-.382.122-.632.144-1.525.138-.582-.006-.686-.01-.853-.042-.57-.107-1.022-.334-1.35-.68-.264-.28-.385-.535-.45-.946-.03-.192.025-.509.137-.776.136-.326.488-.73.836-.963.403-.269.934-.46 1.422-.512.187-.02.586-.02.773-.002z",
  openai:
    "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
  anthropic:
    "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  mistral:
    "M17.143 3.429v3.428h-3.429v3.429h-3.428V6.857H6.857V3.43H3.43v13.714H0v3.428h10.286v-3.428H6.857v-3.429h3.429v3.429h3.429v-3.429h3.428v3.429h-3.428v3.428H24v-3.428h-3.43V3.429z",
  // xAI's real mark: the X's long backslash stroke, its "/" broken into an upper-right
  // blade and a lower-left one, plus the slant-topped "I" pillar. Traced from
  // the official art (four convex quads, so straight lines all the way) and
  // fitted to the 24-box by height, centred horizontally. It replaces the
  // placeholder two-stroke cross that used to stand in for it.
  xai: "M1.06 7.74 6.13 7.74 17.53 24 12.46 24ZM18.8 7.73 22.94 1.81 22.54 24 19.22 24ZM17.88 0 22.94 0 12.49 14.94 9.93 11.34ZM6.13 16.78 8.65 20.4 6.13 24 1.06 24Z",
  openrouter: OPENROUTER_PATH,
};

// The one brand-colour table, keyed by brand. `mark` tints the logo itself;
// `chart` is the hue a brand wears in Stats and the balance donuts — its
// logo's own colour, so a bar reads as the provider whose mark sits beside it.
// A monochrome logo (OpenAI, Ollama, xAI, OpenCode…) has no hue to
// lend and falls to the neutral ramp there. Mission Control once kept a
// near-duplicate (`PROVIDER_ACCENT`) and Stats a second chart table
// (`PROVIDER_BRAND_COLOR`); a row's accent depended on which surface drew it.
// Claude Code and Codex are distinct *products*, not just the Anthropic /
// OpenAI providers — they wear their own marks (see PROVIDER_LOGO_IMAGE).
type ModelColorBrand = "qwen" | "llama" | "kimi" | "minimax" | "sakana" | "huggingface";
const BRAND_COLOR: Partial<Record<BrandKey | ModelColorBrand, { mark?: string; chart?: string }>> = {
  anthropic: { mark: "#D97757", chart: "#D97757" },
  "claude-code": { mark: "#D97757", chart: "#D97757" },
  openai: { mark: "var(--fg-strong)" },
  // The cloud's lilac→blue gradient, taken at its middle.
  codex: { mark: "#6474FF", chart: "#6474FF" },
  opencode: { mark: "var(--fg-strong)" },
  xai: { mark: "var(--fg-strong)" },
  // The amber between the pixel M's yellow and red — its red end sits too
  // close to Anthropic's clay for two neighbouring bars.
  mistral: { chart: "#F5A524" },
  // Vibe is Mistral's CLI — it wears the Mistral amber and the pixel M.
  vibe: { mark: "#F5A524", chart: "#F5A524" },
  gemini: { chart: "#3186FF" },
  // Antigravity is Google's agent — it shares Gemini's blue.
  antigravity: { chart: "#3186FF" },
  // Grape — the glyph colour from openrouter.ai/brand.
  openrouter: { mark: "#7624F4", chart: "#7624F4" },
  deepseek: { mark: "#4D6BFE", chart: "#4D6BFE" },
  omp: { mark: "#7C6BAE", chart: "#7C6BAE" },
  // Model-only makers use the hues of the logo assets shipped in /public.
  qwen: { chart: "#082DFF" },
  llama: { chart: "#0081FB" },
  kimi: { chart: "#1783FF" },
  minimax: { chart: "#F44454" },
  sakana: { chart: "#E10600" },
  huggingface: { chart: "#FFD21E" },
};

function brandColor(id: string): { mark?: string; chart?: string } | undefined {
  return BRAND_COLOR[providerBrand(id) as BrandKey | ModelColorBrand];
}

/** A provider's brand colour, or `undefined` for one with no mark of its own. */
export function providerBrandColor(id: ProviderId | BrandKey): string | undefined {
  return brandColor(id)?.mark;
}

/** The chart-ramp step a provider's brand wears (Stats, balance donuts), or
 *  `undefined` for a brand with no hue of its own. Accepts a run source too,
 *  since a delegate is both a source and a Provider. */
export function providerChartColor(id: string): string | undefined {
  return brandColor(id)?.chart;
}

const PROVIDER_LOGO_IMAGE: Partial<Record<BrandKey, string>> = {
  ollama: "/ollama-logo.png",
  gemini: "/gemini-logo.png",
  mistral: "/mistral-logo.png",
  deepseek: "/deepseek-logo.png",
  amp: "/amp-logo.svg",
  cursor: "/cursor-logo.svg",
  factory: "/factory-logo.svg",
  // Primer Octicons copilot-24 (MIT, GitHub) — a black mark, inverted on dark.
  copilot: "/copilot-logo.svg",
  "claude-code": "/claude-code-logo.png",
  codex: "/codex-logo.png",
  vibe: "/mistral-logo.png",
  // Antigravity's own arch, from antigravity.google/favicon.svg with the
  // favicon's round backdrop removed — the gradient is the brand, never inverted.
  antigravity: "/providers/antigravity.svg",
  // The hugging face in its own yellow (the mark its models wear, cropped
  // to its edge so it reads at the size of its neighbours).
  huggingface: "/providers/huggingface.png",
  // The hosted APIs added in one batch: black marks from
  // @lobehub/icons-static-svg 1.99.0 (MIT) — the set the provider list was
  // designed against — and Prime Intellect's own (via models.dev, MIT).
  // Files, not inline paths, so they stay out of the entry chunk.
  "google-vertex": "/providers/google-vertex.svg",
  "amazon-bedrock": "/providers/amazon-bedrock.svg",
  azure: "/providers/azure.svg",
  groq: "/providers/groq.svg",
  cerebras: "/providers/cerebras.svg",
  fireworks: "/providers/fireworks.svg",
  vercel: "/providers/vercel.svg",
  "cloudflare-ai-gateway": "/providers/cloudflare-ai-gateway.svg",
  moonshot: "/providers/moonshot.svg",
  kimi: "/providers/kimi.svg",
  // The same mark MiniMax models already wear.
  minimax: "/minimax-logo.png",
  zai: "/providers/zai.svg",
  "xiaomi-mimo": "/providers/xiaomi-mimo.svg",
  prime: "/providers/prime.svg",
};

// How each image mark reacts to theme:
// - "provider-logo-img" (default): dark mark, inverted to white on dark themes.
// - "color-logo-img": inherently colored, never inverted (keeps brand color).
// - "white-logo-img": white mark, inverted to dark on light themes.
const PROVIDER_LOGO_IMAGE_CLASS: Partial<Record<BrandKey, string>> = {
  "claude-code": "color-logo-img",
  // A lilac→blue cloud with a white prompt glyph — keeps its colour.
  codex: "color-logo-img",
  // DeepSeek's whale is brand blue on transparent — inverting it would turn it
  // into an unreadable yellow.
  deepseek: "color-logo-img",
  amp: "color-logo-img",
  cursor: "color-logo-img",
  factory: "color-logo-img",
  // Gemini's 2025 star carries its own red→blue→green gradient.
  gemini: "color-logo-img",
  // Mistral's pixel M is a yellow→red gradient; inverting it would ruin it.
  mistral: "color-logo-img",
  vibe: "color-logo-img",
  antigravity: "color-logo-img",
  huggingface: "color-logo-img",
  minimax: "color-logo-img",
  // Cloudflare's orange cloud (the two-tone mark, via SVG Repo).
  "cloudflare-ai-gateway": "color-logo-img",
  // Azure's blue gradient A (LobeHub `azure-color`).
  azure: "color-logo-img",
};

/** The mark for a Provider id or a bare brand key. A registry row's `brand`
 *  picks the drawing; `auto`, `custom:*` and `cli:*` have marks of their own. */
export function ProviderLogo({ id, size = 14 }: { id: ProviderId | BrandKey; size?: number }) {
  const brand = providerBrand(id) as BrandKey | "auto";
  if (brand === "hermes") {
    return <TwoToneMark light="/hermes-logo.png" dark="/hermes-logo-dark.png" size={size} />;
  }
  if (brand === "opencode") {
    return (
      <TwoToneMark
        light="/opencode-logo-light.svg"
        dark="/opencode-logo-dark.svg"
        size={size}
      />
    );
  }

  const image = PROVIDER_LOGO_IMAGE[brand as BrandKey];
  if (image) {
    return (
      <BrandImage
        className={PROVIDER_LOGO_IMAGE_CLASS[brand as BrandKey] ?? "provider-logo-img"}
        src={image}
        size={size}
      />
    );
  }

  const color = providerBrandColor(id) ?? "currentColor";
  const base = {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    "aria-hidden": true as const,
    style: { flexShrink: 0, color },
  };
  const path = BRAND_LOGO_PATHS[brand as BrandKey];
  if (path) {
    return (
      <svg {...base} fill="currentColor">
        <path d={path} />
      </svg>
    );
  }
  const line = {
    ...base,
    fill: "none",
    stroke: "currentColor",
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  // Self-hosted (custom:*) endpoints — a server-rack glyph with status LEDs,
  // so "bring your own datacenter" reads at a glance instead of a bare dot.
  if (id.startsWith("custom:")) {
    return (
      <svg {...line} strokeWidth="1.7">
        <rect x="3" y="4" width="18" height="7" rx="2" />
        <rect x="3" y="13" width="18" height="7" rx="2" />
        <path d="M7 7.5h0M7 16.5h0" strokeWidth="2.4" />
      </svg>
    );
  }
  if (id.startsWith("cli:")) {
    return (
      <svg {...line} strokeWidth="1.8">
        <rect x="3" y="4" width="18" height="16" rx="3" />
        <path d="M7 9l3 3-3 3M12 15h5" />
      </svg>
    );
  }
  switch (brand) {
    case "auto":
      // The router: three lanes meeting one road. Hand-drawn like the other
      // provider marks, in currentColor so it themes with the row.
      return (
        <svg {...line} strokeWidth="1.7">
          <path d="M4 6h5l5 6-5 6H4M4 12h5" />
          <path d="M14 12h6M17 9l3 3-3 3" />
        </svg>
      );
    case "llamacpp":
      // Llama project's mark from llama.app, rendered in the theme foreground.
      return (
        <svg {...base} viewBox="0 0 600 600" fill="currentColor">
          <path d="M600 392L504.249 558L504.137 557.929C487.252 584.069 458.193 600 426.864 600H120L240 392H600Z" />
          <path d="M240 392H0L199.602 46.0254C216.032 17.5463 246.411 0 279.29 0H466.154L240 392Z" />
        </svg>
      );
    case "mlx":
      // MLX wordmark: bold "ML" in the foreground color + a muted-gray "X",
      // matching Apple's mark. Rendered as a transparent SVG (no baked
      // black/white tile) so it themes cleanly at any size.
      return (
        <svg {...base} fill="none">
          <text
            x="12"
            y="16"
            textAnchor="middle"
            fontFamily="'Atkinson Hyperlegible', system-ui, sans-serif"
            fontSize="9"
            fontWeight="800"
            letterSpacing="-0.4"
          >
            <tspan fill="currentColor">ML</tspan>
            <tspan fill="#8a8a8a">X</tspan>
          </text>
        </svg>
      );
    case "lmstudio":
      return (
        <svg {...line} strokeWidth="1.6">
          <rect x="3" y="3" width="18" height="18" rx="5" />
          <path d="M9 8v8M15 8v8" />
        </svg>
      );
    case "omp":
      // Oh My Pi's "Pi" mark (a blocky P + i dot). The source art is solid
      // white, so render it with currentColor (tinted by PROVIDER_LOGO_COLOR)
      // instead of a fixed fill — that way it survives Klide's light themes.
      return (
        <svg {...base} viewBox="0 0 800 800" fill="currentColor">
          <path
            fillRule="evenodd"
            d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
          />
          <path d="M517.36 400 H634.72 V634.72 H517.36 Z" />
        </svg>
      );
    default:
      return (
        <svg {...base} fill="currentColor">
          <circle cx="12" cy="12" r="4" />
        </svg>
      );
  }
}

export function SendIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5" />
      <path d="M6 11l6-6 6 6" />
    </svg>
  );
}

export function NewChatIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </svg>
  );
}

export function HistoryIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </svg>
  );
}

export function DuplicateIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2" />
    </svg>
  );
}

export function CloseIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

export function ChevronDown() {
  return (
    <svg
      width="9"
      height="9"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--fg-dim)" }}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

export function CheckIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="var(--accent)"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6L9 17l-5-5" />
    </svg>
  );
}

export function AssistantPlaceholderLoader() {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", height: 22 }}>
      <DotGridLoader size={18} color="var(--fg-dim)" label="Assistant is working" />
    </span>
  );
}

// Orbit loader — shared by TTFT waiting and tool execution, so the panel has
// one visual language for "working".
export function DotGridLoader({
  size = 18,
  color = "var(--accent)",
  label = "Working",
}: {
  size?: number;
  color?: string;
  label?: string;
}) {
  const dot = Math.max(2, Math.round(size / 5.2));
  return (
    <span
      aria-label={label}
      style={{
        position: "relative",
        display: "inline-block",
        width: size,
        height: size,
        flexShrink: 0,
        color,
        animation: "klide-orbit-loader 1.8s cubic-bezier(0.45, 0, 0.55, 1) infinite",
        verticalAlign: "middle",
        transformOrigin: "50% 50%",
      }}
    >
      {[
        { top: 1, left: "50%", transform: "translateX(-50%)" },
        { top: "50%", right: 1, transform: "translateY(-50%)" },
        { bottom: 1, left: "50%", transform: "translateX(-50%)" },
        { top: "50%", left: 1, transform: "translateY(-50%)" },
      ].map((pos, i) => (
        <span
          key={i}
          style={{
            position: "absolute",
            ...pos,
            width: dot,
            height: dot,
            borderRadius: "50%",
            color: "currentColor",
            transformOrigin: "50% 50%",
          }}
        >
          <span
            aria-hidden
            style={{
              position: "absolute",
              inset: 0,
              borderRadius: "50%",
              background: "currentColor",
              animation: "klide-orbit-dot-morph 1.8s ease-in-out infinite",
              animationDelay: `${i * -0.45}s`,
            }}
          />
        </span>
      ))}
    </span>
  );
}


// Per-tool glyphs for the agent tool rows. 12px quiet stroke icons keyed by
// the Rust registry's tool names; unknown tools fall back to a wrench.
const TOOL_ICON_PATHS: Record<string, ReactElement> = {
  read_file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </>
  ),
  create_file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6M12 12v6M9 15h6" />
    </>
  ),
  write_file: (
    <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z" />
  ),
  list_dir: (
    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
  ),
  glob: (
    <path d="M12 5v14M5.4 8.5l13.2 7M18.6 8.5l-13.2 7" />
  ),
  grep: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  get_git_status: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v3a3 3 0 0 0 3 3h6" />
    </>
  ),
  get_git_diff: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M6 9v3a3 3 0 0 0 3 3h6" />
    </>
  ),
  web_search: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18" />
    </>
  ),
  web_fetch: (
    <>
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" />
      <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" />
    </>
  ),
  search_conversations: (
    <>
      <path d="M13.5 18H6l-4 3V6a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v4" />
      <circle cx="17" cy="15" r="4" />
      <path d="m20 18 2 2" />
    </>
  ),
  get_todo_list: (
    <>
      <path d="M9 6h12M9 12h12M9 18h12" />
      <path d="m3.5 5.5 1 1 2-2M3.5 11.5l1 1 2-2M3.5 17.5l1 1 2-2" />
    </>
  ),
  update_todo_list: (
    <>
      <path d="M9 6h12M9 12h12M9 18h12" />
      <path d="m3.5 5.5 1 1 2-2M3.5 11.5l1 1 2-2M3.5 17.5l1 1 2-2" />
    </>
  ),
  // The two halves of a background shell: a terminal with a caret for reading
  // what it has printed, a stop square for ending it.
  read_command_output: (
    <>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m6 9 3 3-3 3M13 15h5" />
    </>
  ),
  kill_command: (
    <>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <rect x="9" y="10" width="6" height="5" rx="1" />
    </>
  ),
  clean_context: (
    <>
      <path d="m19 11-8-8-8 8 8 8z" />
      <path d="m5 13 6 6M2 21h20" />
    </>
  ),
  create_skill: (
    <path d="M12 3l1.9 5.6L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.4z" />
  ),
};

// Starting and reading a command use the same terminal mark.
TOOL_ICON_PATHS.run_command = TOOL_ICON_PATHS.read_command_output;

// The connector tools draw the Settings plug, so a call reads as "through a
// connector" at a glance. A call to GitHub itself wears GitHub's mark instead
// (`ConnectorMark` in linkMark.tsx) — this is the one for everything else.
const CONNECTOR_PLUG = (
  <>
    <path d="M9 3v5" />
    <path d="M15 3v5" />
    <path d="M6 8h12v2.5a6 6 0 0 1-12 0V8Z" />
    <path d="M12 16.5V21" />
  </>
);
TOOL_ICON_PATHS.connector_call = CONNECTOR_PLUG;
TOOL_ICON_PATHS.connector_tools = CONNECTOR_PLUG;
// The eyes for a blind model (Rust `agent::sight`): the step another model
// took to read a photo on this model's behalf.
TOOL_ICON_PATHS.look_at_image = (
  <>
    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" />
    <circle cx="12" cy="12" r="3" />
  </>
);

const TOOL_ICON_FALLBACK = (
  <path d="M14.7 6.3a4.5 4.5 0 0 0-6 6L3 18l3 3 5.7-5.7a4.5 4.5 0 0 0 6-6l-2.8 2.8-2.5-.5-.5-2.5z" />
);

export function ToolIcon({ name, size = 12 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      {TOOL_ICON_PATHS[name] ?? TOOL_ICON_FALLBACK}
    </svg>
  );
}

/** Race mark — a pane split into two columns: two agents side by side on the
 *  same task. Inline SVG so it renders crisply and matches the stroke-icon
 *  family used across Mission Control. Lives here (not in MissionControl) so
 *  the board's loading skeleton can draw the same mark without importing the
 *  board module back. */
export function RaceMark({ size = 11 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M12 4v16" />
    </svg>
  );
}
