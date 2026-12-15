import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true }));

import {
  cachedSiteIcon,
  ensureSiteIcon,
  resetSiteIcons,
  siteHasNoIcon,
  siteHostOf,
  siteIconVersion,
  subscribeSiteIcons,
} from "./siteIcons";

describe("which site a link names", () => {
  it("reads the host of an address", () => {
    expect(siteHostOf("https://huggingface.co/blog/harness-adapters-at-scale")).toBe("huggingface.co");
    expect(siteHostOf("https://HuggingFace.co:443/x?y=1#z")).toBe("huggingface.co");
    expect(siteHostOf("https://tauri.app.")).toBe("tauri.app");
  });

  it("refuses what is not a website", () => {
    for (const url of [
      "mailto:a@b.co",
      "javascript:alert(1)",
      "not a url",
      "https://localhost:1420/",
      "https://192.168.1.5/",
      "https://printer.local/",
    ]) {
      expect(siteHostOf(url), url).toBeNull();
    }
  });
});

describe("the icon a site wears", () => {
  beforeEach(() => {
    invoke.mockReset();
    resetSiteIcons();
  });

  it("asks once for a site, however many links point at it", async () => {
    invoke.mockResolvedValue("data:image/png;base64,AAAA");
    ensureSiteIcon("huggingface.co");
    ensureSiteIcon("huggingface.co");
    ensureSiteIcon("huggingface.co");
    // The call is in the air; nothing else is sent while it is.
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("favicon_for", { url: "https://huggingface.co/" });

    await vi.waitFor(() => expect(cachedSiteIcon("huggingface.co")).toBe("data:image/png;base64,AAAA"));
    // And never again this session.
    ensureSiteIcon("huggingface.co");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("remembers a site that had nothing, so a re-render asks nothing", async () => {
    invoke.mockResolvedValue(null);
    ensureSiteIcon("example.com");
    await vi.waitFor(() => expect(siteHasNoIcon("example.com")).toBe(true));
    ensureSiteIcon("example.com");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(cachedSiteIcon("example.com")).toBeNull();
  });

  it("refuses an answer that is not an image", async () => {
    invoke.mockResolvedValue("https://example.com/somewhere.png");
    ensureSiteIcon("example.com");
    await vi.waitFor(() => expect(siteHasNoIcon("example.com")).toBe(true));
    expect(cachedSiteIcon("example.com")).toBeNull();
  });

  it("retries a failed fetch later rather than pinning a globe forever", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    invoke.mockRejectedValue(new Error("offline"));
    ensureSiteIcon("example.com");
    expect(invoke).toHaveBeenCalledTimes(1);
    // Let the refusal land, so the cooldown is set before the next render.
    await new Promise((resolve) => setTimeout(resolve, 0));
    // A refusal says nothing about whether the site has an icon: it must not
    // be remembered as "none", or an offline launch pins a globe for good.
    expect(siteHasNoIcon("example.com")).toBe(false);
    // Cooled off: a second render does not hammer a host that just refused.
    ensureSiteIcon("example.com");
    expect(invoke).toHaveBeenCalledTimes(1);
    // A minute later, the same link may try again.
    now.mockReturnValue(1_000_000 + 61_000);
    invoke.mockResolvedValue("data:image/png;base64,BBBB");
    ensureSiteIcon("example.com");
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(cachedSiteIcon("example.com")).toBe("data:image/png;base64,BBBB"));
    now.mockRestore();
  });

  it("announces each answer, so the links can repaint", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSiteIcons(listener);
    invoke.mockResolvedValue("data:image/png;base64,AAAA");
    const before = siteIconVersion();
    ensureSiteIcon("example.com");
    await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    expect(siteIconVersion()).toBeGreaterThan(before);
    unsubscribe();
    listener.mockClear();
    invoke.mockResolvedValue(null);
    ensureSiteIcon("tauri.app");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(listener).not.toHaveBeenCalled();
  });
});
