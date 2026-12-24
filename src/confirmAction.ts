// The one way to ask before something hard to undo.
//
// Never `window.confirm`: tauri-plugin-dialog replaces it with an async
// function, so `if (!confirm(…)) return` reads the promise as a yes and the
// action runs, and the command behind it is not registered, so nothing is ever
// shown. `confirmAction.test.ts` keeps it out of `src/`.

import { confirm } from "@tauri-apps/plugin-dialog";
import { errMessage } from "./errors";
import { notify } from "./toast";

/** Ask, and answer true only on a clear yes. A dialog that cannot open is a
 *  no: it says so and the action does not run. `action` names the button. */
export async function confirmAction(
  message: string,
  { title, action, kind = "warning" }: { title: string; action?: string; kind?: "info" | "warning" },
): Promise<boolean> {
  try {
    return (await confirm(message, { title, kind, ...(action ? { okLabel: action } : {}) })) === true;
  } catch (e) {
    notify(`Klide could not ask, so it took that as a no: ${errMessage(e)}`, { tone: "error" });
    return false;
  }
}
