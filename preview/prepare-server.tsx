// Throwaway page: Add a machine › Direct SSH as root on a fresh server.
//   /preview/prepare-server.html   ?step=connection|software   ?theme=dark
import ReactDOM from "react-dom/client";
import "../src/styles/tokens.css";
import "../src/components/settings/settings.css";
import "../src/components/settings/machines.css";
import "../src/components/settings/machineSetupDialog.css";
import { MachineSetup } from "../src/components/settings/MachineSetup";
import type { MachineStatus } from "../src/ipc/machines";

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "klide-light";
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { transformCallback: (cb: unknown) => cb, invoke: async (cmd: string) => (cmd === "machine_tailscale_ready" ? true : null) };

const host = "root@203.0.113.24";
const status: MachineStatus | null = params.get("step") === "connection" ? null : {
  id: "vps", label: "My server", sshHost: host, ready: false, caption: "", facts: [], checkout: null,
  target: { os: "linux", arch: "x86_64" },
  setup: { connection: "connected", host: "missing", claude: "missing", githubScope: "repository" },
} as MachineStatus;

ReactDOM.createRoot(document.getElementById("root")!).render(
  <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "var(--bg)" }}>
    <dialog open className="klide-add-machine-dialog" style={{ position: "static" }}>
      <header><h2>Add a machine</h2></header>
      <div className="klide-add-machine-body">
        <MachineSetup machine={{ id: "vps", sshHost: host } as never} status={status} checking={false} workspaceRoot="/Users/me/Code/KLIDE"
          onCheck={() => {}} onInstall={async () => true} onProject={async () => {}} onConnection={async () => {}} onClose={() => {}} />
      </div>
    </dialog>
  </div>,
);
