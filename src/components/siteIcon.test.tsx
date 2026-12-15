import { Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));

import { cachedSiteIcon, ensureSiteIcon, resetSiteIcons, siteHasNoIcon } from "../siteIcons";
import { renderPlainLinks } from "./markdown";
import { SiteIcon } from "./siteIcon";

const icon = (href: string) => renderToStaticMarkup(<SiteIcon href={href} />);

describe("the mark beside a link", () => {
  beforeEach(() => {
    invoke.mockReset();
    resetSiteIcons();
  });

  it("wears the site's own icon once it has been fetched", async () => {
    invoke.mockResolvedValue("data:image/png;base64,AAAA");
    ensureSiteIcon("huggingface.co");
    await vi.waitFor(() => expect(cachedSiteIcon("huggingface.co")).not.toBeNull());
    const out = icon("https://huggingface.co/blog/harness-adapters-at-scale");
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    // Text-sized, beside 14px prose.
    expect(out).toContain('width="13"');
    expect(out).toContain('aria-hidden="true"');
  });

  it("keeps Klide's own drawing for a site it already knows, asking nothing", () => {
    const out = icon("https://github.com/tauri-apps/tauri");
    expect(out).toContain("<svg");
    expect(out).not.toContain("<img");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("leaves the neutral globe when the site has no icon Klide can read", async () => {
    invoke.mockResolvedValue(null);
    ensureSiteIcon("example.com");
    await vi.waitFor(() => expect(siteHasNoIcon("example.com")).toBe(true));
    const out = icon("https://example.com/guide");
    expect(out).toContain("<svg");
    expect(out).not.toContain("<img");
  });

  it("does not ask for a site that has no website behind it", () => {
    const out = icon("mailto:someone@example.com");
    expect(out).toContain("<svg");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("a link in your own message, as it renders", () => {
  it("puts the icon inside the link, before the address", async () => {
    invoke.mockReset();
    resetSiteIcons();
    invoke.mockResolvedValue("data:image/png;base64,AAAA");
    ensureSiteIcon("huggingface.co");
    await vi.waitFor(() => expect(cachedSiteIcon("huggingface.co")).not.toBeNull());

    const out = renderToStaticMarkup(
      <Fragment>{renderPlainLinks("https://huggingface.co/blog/harness-adapters-at-scale")}</Fragment>,
    );
    // One anchor: the mark, then the words the person pasted.
    expect(out).toMatch(
      /^<a [^>]*><img[^>]*src="data:image\/png;base64,AAAA"[^>]*>https:\/\/huggingface\.co\/blog\/harness-adapters-at-scale<\/a>$/,
    );
    // And it opens out of the app, like every other link.
    expect(out).toContain('href="https://huggingface.co/blog/harness-adapters-at-scale"');
    expect(out).not.toContain('target="_blank"');
  });
});
