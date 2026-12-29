import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  makerMark, conversationMark, modelIdentity, modelBrandColor } from "./modelIdentity";
import type { ProviderId } from "./agent/types";

/** What a mark actually draws, as markup — the only way to tell a mark that
 *  wears the CLI from one that wears the maker, since both arrive as one node. */
function drawn(model: string | null, provider: ProviderId, size: number): string {
  const mark = conversationMark(model, provider, size);
  if (!mark) throw new Error("no mark");
  return renderToStaticMarkup(mark.node);
}

const OPENCODE_MARK = "opencode-logo-light.svg";

describe("modelIdentity", () => {
  it.each([
    ["mlx-community/Qwen3-30B", "Qwen"],
    ["openrouter/deepseek/deepseek-v4", "DeepSeek"],
    ["claude-sonnet-4-6", "Anthropic"],
    ["openai/gpt-5.6", "OpenAI"],
    ["gemma-3-27b", "Google"],
    ["grok-4", "xAI"],
    ["moonshot/kimi-k2", "Kimi"],
    ["z-ai/glm-5", "Z.AI"],
    // Delegate CLIs namespace their catalogue `<route>/<model>`, so the maker
    // sits behind a prefix that is not the maker (OpenCode's own gateway).
    ["opencode-go/kimi-k3", "Kimi"],
    ["opencode-go/glm-5.2", "Z.AI"],
    ["opencode-go/gpt-5.6-luna", "OpenAI"],
    ["opencode-go/grok-4.5", "xAI"],
    ["opencode-go/minimax-m3", "MiniMax"],
    ["opencode/deepseek-v4-flash-free", "DeepSeek"],
  ])("recognizes %s as %s", (model, maker) => {
    expect(modelIdentity(model)?.name).toBe(maker);
  });

  // A gateway id names the maker in its vendor segment, and the model half can
  // say nothing at all — which is how these drew no mark before.
  it.each([
    ["openai/chatgpt-4o-latest", "OpenAI"],
    ["anthropic/claude-next", "Anthropic"],
    ["google/palm-2", "Google"],
    ["mistralai/pixtral-large", "Mistral AI"],
    ["meta-llama/maverick-17b", "Llama"],
    ["qwen/qwq-32b", "Qwen"],
    ["moonshotai/moonlight-16b", "Kimi"],
    ["x-ai/sherlock-alpha", "xAI"],
    // OpenRouter's variant prefix rides in front of the vendor.
    ["~deepseek/deepseek-v4-flash-latest", "DeepSeek"],
    // The model half names no maker at all here, so the vendor carries it.
    ["sakana/fugu-ultra", "Sakana AI"],
  ])("reads the maker from the vendor segment of %s", (model, maker) => {
    expect(modelIdentity(model)?.name).toBe(maker);
  });

  // The model half is the more specific evidence, so it outranks the vendor:
  // a Nemotron is still a Llama, and the host org is not its maker.
  it("prefers the model half over the vendor segment", () => {
    expect(modelIdentity("nvidia/llama-3.3-nemotron-super-49b")?.name).toBe("Llama");
  });

  // A router is not a maker, and neither is a local namespace.
  it.each(["openrouter/auto", "openrouter/horizon-beta", "nousresearch/hermes-4-70b", "pierreprudh/klide-8b:latest"])(
    "leaves %s unbranded",
    (model) => {
      expect(modelIdentity(model)).toBeNull();
    },
  );

  it.each([null, undefined, "", "default", "auto", "unknown-model", "phi-4"])(
    "does not invent an identity for %s",
    (model) => {
      expect(modelIdentity(model)).toBeNull();
    },
  );
});

describe("conversationMark", () => {
  it("names the maker when the model id does", () => {
    expect(conversationMark("deepseek/deepseek-v4-flash", "openrouter", 15)?.label).toBe(
      "DeepSeek",
    );
  });

  // The arm the rail was missing: a routed model whose vendor Klide has no mark
  // for still ran somewhere, and that somewhere has one. Drawing nothing read
  // as metadata that had failed to load.
  it("falls back to the provider that hosted an unbranded model", () => {
    expect(conversationMark("openrouter/auto", "openrouter", 15)?.label).toBe("OpenRouter");
    expect(conversationMark("hermes-4-70b", "ollama", 15)?.label).toBe("Ollama");
  });

  it("leads with the CLI for a delegate thread, whatever it ran", () => {
    expect(conversationMark("opencode-go/kimi-k3", "opencode", 24)?.label).toBe(
      "OpenCode\u2003Kimi",
    );
  });

  it("has nothing to draw when neither the model nor the provider is known", () => {
    expect(conversationMark("unknown-model", null, 15)).toBeNull();
    expect(conversationMark(null, undefined, 15)).toBeNull();
  });
});

describe("a delegate whose catalogue is one house", () => {
  it("names its maker even when the run pinned no model", () => {
    // `default` is "no --model flag, let the CLI choose" — an ordinary way to
    // run one, and it names no model. The maker is still knowable from the CLI.
    expect(conversationMark("default", "claude-code", 22)?.label).toBe("Claude Code\u2003Anthropic");
    expect(conversationMark(null, "codex", 22)?.label).toBe("Codex\u2003OpenAI");
  });

  it("still prefers what the turn actually recorded", () => {
    expect(conversationMark("claude-opus-5", "claude-code", 22)?.label).toBe(
      "Claude Code\u2003Anthropic",
    );
  });

  it("leaves a multi-house delegate alone, having nothing true to draw", () => {
    // OpenCode's catalogue is other makers' models: with no model id there is
    // no maker to name, and inventing one would be a claim about the run.
    expect(conversationMark("default", "opencode", 22)?.label).toBe("OpenCode");
    expect(conversationMark("kimi-k2", "opencode", 22)?.label).toBe("OpenCode\u2003Kimi");
  });
});

describe("a single slot, at rail size", () => {
  // The rail draws its rows at 15: too small for a pair, so one mark has to
  // carry the row. Under an "OpenCode" group heading that mark repeated the
  // heading and said nothing — the maker is the half the row didn't have.
  it("lets the maker lead a multi-house delegate", () => {
    const kimi = drawn("kimi-k2", "opencode", 15);
    expect(kimi).toContain("kimi-logo-light.svg");
    expect(kimi).not.toContain(OPENCODE_MARK);

    expect(drawn("anthropic/claude-opus-5", "opencode", 15)).not.toContain(OPENCODE_MARK);
  });

  it("keeps the CLI when a multi-house delegate pinned no model", () => {
    expect(drawn("default", "opencode", 15)).toContain(OPENCODE_MARK);
  });

  // Claude Code names Anthropic by naming itself, so the CLI stays: swapping it
  // for the maker would lose a fact and gain none.
  it("keeps the CLI for a one-house delegate", () => {
    expect(drawn("claude-opus-5", "claude-code", 15)).toContain("claude-code-logo.png");
  });

  // Routed onto another Provider's model, a one-house delegate no longer
  // names its maker by naming itself: Codex on DeepSeek wears DeepSeek in
  // the rail, under the "Codex" heading that already says where it runs.
  it("lets the source lead a one-house delegate routed elsewhere", () => {
    const routed = 'harness-source:{"provider":"deepseek","model":"deepseek-v4.1-flash"}';
    expect(drawn(routed, "codex", 15)).toBe(drawn("deepseek-v4.1-flash", "deepseek", 15));
    expect(drawn(routed, "codex", 15)).not.toBe(drawn("default", "codex", 15));
    expect(conversationMark(routed, "codex", 15)?.label).toBe("Codex\u2003DeepSeek");
  });

  it("wears the source Provider when the routed model names no maker", () => {
    const routed = 'harness-source:{"provider":"ollama","model":"pierreprudh/klide-8b:latest"}';
    expect(drawn(routed, "claude-code", 15)).toBe(drawn("", "ollama", 15));
    expect(drawn(routed, "claude-code", 15)).not.toBe(drawn("default", "claude-code", 15));
    expect(conversationMark(routed, "claude-code", 15)?.label).toBe("Claude Code\u2003Ollama");
    // At pair size the CLI leads and the source rides its corner — not the house.
    const pair = drawn(routed, "claude-code", 24);
    expect(pair).toContain("claude-code-logo.png");
    expect(pair).toContain("ollama-logo.png");
    expect(pair).not.toContain("anthropic");
  });

  // The maker leading is a rule about the single slot, not a demotion of the
  // runner: wherever both fit, both are drawn.
  it("still pairs both at a size that fits them", () => {
    const pair = drawn("kimi-k2", "opencode", 24);
    expect(pair).toContain(OPENCODE_MARK);
    expect(pair).toContain("kimi-logo-light.svg");
  });
});

describe("makerMark", () => {
  it("names the house from the Delegate alone when the model is the CLI's default", () => {
    // Claude Code runs one house, Codex another — `default` names no model,
    // but the maker is still a fact worth drawing.
    expect(makerMark("default", "claude-code")).not.toBeNull();
    expect(makerMark("default", "codex")).not.toBeNull();
  });

  it("draws nothing for a Delegate that runs other makers' models on default", () => {
    expect(makerMark("default", "opencode")).toBeNull();
    expect(makerMark("default", "omp")).toBeNull();
  });

  it("prefers the model's own maker when the id names one", () => {
    expect(makerMark("deepseek/deepseek-v4.1-flash", "openrouter")).not.toBeNull();
    expect(makerMark("mystery-model-9", "openrouter")).toBeNull();
  });
});

describe("Mistral family icons", () => {
  const icon = (model: string) => {
    const identity = modelIdentity(model);
    if (!identity) throw new Error("no identity");
    const Logo = identity.Logo;
    return renderToStaticMarkup(<Logo size={14} />);
  };

  it.each([
    ["mistral-large-4", "/mistral-models/large.svg"],
    ["mistral-medium-latest", "/mistral-models/medium.svg"],
    ["mistral-small-2603", "/mistral-models/small.svg"],
    ["devstral-latest", "/mistral-models/devstral.svg"],
    ["codestral-embed", "/mistral-models/codestral-embed.svg"],
    ["codestral-latest", "/mistral-models/codestral.svg"],
    ["magistral-medium-latest", "/mistral-models/magistral.svg"],
    ["ministral-8b-latest", "/mistral-models/ministral.svg"],
    ["mistralai/pixtral-large", "/mistral-models/pixtral.svg"],
    ["mistral-ocr-latest", "/mistral-models/ocr.svg"],
    ["mistral-embed", "/mistral-models/embed.svg"],
  ])("%s wears its family icon", (model, src) => {
    expect(icon(model)).toContain(src);
  });

  it("falls back to the M for a family with no icon", () => {
    expect(icon("mixtral-8x22b")).toContain("/mistral-logo.png");
  });

  it("hands back one component per family, so a re-render does not remount", () => {
    expect(modelIdentity("mistral-large-4")?.Logo).toBe(modelIdentity("mistral-large-latest")?.Logo);
  });
});

describe("product marks", () => {
  const markup = (model: string) => {
    const Logo = modelIdentity(model)?.Logo;
    if (!Logo) throw new Error("no identity");
    return renderToStaticMarkup(<Logo size={14} />);
  };

  it.each([
    ["gemma-3-27b", "/gemma-logo.svg", "Google"],
    ["gemma4-12b-mtp", "/gemma-logo.svg", "Google"],
    ["google/gemma-4-31b-it", "/gemma-logo.svg", "Google"],
    ["grok-4.7", "/grok-logo.svg", "xAI"],
    ["opencode-go/grok-4.6", "/grok-logo.svg", "xAI"],
  ])("%s wears its product mark", (model, src, maker) => {
    expect(markup(model)).toContain(src);
    expect(modelIdentity(model)?.name).toBe(maker);
  });

  it("leaves Gemini on Google's own mark", () => {
    expect(markup("gemini-3-pro")).not.toContain("/gemma-logo.svg");
  });
});


describe("model brand colors", () => {
  it("uses the model maker's color ahead of the serving provider", () => {
    expect(modelBrandColor("deepseek/deepseek-v4", "openrouter")).toBe("#4D6BFE");
    expect(modelBrandColor("claude-sonnet-4", "opencode")).toBe("#D97757");
    expect(modelBrandColor("qwen/qwq-32b", "ollama")).toBe("#082DFF");
  });
  it("keeps monochrome and unknown makers neutral", () => {
    expect(modelBrandColor("gpt-5", "openrouter")).toBe("var(--fg-strong)");
    expect(modelBrandColor("grok-4", "openrouter")).toBe("var(--fg-strong)");
    expect(modelBrandColor("unknown", "custom:local")).toBe("var(--fg-strong)");
  });
});
