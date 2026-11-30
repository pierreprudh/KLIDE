import { listen as tauriListen, type EventCallback, type EventName, type Options } from "@tauri-apps/api/event";

export type Unlisten = () => void;

/** Own asynchronous event registrations for one React effect lifetime.
 * Registrations that settle after disposal are immediately unregistered. */
export function createListenerScope() {
  let disposed = false;
  const unlisteners = new Set<Unlisten>();

  function add(registration: Promise<Unlisten>): void {
    void registration
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlisteners.add(unlisten);
      })
      .catch(() => {
        // A missing Tauri event source is non-fatal (for example in browser preview).
      });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const unlisten of unlisteners) unlisten();
    unlisteners.clear();
  }

  return { add, dispose };
}

/** `listen` from `@tauri-apps/api/event`, with an unlisten that is safe to call
 * twice. Tauri's own unlisten throws `undefined is not an object (evaluating
 * 'listeners[eventId].handlerId')` on a second call — its webview-side entry
 * is already gone — and, being async, that surfaces as an unhandled rejection
 * toast. Renderer listeners go through here (client.ts guards its own detach). */
export async function listen<T>(event: EventName, handler: EventCallback<T>, options?: Options): Promise<Unlisten> {
  const unlisten = await tauriListen<T>(event, handler, options);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    void Promise.resolve().then(unlisten).catch(() => {});
  };
}
