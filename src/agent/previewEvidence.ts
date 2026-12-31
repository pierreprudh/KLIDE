export type PreviewEvidence = {
  status: "review" | "clear" | "incomparable";
  path: string;
  width: number;
  height: number;
  attempt: number;
  issues: string[];
  changes: string[];
  resolved: string[];
  changedPercent?: number;
  images?: [string, string];
};

// Transcript data may come from older clients. Only accept embedded JPEGs.
export function readPreviewEvidence(value: unknown): PreviewEvidence | undefined {
  const v = value as PreviewEvidence;
  if (!v || !["review", "clear", "incomparable"].includes(v.status) ||
      typeof v.path !== "string" || ![v.width, v.height, v.attempt].every(Number.isFinite) ||
      ![v.issues, v.changes, v.resolved].every(list => Array.isArray(list) && list.length <= 8 && list.every(s => typeof s === "string")) ||
      (v.changedPercent != null && !Number.isFinite(v.changedPercent))) return;
  if (v.images && (!Array.isArray(v.images) || v.images.length !== 2 ||
      !v.images.every(src => typeof src === "string" && src.length <= 180000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(src)))) return;
  return v;
}
