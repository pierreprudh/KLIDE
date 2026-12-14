// Renders the provider marks Kit's terminal picker shows (agent/kit_tui/logos).
// Needs a Vite server on this checkout: `npx vite --port 1431`, then
// `node scripts/kit-logos.mjs`. Brands come from providers.rs.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
const { webkit } = createRequire(import.meta.url)("playwright");

const rows = readFileSync("src-tauri/src/providers.rs", "utf8");
const brands = ["auto", ...new Set([...rows.matchAll(/brand: "([a-z0-9-]+)"/g)].map(m => m[1]))];
const out = "src-tauri/src/agent/kit_tui/logos";
mkdirSync(out, { recursive: true });
const browser = await webkit.launch();
const page = await browser.newPage({ deviceScaleFactor: 2 });
await page.goto(`http://localhost:${process.env.PORT ?? 1431}/preview/kit-logos.html?brands=${brands.join(",")}`);
await page.waitForSelector("[data-brand]");
await page.waitForLoadState("networkidle");
// No tile behind a mark: these logo files carry their own square. Its colour
// (the commonest opaque one) is cleared, so only the drawing stays.
const TILED = new Set(["amp", "cursor", "factory"]);
const clearTile = async png =>
  Buffer.from(
    await page.evaluate(async b64 => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height });
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height);
      const px = d.data;
      const count = new Map();
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 250) continue;
        const k = ((px[i] >> 3) << 10) | ((px[i + 1] >> 3) << 5) | (px[i + 2] >> 3);
        count.set(k, (count.get(k) ?? 0) + 1);
      }
      const top = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (top === undefined) return b64;
      const [r, gr, bl] = [(top >> 10) << 3, ((top >> 5) & 31) << 3, (top & 31) << 3];
      for (let i = 0; i < px.length; i += 4) {
        const dist = Math.abs(px[i] - r) + Math.abs(px[i + 1] - gr) + Math.abs(px[i + 2] - bl);
        // Soft edge: the tile's own colour goes, its blend into the mark fades.
        if (dist < 80) px[i + 3] = 0;
        else if (dist < 160) px[i + 3] = Math.round(px[i + 3] * ((dist - 80) / 80));
      }
      g.putImageData(d, 0, 0);
      return c.toDataURL("image/png").split(",")[1];
    }, png.toString("base64")),
    "base64",
  );
for (const b of brands) {
  const shot = await page.locator(`[data-brand="${b}"]`).screenshot({ omitBackground: true });
  writeFileSync(`${out}/${b}.png`, TILED.has(b) ? await clearTile(shot) : shot);
}
await browser.close();
console.log(`${brands.length} marks → ${out}`);
