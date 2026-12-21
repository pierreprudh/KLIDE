// Settings › General › From other apps — the ways into Klide from outside it:
// the "Ask Kit" Services item, and the `klide://` links Raycast, Shortcuts or
// a terminal can open (deep_link.rs). Both only ever pre-fill: a link can put
// words in the composer, never send them.

import { useEffect, useState } from "react";
import { askKitServiceInstalled, setAskKitService } from "../../ipc/servicesMenu";
import { klideSkillInstalled, setKlideSkill, mobilityClients, type MobilityClient } from "../../ipc/klideSkill";
import { errMessage } from "../../errors";
import { notify } from "../../toast";
import { CodeText, GhostButton, Panel, Row, Toggle } from "./controls";

export function FromOtherApps() {
  const [installed, setInstalled] = useState<boolean | null>(null);
  const [skill, setSkill] = useState<boolean | null>(null);

  useEffect(() => {
    askKitServiceInstalled().then(setInstalled).catch(() => setInstalled(false));
    klideSkillInstalled().then(setSkill).catch(() => setSkill(false));
  }, []);

  async function toggleSkill(enabled: boolean) {
    try {
      setSkill(await setKlideSkill(enabled));
      if (enabled) notify("The /klide skill is installed — say “open this in Klide” to Claude Code, Codex or Antigravity", { tone: "success" });
    } catch (e) {
      notify(errMessage(e), { tone: "error" });
    }
  }

  async function toggle(enabled: boolean) {
    try {
      setInstalled(await setAskKitService(enabled));
      if (enabled) notify("Ask Kit added to the Services menu", { tone: "success" });
    } catch (e) {
      notify(errMessage(e), { tone: "error" });
    }
  }

  return (
    <Panel>
      <Row
        title="Ask Kit from any app"
        description="Send selected text to a new Klide conversation without submitting it."
        help="Select text in another app, then right-click → Services → Ask Kit. Review the text in the composer before sending."
        control={
          <Toggle checked={installed === true} onChange={(v) => void toggle(v)} label="Ask Kit from any app" />
        }
      />
      <Row
        title="Continue in Klide from a CLI agent"
        description="Resume a Claude Code, Codex, Antigravity or other CLI conversation in Klide."
        help="Installs the /klide skill for Claude Code, the CLIs that read ~/.agents/skills, and Antigravity. Ask “open this conversation in Klide” to resume the same session in its project."
        control={<Toggle checked={skill === true} onChange={(v) => void toggleSkill(v)} label="Continue in Klide from a CLI agent" />}
      />
      <MobilitySettings />
      <Row
        title="Klide links"
        description="Open files, projects, or conversations from Raycast, Shortcuts, or a terminal."
        help="Use klide://new?prompt=…, klide://open?path=/file:42, klide://project?path=/folder, or klide://resume?provider=claude-code&session=<id>. Links fill the composer or resume a session; they never send a message."
        control={<CodeText>open "klide://new?prompt=hi"</CodeText>}
      />
    </Panel>
  );
}

function MobilitySettings() {
  const [clients, setClients] = useState<MobilityClient[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    mobilityClients().then(rows => { if (current) setClients(rows); })
      .catch(error => { if (current) setFailure(errMessage(error)); });
    return () => { current = false; };
  }, []);

  async function apply(enabled: boolean | null) {
    setBusy(true);
    try {
      const rows = await mobilityClients(enabled);
      setClients(rows);
      setFailure("");
      if (enabled !== null && rows.some(row => row.state === (enabled ? "on" : "off"))) {
        notify("Restart your CLI sessions to pick up the mobility changes.");
      }
    } catch (error) {
      setFailure(errMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (!clients.length && !failure) return null;
  const supported = clients.filter(row => row.state !== "blocked");
  const configured = supported.filter(row => row.state === "on");
  const others = clients.filter(row => row.detail === "Native transfer unavailable");
  const title = "Move conversations from CLI agents";
  return (
    <Row
      title={title}
      description="Ask a coding agent to move this conversation to a saved machine. Klide asks you to review the move first."
      help="Adds a Klide MCP server or session tool to supported CLIs. Antigravity also uses a hook to identify the calling conversation. Restart your CLI after setup. Try “Move this conversation to klide-vps.”"
      control={busy ? <span role="status">Checking…</span> : supported.length > 0 &&
        <Toggle label={title} checked={configured.length > 0} onChange={v => void apply(v)} />}
      footer={
        <div className="klide-row-description" aria-live="polite">
          {clients.filter(row => !others.includes(row)).map(row => (
            <div key={row.id} style={{ display: "flex", justifyContent: "space-between", gap: 12, marginBottom: 5 }}>
              <span>{row.label}</span>
              <span style={row.state === "on" ? { color: "var(--success)" } : undefined}>{row.detail}</span>
            </div>
          ))}
          {others.length > 0 && <div>Native transfer unavailable for {others.map(row => row.label).join(", ")}.</div>}
          {failure && <div role="alert">{failure}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            {configured.length > 0 && configured.length < supported.length &&
              <GhostButton disabled={busy} onClick={() => void apply(true)}>Enable remaining</GhostButton>}
            <GhostButton disabled={busy} onClick={() => void apply(null)}>Check again</GhostButton>
          </div>
        </div>
      }
    />
  );
}
