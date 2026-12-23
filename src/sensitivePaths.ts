// The editor's reading of the shared list of credential-shaped paths. The list
// and its rules are Rust's (`src-tauri/src/sensitive_paths.rs`).
import list from "../src-tauri/src/sensitive_paths.json";

const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
const name = (pattern: string) => escape(pattern).replace(/\*/g, "[^/]*");
const DIRS = new RegExp(`(^|/)(${list.dirs.map(escape).join("|")})(/|$)`, "i");
const FILES = new RegExp(`(^|/)(${[...list.files, ...list.unaskedFiles].map(name).join("|")})$`, "i");

/** Whether a file's text must wait for the person to send it themselves. Wider
 *  than what an agent may read: nobody asked for this text yet. */
export function holdsBackText(path: string): boolean {
  return DIRS.test(path) || FILES.test(path);
}
