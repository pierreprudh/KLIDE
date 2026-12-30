// Before and after, for `preview_inspect`. It measures; it never decides that a
// change is right. "clear" only says that nothing new looks broken.
import type { PreviewEvidence } from "../../agent/previewEvidence";

type Element = {
  tag: string; label: string; clipped?: boolean; outsideWidth?: boolean;
  rect: { x: number; y: number; w: number; h: number };
};
/** What the page says about itself (`look` in design_agent.js). */
export type Report = {
  path: string;
  privateVisible?: boolean;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; overflowX: number };
  elements: Element[];
  /** The page has more elements than the report. */
  partial?: boolean;
  /** Since the page loaded. */
  errors: { kind: string; message: string }[];
  moreErrors?: boolean;
};
type Sample = { data: Uint8ClampedArray; image: string; width: number; height: number };
export type Look = { report: Report; sample?: Sample };
/** One baseline and the checks made against it since the last clean one. */
export type Repair = { base: Look; attempt: number; issues: string[] };

const numbers = (...all: unknown[]) => all.every(Number.isFinite);

export function isReport(value: unknown): value is Report {
  const r = value as Report | null;
  const v = r?.viewport;
  return typeof r?.path === "string" && !!v && numbers(v.width, v.height, v.scrollX, v.scrollY, v.overflowX) &&
    Array.isArray(r.errors) && r.errors.every(e => typeof e?.kind === "string" && typeof e.message === "string") &&
    Array.isArray(r.elements) && r.elements.every(e => typeof e?.tag === "string" && typeof e.label === "string" &&
      !!e.rect && numbers(e.rect.x, e.rect.y, e.rect.w, e.rect.h));
}

/** A small copy of the picture: its pixels are measured and it is what the
 *  result card shows. */
export async function samplePreview(jpeg?: string): Promise<Sample | undefined> {
  if (!jpeg) return;
  try {
    const img = new Image();
    img.src = "data:image/jpeg;base64," + jpeg;
    await img.decode();
    const scale = Math.min(1, 480 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    const width = canvas.width = Math.round(img.naturalWidth * scale);
    const height = canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, width, height);
    const image = canvas.toDataURL("image/jpeg", 0.78);
    return image.length > 180_000 ? undefined : { data: ctx.getImageData(0, 0, width, height).data, image, width, height };
  } catch { return; }
}

/** The share of pixels that changed, in percent, above JPEG noise. */
export function pixelChange(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  if (!a.length || a.length !== b.length) return;
  let changed = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 24) changed++;
  }
  return Math.round(10_000 * changed * 4 / a.length) / 100;
}

const nameOf = (el: Element) => `${el.tag} ${el.label}`.trim();
const errorOf = (e: Report["errors"][number]) => `${e.kind}: ${e.message}`;
/** What one result carries. The full lists stay here, so an issue that did not
 *  fit is never taken for one that is gone. */
const shown = (all: string[]) => all.slice(0, 6).map(s => s.slice(0, 150));

/** Everything that looks wrong in `after` and did not in `before`. */
function problems(before: Report, after: Report) {
  const found = new Set<string>(), changes = new Set<string>();
  const was = before.viewport.overflowX, is = after.viewport.overflowX;
  if (is > was + 1) found.add("The page is wider than its view");
  if (is < was) changes.add(`Horizontal overflow went from ${was} to ${is} px`);
  const known = new Set(before.errors.map(errorOf));
  for (const error of after.errors) if (!known.has(errorOf(error))) found.add(errorOf(error));
  if (after.moreErrors && !before.moreErrors) found.add("More errors than the report holds");
  const left = [...before.elements];
  for (const el of after.elements) {
    const at = left.findIndex(old => nameOf(old) === nameOf(el));
    const old = at < 0 ? undefined : left.splice(at, 1)[0];
    if (el.clipped && !old?.clipped) found.add(`New clipping: ${nameOf(el)}`);
    if (el.outsideWidth && !old?.outsideWidth) found.add(`Outside the view: ${nameOf(el)}`);
    if (!el.label) continue;
    if (!old) { if (!before.partial) changes.add(`Appeared: ${nameOf(el)}`); }
    else {
      const x = el.rect.x - old.rect.x, y = el.rect.y - old.rect.y;
      if (Math.abs(x) > 4 || Math.abs(y) > 4) changes.add(`Moved: ${nameOf(el)} (${x}, ${y} px)`);
    }
  }
  if (!after.partial) for (const old of left) if (old.label) changes.add(`No longer visible: ${nameOf(old)}`);
  return { issues: [...found], changes: [...changes] };
}

function compare(base: Look, now: Look, attempt: number): { evidence: PreviewEvidence; issues: string[] } {
  const before = base.report, after = now.report;
  const a = before.viewport, b = after.viewport;
  const evidence: PreviewEvidence = { status: "clear", path: after.path, width: b.width, height: b.height, attempt, issues: [], changes: [], resolved: [] };
  if (before.path !== after.path || a.width !== b.width || a.height !== b.height || Math.abs(a.scrollY - b.scrollY) > 2 || Math.abs(a.scrollX - b.scrollX) > 2) {
    evidence.status = "incomparable";
    evidence.issues.push(`Go back to ${before.path} at ${a.width} × ${a.height}, scrolled to ${a.scrollX}, ${a.scrollY}, then compare`);
    return { evidence, issues: [] };
  }
  if (base.sample && now.sample && base.sample.width === now.sample.width && base.sample.height === now.sample.height) {
    evidence.changedPercent = pixelChange(base.sample.data, now.sample.data);
    evidence.images = [base.sample.image, now.sample.image];
  }
  const { issues, changes } = problems(before, after);
  evidence.issues = shown(issues);
  evidence.changes = shown(changes);
  if (issues.length) evidence.status = "review";
  return { evidence, issues };
}

/** What one click or fill did. A test is many of these, and none is a repair:
 *  they are not counted (attempt 0) and nothing carries over. */
export const compareAction = (before: Look, after: Look): PreviewEvidence => compare(before, after, 0).evidence;

/** Check a change against its baseline, and remember what was wrong for the
 *  next check. */
export function checkRepair(repair: Repair, now: Look): PreviewEvidence {
  const { evidence, issues } = compare(repair.base, now, repair.attempt + 1);
  if (evidence.status === "incomparable") return { ...evidence, attempt: repair.attempt };
  const seen = new Set(now.report.elements.map(nameOf));
  // An element past the end of the report was not looked at, so what was wrong
  // with it is not known to be fixed.
  const unseen = (issue: string) => !!now.report.partial && /^(New clipping|Outside the view): /.test(issue) && !seen.has(issue.slice(issue.indexOf(": ") + 2));
  const gone = repair.issues.filter(issue => !issues.includes(issue));
  const kept = gone.filter(unseen);
  evidence.resolved = shown(gone.filter(issue => !unseen(issue)));
  if (kept.length) {
    evidence.status = "review";
    evidence.issues = shown([...issues, ...kept]);
  }
  repair.issues = [...issues, ...kept];
  repair.attempt = evidence.status === "clear" ? 0 : repair.attempt + 1;
  return evidence;
}
