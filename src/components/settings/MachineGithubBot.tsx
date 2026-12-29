import { useEffect, useId, useState } from "react";
import { LinkMark } from "../linkMark";
import { githubBotChooseKey, githubBotRemoveKey, githubBotSetAppId, githubBotSettings, machineGithubBot, type GithubBotSettings, type GithubBotState, type Machine, type MachineStatus } from "../../ipc/machines";
import { errMessage } from "../../errors";
import { GhostButton } from "./controls";
import { githubBotLine, parseAppId } from "./githubBotLine";
import { GAP } from "../../gap";

/** This Mac's copy of the klide-bot App: its private key (Keychain, never
 *  shown) and App id. Machines get it from here when their switch is on. */
export function GithubBotKey({ onChange }: { onChange?: () => void }) {
  const [settings, setSettings] = useState<GithubBotSettings | null>(null);
  const [appId, setAppId] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const appIdHint = useId();
  async function load() {
    const next = await githubBotSettings();
    setSettings(next);
    setAppId(String(next.appId));
  }
  useEffect(() => { void load().catch((reason) => setError(errMessage(reason))); }, []);
  async function act(work: () => Promise<unknown>) {
    setWorking(true); setError("");
    try { await work(); await load(); onChange?.(); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setWorking(false); }
  }
  const parsed = parseAppId(appId);
  const appIdChanged = settings != null && parsed != null && parsed !== settings.appId;
  return <div className="klide-machine-credentials"><section className="klide-machine-credential-card" aria-label="GitHub as klide-bot">
    <div className="klide-machine-credential-heading">
      <h4 className="klide-machine-credential-title"><LinkMark site="github" size={16} />klide-bot App key</h4>
      <span className="klide-machine-credential-status" data-tone={settings?.hasKey ? "ok" : "quiet"}>{settings == null ? "" : settings.hasKey ? "Key stored" : "No key"}</span>
    </div>
    <div className="klide-machine-key-body">
      <p>Lets a machine open pull requests as klide-bot, never merge them.</p>
      <div className="klide-machine-actions">
        <GhostButton disabled={working || settings == null} onClick={() => { void act(githubBotChooseKey); }}>{settings?.hasKey ? "Replace key…" : "Choose App key…"}</GhostButton>
        {settings?.hasKey && <GhostButton disabled={working} onClick={() => { void act(githubBotRemoveKey); }}>Remove key</GhostButton>}
      </div>
      <p className="klide-machine-credential-note">The .pem from the App’s settings on GitHub. It stays in this Mac’s Keychain.</p>
      <label className="klide-machine-github-app-id">App id
        <input className="klide-field" inputMode="numeric" value={appId} disabled={working || settings == null} aria-describedby={appIdHint} aria-invalid={parsed == null} onChange={(event) => setAppId(event.target.value)} />
      </label>
      <p id={appIdHint} className="klide-machine-credential-note">{parsed == null ? "Enter the number GitHub shows as the App ID." : settings && parsed === settings.defaultAppId ? "klide-bot’s App." : "Another App than klide-bot."}</p>
      {appIdChanged && <GhostButton disabled={working} onClick={() => { void act(() => githubBotSetAppId(parsed!)); }}>Save App id</GhostButton>}
      {working && <p role="status">Working…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </section></div>;
}

/** One machine's switch: "Opens PRs as klide-bot". */
export function MachineGithubBot({ machine, status, workspaceRoot, disabled, onCheck }: {
  machine: Machine; status: MachineStatus | null; workspaceRoot: string | null; disabled: boolean; onCheck: () => void;
}) {
  const describedBy = useId();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  // The live check is the truth; a toggle just made holds until it lands.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const state = status?.setup.githubBot;
  useEffect(() => setToggled(null), [state]);
  const on = toggled ?? (state ? state !== "off" : !!machine.githubBot);
  const linux = status?.target ? status.target.os === "linux" : true;
  async function toggle(enabled: boolean) {
    setWorking(true); setError("");
    try { await machineGithubBot(machine.id, enabled, workspaceRoot); setToggled(enabled); onCheck(); }
    catch (reason) { setError(errMessage(reason)); }
    finally { setWorking(false); }
  }
  const line = on ? cardLine(state, status?.setup.githubBotRepo) : null;
  return <div className="klide-machine-credentials klide-machine-github-bot"><section className="klide-machine-credential-card" aria-label="GitHub as klide-bot on this machine">
    <div className="klide-machine-credential-heading">
      <h4 className="klide-machine-credential-title"><LinkMark site="github" size={16} />GitHub</h4>
      <span className="klide-machine-credential-status" data-tone={on && state === "ready" ? "ok" : "quiet"}>{on ? line ?? "On" : "Off"}</span>
    </div>
    <div className="klide-machine-key-body">
      {!linux ? <p>GitHub as klide-bot is available on Linux machines.</p> : <>
        <div className="klide-machine-key-toggle-row"><label className="klide-machine-key-consent">
          <input type="checkbox" checked={on} disabled={disabled || working} aria-describedby={describedBy} onChange={(event) => { void toggle(event.target.checked); }} />
          <span className="klide-machine-key-consent-copy"><span>Opens PRs as klide-bot</span>
            <small id={describedBy}>Tasks here push branches and open pull requests as klide-bot. Turning this off removes the key from the machine.</small></span>
        </label></div>
      </>}
    </div>
  </section>
  {working && <p role="status">{on ? "Removing the key…" : "Sending the key…"}</p>}
  {error && <p role="alert">{error}</p>}
  </div>;
}

/** The card's own status: its heading already says GitHub and its switch says
 *  what it does, so the line only says how it stands. */
function cardLine(state: GithubBotState | undefined, repo?: string): string | null {
  if (state === "ready") return repo ? `Ready${GAP}${repo}` : "Ready";
  if (state === "unverified") return "Open a GitHub project to verify";
  return githubBotLine(state, repo)?.replace(/^GitHub: /, "") ?? null;
}
