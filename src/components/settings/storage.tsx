// Storage — where a conversation lives, how much room it takes, and what you
// can throw away.
//
// Klide keeps a conversation twice, and the two copies are not equals:
//
//  · the **local cache** — the index the Focus rail and the AI panel's history
//    read from. In the app it is SQLite under app data, without a conversation
//    count limit; without a backend it falls back to
//    localStorage and its ~5 MB quota, where the oldest snapshots are evicted
//    to make room. This section shows its size either way.
//  · the **Run transcripts** on disk — the durable record Mission Control
//    reads. Saved conversations can be explicitly deleted after confirmation.
//
// Cache cleanup and permanent disk deletion are separate, explicitly labelled actions.
//
// The transcripts, being the copy that matters, also get to live where you
// want: the runs folder is choosable, and changing it carries the existing
// transcripts across. Rust owns validating and moving — this file only asks.

import { useCallback, useEffect, useState } from "react";
import { DeleteIcon, SearchIcon } from "../../icons";
import "./storage.css";
import {
  cachedConversationSizes,
  clearStoredConversations,
  dropCachedImages,
  forgetStoredConversation,
  conversationsOnDisk,
  exportConversations,
  localCacheUsage,
  type CachedConversationSize,
} from "../ai/storedConversations";
import { deleteKlideConvo } from "../../klideConvos";
import {
  readStorageDirs,
  readStoredRuns,
  deleteStoredRun,
  type StoredRun,
  resetRunsDir,
  revealStorageDir,
  setRunsDir,
  type RunsDirChange,
  type StorageDir,
} from "../../ipc/storage";
import { open, save } from "@tauri-apps/plugin-dialog";
import { relativeTime } from "../ai/utils";
import { errMessage } from "../../errors";
import { confirmAction } from "../../confirmAction";
import { notify } from "../../toast";
import { GhostButton, LinkButton, Panel, Row, SettingBlock } from "./controls";
import { formatBytes } from "../../bytes";
import { GAP } from "../../gap";

/** What a webview gives the whole origin. Not readable at runtime — WebKit
 *  reports no quota — so the meter measures against the figure the platform
 *  actually enforces, and says it is approximate. */
const CACHE_QUOTA_BYTES = 5_000_000;

export { formatBytes };

/** A hairline fill, not a progress bar: it reports pressure, and turns from
 *  quiet to warning only once the quota is genuinely close. */
function CacheMeter({ used, quota }: { used: number; quota: number }) {
  const ratio = Math.max(0, Math.min(1, used / quota));
  const tight = ratio >= 0.8;
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 180 }}>
      <div
        role="meter"
        aria-valuenow={Math.round(ratio * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label="Local cache used"
        style={{ height: 3, borderRadius: 2, background: "var(--border)", overflow: "hidden" }}
      >
        <div
          style={{
            width: `${Math.max(ratio * 100, ratio > 0 ? 2 : 0)}%`,
            height: "100%",
            background: tight ? "var(--warning)" : "var(--fg-subtle)",
            transition: "width var(--motion-med) var(--ease-out)",
          }}
        />
      </div>
      <div style={{ fontSize: 11.5, color: tight ? "var(--warning)" : "var(--fg-subtle)", textAlign: "right" }}>
        {formatBytes(used)} of about {formatBytes(quota)}
      </div>
    </div>
  );
}

export function StorageSection() {
  const [sizes, setSizes] = useState<CachedConversationSize[]>([]);
  const [used, setUsed] = useState(0);
  const [dirs, setDirs] = useState<StorageDir[] | null>(null);
  const [dirsError, setDirsError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [diskRuns, setDiskRuns] = useState<StoredRun[]>([]);
  const [diskError, setDiskError] = useState<string | null>(null);
  const [diskLoading, setDiskLoading] = useState(true);
  const [diskLimit, setDiskLimit] = useState(6);
  const [diskQuery, setDiskQuery] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const refreshRuns = useCallback(async () => {
    setDiskLoading(true);
    try { setDiskRuns(await readStoredRuns()); setDiskError(null); }
    catch (error) { setDiskError(errMessage(error)); }
    finally { setDiskLoading(false); }
  }, []);

  // A move walks the filesystem; the row says so instead of looking idle.
  const [movingRuns, setMovingRuns] = useState(false);

  const refreshCache = useCallback(() => {
    const next = cachedConversationSizes();
    setSizes(next);
    setUsed(
      conversationsOnDisk()
        ? next.reduce((sum, row) => sum + row.bytes, 0)
        : localCacheUsage().bytes,
    );
  }, []);

  // One fetch path for the folder rows, used on mount and after every move, so
  // the measured numbers and the shown path can never come from two readers
  // that disagree.
  const refreshDirs = useCallback(async () => {
    try {
      setDirs(await readStorageDirs());
      setDirsError(null);
    } catch (e) {
      setDirsError(errMessage(e));
    }
  }, []);

  useEffect(() => {
    refreshCache();
    void refreshDirs();
    void refreshRuns();
  }, [refreshCache, refreshDirs, refreshRuns]);

  function reportChange(change: RunsDirChange) {
    const moved =
      change.movedFiles > 0
        ? ` — moved ${change.movedFiles} item${
            change.movedFiles === 1 ? "" : "s"
          } (${formatBytes(change.movedBytes)})`
        : "";
    // Klide only ever moves its own transcripts and run folders. Anything else
    // in a folder the user chose stays where they put it — said out loud, so
    // "where did the rest go?" is never the question.
    const left =
      change.leftBehind > 0
        ? `. ${change.leftBehind} item${
            change.leftBehind === 1 ? "" : "s"
          } that were not Klide's stayed in the old folder`
        : "";
    notify(`Transcripts now live in ${change.path}${moved}${left}.`, { tone: "success" });
  }

  /** Ask before carrying transcripts across, and say what will not travel.
   *  Declining is a real choice: pointing Klide at a folder that already holds
   *  transcripts (a synced drive, a restored backup) should not drag the old
   *  ones in on top of them. */
  async function confirmMove(runs: StorageDir, destination: string): Promise<boolean> {
    if (runs.files === 0) return true;
    return confirmAction(
      `Move the ${runs.files} existing transcript file${
        runs.files === 1 ? "" : "s"
      } (${formatBytes(runs.bytes)}) into ${destination}? Anything else in the current folder stays where it is.`,
      { title: "Move existing transcripts?", kind: "info" },
    );
  }

  /** Choose a folder, then offer to bring the existing transcripts along. */
  async function chooseRunsDir(runs: StorageDir) {
    const picked = await open({
      directory: true,
      title: "Choose where Klide keeps run transcripts",
    });
    if (typeof picked !== "string") return;
    const moveExisting = await confirmMove(runs, "the new folder");
    setMovingRuns(true);
    try {
      reportChange(await setRunsDir(picked, moveExisting));
      await Promise.all([refreshDirs(), refreshRuns()]);
    } catch (e) {
      notify(errMessage(e), { tone: "error" });
    } finally {
      setMovingRuns(false);
    }
  }

  async function restoreDefaultRunsDir(runs: StorageDir) {
    // Asked, exactly as choosing a folder is. This is the direction that empties
    // a folder the user picked, so doing it unprompted was the wrong default.
    const moveExisting = await confirmMove(runs, "Klide's own folder");
    setMovingRuns(true);
    try {
      reportChange(await resetRunsDir(moveExisting));
      await Promise.all([refreshDirs(), refreshRuns()]);
    } catch (e) {
      notify(errMessage(e), { tone: "error" });
    } finally {
      setMovingRuns(false);
    }
  }

  async function removeDiskRun(run: StoredRun) {
    const approved = await confirmAction(
      `Permanently delete “${run.title}” (${formatBytes(run.bytes)})? This removes its saved messages, checkpoints and retained tool output, including any evidence used by Mission Control. Project files and the provider’s own history stay in place. This cannot be undone.`,
      { title: "Delete saved conversation?", action: "Delete" },
    );
    if (!approved) return;
    setDeleting(run.id);
    try {
      await deleteStoredRun(run.id);
      forgetStoredConversation(run.id);
      deleteKlideConvo(run.id);
      refreshCache();
      notify("Saved conversation deleted.", { tone: "success" });
    } catch (error) { notify(errMessage(error), { tone: "error" }); }
    finally {
      await Promise.all([refreshDirs(), refreshRuns()]);
      setDeleting(null);
    }
  }

  /** Every conversation into one .zip the person picks the place of. */
  async function exportAll() {
    // Local date, as the folder inside the archive uses — not UTC, which
    // names the file a day off near midnight.
    const now = new Date();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const path = await save({
      title: "Export all conversations",
      defaultPath: `klide-conversations-${day}.zip`,
      filters: [{ name: "Zip archive", extensions: ["zip"] }],
    });
    if (typeof path !== "string") return;
    setExporting(true);
    try {
      const done = await exportConversations(path.endsWith(".zip") ? path : `${path}.zip`);
      const skipped = done.skipped > 0 ? ` ${done.skipped} unreadable conversation${done.skipped === 1 ? " was" : "s were"} left out.` : "";
      const unsaved = done.unsaved ? " Recent changes couldn't be saved first, so the archive holds the last saved state." : "";
      notify(`Exported ${done.conversations} conversation${done.conversations === 1 ? "" : "s"} (${formatBytes(done.bytes)}).${skipped}${unsaved}`,
        { tone: done.unsaved ? "warn" : "success" });
    } catch (error) { notify(errMessage(error), { tone: "error" }); }
    finally { setExporting(false); }
  }

  const diskBytes = diskRuns.reduce((sum, run) => sum + run.bytes, 0);
  const transcriptBytes = diskRuns.reduce((sum, run) => sum + run.transcriptBytes, 0);
  const supportingBytes = diskRuns.reduce((sum, run) => sum + run.supportingBytes, 0);
  const breakdownBytes = transcriptBytes + supportingBytes;
  const query = diskQuery.trim().toLocaleLowerCase();
  const filteredRuns = query
    ? diskRuns.filter(run => (run.title || "Untitled conversation").toLocaleLowerCase().includes(query))
    : diskRuns;
  const photoBytes = sizes.reduce((sum, s) => sum + s.imageBytes, 0);
  const withPhotos = sizes.filter((s) => s.imageBytes > 0).length;
  const shown = expanded ? sizes : sizes.slice(0, 6);

  function forget(row: CachedConversationSize) {
    forgetStoredConversation(row.id);
    // The AI panel's own delete does both writes; a Settings delete that only
    // touched localStorage would leave the row on Mission Control's board.
    deleteKlideConvo(row.id);
    refreshCache();
  }

  return (
    <>
      <SettingBlock title="Saved conversations" action={
        <button type="button" className="klide-button klide-button-ghost"
          disabled={diskLoading || deleting !== null || movingRuns}
          onClick={() => { refreshCache(); void refreshDirs(); void refreshRuns(); }}>
          {diskLoading ? "Refreshing…" : "Refresh"}
        </button>
      }>
        <div className="storage-conversations" aria-busy={diskLoading}>
          <p className="storage-intro">Your conversations, kept on this device until you delete them.</p>
          {diskError ? <div className="storage-empty" role="alert">Could not load saved conversations. {diskError}</div>
            : diskLoading && diskRuns.length === 0 ? <div className="storage-empty" role="status">Measuring saved conversations…</div>
            : <>
              <div className="storage-summary">
                <div className="storage-total">
                  <strong>{formatBytes(diskBytes)}</strong>
                  <span>{diskRuns.length} saved conversation{diskRuns.length === 1 ? "" : "s"}</span>
                </div>
                <div className="storage-breakdown">
                  <div className="storage-breakdown-bar" aria-hidden="true">
                    <span style={{ flex: breakdownBytes ? transcriptBytes / breakdownBytes : 0 }} />
                    <span style={{ flex: breakdownBytes ? supportingBytes / breakdownBytes : 0 }} />
                  </div>
                  <div className="storage-legend">
                    <span><i />Messages & activity <b>{formatBytes(transcriptBytes)}</b></span>
                    <span><i />Supporting data <b>{formatBytes(supportingBytes)}</b></span>
                  </div>
                </div>
              </div>
              {diskRuns.length > 0 ? <>
                <div className="storage-list-toolbar">
                  <label className="storage-search">
                    <SearchIcon size={15} />
                    <input type="search" aria-label="Search saved conversations" placeholder="Find a conversation…"
                      value={diskQuery} onChange={event => { setDiskQuery(event.target.value); setDiskLimit(6); }} />
                  </label>
                  <span>{query ? `${filteredRuns.length} result${filteredRuns.length === 1 ? "" : "s"}${GAP}` : ""}Largest first</span>
                </div>
                <ul className="storage-run-list" aria-label="Saved conversations">
                  {filteredRuns.slice(0, diskLimit).map(run => <li key={run.id} className="storage-run" data-setting={run.title} tabIndex={-1}>
                    <div className="storage-run-copy">
                      <div className="storage-run-title" title={run.title || "Untitled conversation"}>{run.title || "Untitled conversation"}</div>
                      <div className="storage-run-detail">
                        <span>{relativeTime(run.updatedMs)}</span>
                        <span>{formatBytes(run.transcriptBytes)} messages{GAP}{formatBytes(run.supportingBytes)} supporting data</span>
                      </div>
                    </div>
                    <span className="storage-run-size">{formatBytes(run.bytes)}</span>
                    <button type="button" className="storage-delete" aria-label={`Delete ${run.title || "untitled conversation"}`}
                      title="Permanently delete conversation…" disabled={deleting !== null || movingRuns || diskLoading}
                      onClick={() => void removeDiskRun(run)}>
                      {deleting === run.id ? <span>…</span> : <DeleteIcon size={16} />}
                    </button>
                  </li>)}
                </ul>
                {filteredRuns.length === 0 && <div className="storage-empty" role="status">No conversations match “{diskQuery}”.</div>}
                <div className="storage-list-footer">
                  <span>{filteredRuns.length > diskLimit ? `Showing ${diskLimit} of ${filteredRuns.length}` : `${filteredRuns.length} conversation${filteredRuns.length === 1 ? "" : "s"}`}</span>
                  {filteredRuns.length > diskLimit && <GhostButton onClick={() => setDiskLimit(limit => limit + 20)}>Show more</GhostButton>}
                </div>
                <p className="storage-footnote">Deletion is permanent and available once all conversations have finished or stopped.</p>
              </> : <div className="storage-empty">No saved conversations yet. Your history will appear here.</div>}
            </>}
        </div>
      </SettingBlock>

      {conversationsOnDisk() && (
        <SettingBlock title="Export">
          <Panel>
            <Row
              title="Export all conversations"
              description="One .zip with every conversation: a JSON copy to restore from, and a readable Markdown page each, grouped by project."
              control={
                <LinkButton disabled={exporting} onClick={() => void exportAll()}>
                  {exporting ? "Exporting…" : "Export…"}
                </LinkButton>
              }
            />
          </Panel>
        </SettingBlock>
      )}

      <SettingBlock title="Local conversation cache">
        <Panel>
          <Row
            title="Cache used"
            description={
              sizes.length === 0
                ? "Nothing cached. Your runs are still on disk — see the folders below."
                : `${sizes.length} conversation${sizes.length === 1 ? "" : "s"} in the history list${
                    withPhotos > 0
                      ? `, ${withPhotos} carrying ${formatBytes(photoBytes)} of photos`
                      : ""
                  }. ${
                    conversationsOnDisk()
                      ? "Kept in SQLite without a conversation count limit."
                      : "Shared with every other Klide key in this webview."
                  }`
            }
            control={
              conversationsOnDisk() ? (
                <div style={{ fontSize: 11.5, color: "var(--fg-subtle)" }}>{formatBytes(used)} on disk</div>
              ) : (
                <CacheMeter used={used} quota={CACHE_QUOTA_BYTES} />
              )
            }
          />
          <Row
            title="Drop cached photos"
            description="Frees the image bytes in the list above. The photos stay in their run transcripts, and each message still names the file it carried."
            control={
              <LinkButton
                disabled={photoBytes === 0}
                onClick={() => {
                  const freed = dropCachedImages();
                  refreshCache();
                  notify(
                    freed > 0
                      ? `Freed ${formatBytes(freed)} of cached photos.`
                      : "No cached photos to drop.",
                    { tone: "info" },
                  );
                }}
              >
                {photoBytes > 0 ? `Free ${formatBytes(photoBytes)}` : "Nothing to free"}
              </LinkButton>
            }
          />
          <Row
            title="Clear the history list"
            description="Empties the local index only. Every run keeps its transcript on disk, and Mission Control still lists them."
            control={
              <LinkButton
                disabled={sizes.length === 0}
                onClick={() => {
                  const count = sizes.length;
                  clearStoredConversations();
                  refreshCache();
                  notify(`Cleared ${count} cached conversation${count === 1 ? "" : "s"}.`, {
                    tone: "info",
                  });
                }}
              >
                Clear
              </LinkButton>
            }
          />
        </Panel>
      </SettingBlock>

      {sizes.length > 0 && (
        <SettingBlock title="What is taking the room">
          <div className="storage-conversations">
            <ul className="storage-run-list" aria-label="Cached conversations">
              {shown.map(row => (
                <li key={row.id} className="storage-run storage-cache-run" data-setting={row.title} tabIndex={-1}>
                  <div className="storage-run-copy">
                    <div className="storage-run-title" title={row.title}>{row.title}</div>
                    <div className="storage-run-detail">
                      <span>{relativeTime(row.updatedAt)}</span>
                      <span>{row.messages} message{row.messages === 1 ? "" : "s"}
                        {row.imageBytes > 0 ? `${GAP}${formatBytes(row.imageBytes)} of photos` : ""}</span>
                    </div>
                  </div>
                  <span className="storage-run-size">{formatBytes(row.bytes)}</span>
                  <button type="button" className="storage-forget" aria-label={`Forget ${row.title}`}
                    title="Remove from the local history list" onClick={() => forget(row)}>Forget</button>
                </li>
              ))}
            </ul>
            {sizes.length > shown.length && (
              <div className="storage-list-footer">
                <span>Showing {shown.length} of {sizes.length}</span>
                <GhostButton onClick={() => setExpanded(true)}>Show all</GhostButton>
              </div>
            )}
          </div>
        </SettingBlock>
      )}

      <SettingBlock title="On disk">
        <Panel>
          {dirsError ? (
            <Row
              title="Could not measure Klide's folders"
              description={dirsError}
              control={null}
            />
          ) : dirs === null ? (
            <Row title="Measuring…" description="Walking Klide's app data folder." control={null} />
          ) : (
            dirs.map((dir) => {
              const movable = dir.kind === "runs";
              return (
                <Row
                  key={dir.kind}
                  title={dir.label}
                  description={
                    // The warning comes first when there is one: a folder that
                    // was ignored matters more than how big the fallback is.
                    dir.warning
                      ? dir.warning
                      : `${dir.detail} — ${dir.files} file${
                          dir.files === 1 ? "" : "s"
                        }, ${formatBytes(dir.bytes)}.${
                          movable && dir.custom ? " You chose this folder." : ""
                        }`
                  }
                  control={
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <span
                        title={dir.path}
                        style={{
                          color: dir.warning ? "var(--warning)" : "var(--fg-subtle)",
                          fontFamily: "var(--font-mono)",
                          fontSize: 11.5,
                          maxWidth: movable ? 200 : 300,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          direction: "rtl",
                          textAlign: "left",
                        }}
                      >
                        {dir.path}
                      </span>
                      {movable && (
                        <LinkButton disabled={movingRuns || deleting !== null} onClick={() => void chooseRunsDir(dir)}>
                          {movingRuns ? "Moving…" : "Change…"}
                        </LinkButton>
                      )}
                      {movable && dir.custom && (
                        <LinkButton disabled={movingRuns || deleting !== null} onClick={() => void restoreDefaultRunsDir(dir)}>
                          Use default
                        </LinkButton>
                      )}
                      <GhostButton
                        onClick={() => {
                          void revealStorageDir(dir.kind).catch((e) =>
                            notify(errMessage(e), { tone: "error" }),
                          );
                        }}
                      >
                        Reveal
                      </GhostButton>
                    </div>
                  }
                />
              );
            })
          )}
        </Panel>
      </SettingBlock>
    </>
  );
}
