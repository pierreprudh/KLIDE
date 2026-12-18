// Renders src-tauri/dmg/background.html to a Retina-ready TIFF (1x + 2x) for the DMG window.
// Usage: node scripts/render-dmg-background.mjs
import { webkit } from "playwright";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "dmg");
const browser = await webkit.launch();
for (const scale of [1, 2]) {
  const page = await browser.newPage({ viewport: { width: 660, height: 420 }, deviceScaleFactor: scale });
  await page.goto("file://" + path.join(dir, "background.html"));
  await page.screenshot({ path: path.join(dir, scale === 1 ? "bg.png" : "bg@2x.png") });
  await page.close();
}
await browser.close();
execFileSync("tiffutil", ["-cathidpicheck", path.join(dir, "bg.png"), path.join(dir, "bg@2x.png"), "-out", path.join(dir, "background.tiff")]);
console.log("wrote src-tauri/dmg/background.tiff");
