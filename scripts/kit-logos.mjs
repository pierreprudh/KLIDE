// Renders the provider marks Kit's terminal picker shows (agent/kit_tui/logos).
// Needs a Vite server on this checkout: `npx vite --port 1431`, then
// `node scripts/kit-logos.mjs`. Brands come from providers.rs.
import { readFileSync, mkdirSync } from "node:fs";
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
for (const b of brands) {
  await page.locator(`[data-brand="${b}"]`).screenshot({ path: `${out}/${b}.png`, omitBackground: true });
}
await browser.close();
console.log(`${brands.length} marks → ${out}`);
