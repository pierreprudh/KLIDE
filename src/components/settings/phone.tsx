// Settings › Phone — open this Mac's agent conversations on an iPhone.
// Phone access runs as `klide companion serve --service` under launchd
// (companion.rs), so the phone keeps working after Klide quits and after the
// Mac restarts. This pane checks Tailscale first, turns access on with a
// one-time QR code, turns it off, and lists paired devices.

import { useCallback, useEffect, useState } from "react";
import {
  companionReadiness,
  companionState,
  revokeCompanionDevice,
  startCompanion,
  stopCompanion,
  type CompanionOffer,
  type CompanionReadiness,
  type CompanionState,
} from "../../ipc/companion";
import { errMessage } from "../../errors";
import { openExternal } from "../../externalLink";
import { notify } from "../../toast";
import { GhostButton, LinkButton, Panel, Row, SettingBlock } from "./controls";
import { QrCode } from "../QrCode";
import { GAP } from "../../gap";

const OFFER_MINUTES = 5;

/** The first Tailscale step still missing, and where to fix it. */
function nextStep(ready: CompanionReadiness): { text: string; fix?: { label: string; url: string } } | null {
  if (!ready.installed) return { text: "Install Tailscale on this Mac and your iPhone, signed in to the same account.", fix: { label: "Get Tailscale", url: "https://tailscale.com/download" } };
  if (!ready.running) return { text: "Open Tailscale on this Mac and sign in." };
  if (!ready.magicDns) return { text: "Turn on MagicDNS for your tailnet.", fix: { label: "DNS settings", url: "https://login.tailscale.com/admin/dns" } };
  if (!ready.https) return { text: "Turn on HTTPS certificates for your tailnet.", fix: { label: "DNS settings", url: "https://login.tailscale.com/admin/dns" } };
  return null;
}

function expiry(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function PhoneSection() {
  const [state, setState] = useState<CompanionState | null>(null);
  const [offer, setOffer] = useState<CompanionOffer | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | string | null>(null);
  const [ready, setReady] = useState<CompanionReadiness | null | undefined>(undefined);

  // Tailscale and launchd are asked on open, start and stop, not on every poll.
  const check = useCallback(() => {
    void companionReadiness().then(setReady, () => setReady(null));
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await companionState();
      setState(next);
    } catch (error) {
      setState({ devices: [], serving: false, conversations: [] });
      notify(`Couldn't read the phone settings: ${errMessage(error)}`, { tone: "error" });
    }
  }, []);

  useEffect(() => {
    check();
    void refresh();
    // Back from fixing Tailscale (or the iPhone): check again.
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, [check, refresh]);

  // A code is good once, for five minutes; a pairing shows up as a device.
  useEffect(() => {
    if (!offer) return;
    const expire = window.setTimeout(() => setOffer(null), OFFER_MINUTES * 60_000);
    const poll = window.setInterval(() => void refresh(), 4000);
    return () => {
      window.clearTimeout(expire);
      window.clearInterval(poll);
    };
  }, [offer, refresh]);

  const devices = state?.devices.length ?? 0;
  useEffect(() => {
    // A new device means the code was used: put it away.
    setOffer(null);
  }, [devices]);

  async function start() {
    setBusy("start");
    try {
      setOffer(await startCompanion());
    } catch (error) {
      notify(`Couldn't turn on phone access: ${errMessage(error)}`, { tone: "error" });
    } finally {
      // A failed start can still leave the agent registered: show Turn off.
      check();
      await refresh();
      setBusy(null);
    }
  }

  async function stop() {
    setBusy("stop");
    try {
      await stopCompanion();
      setOffer(null);
    } catch (error) {
      notify(`Couldn't turn off phone access: ${errMessage(error)}`, { tone: "error" });
    } finally {
      check();
      await refresh();
      setBusy(null);
    }
  }

  async function revoke(id: string) {
    setBusy(id);
    try {
      await revokeCompanionDevice(id);
      await refresh();
    } catch (error) {
      notify(`Couldn't remove this device: ${errMessage(error)}`, { tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  const conversations = state?.conversations.length ?? 0;
  const serving = state?.serving ?? false;
  // undefined: still checking; null: this platform cannot tell, so pairing stays open.
  const step = ready ? nextStep(ready) : null;
  const description =
    state === null
      ? "Loading…"
      : step && !serving
        ? step.text
        : offer
        ? "Scan with your iPhone's camera, then tap Pair this device."
        : serving
          ? conversations === 1
            ? "Your phone can open 1 conversation."
            : `Your phone can open ${conversations} conversations.`
          : "Read your conversations from your phone, and reply to Claude Code, Codex and other agent CLIs.";

  return (
    <SettingBlock title="Phone">
      <Panel>
        <Row
          title="Pair your iPhone"
          description={description}
          help="The phone reaches this Mac over your own Tailscale network, never the internet. Both devices need the same Tailscale account, with MagicDNS and HTTPS certificates on. Phone access stays on after Klide quits and after the Mac restarts, until you turn it off here. A code works once and expires in five minutes. The phone can reply, answer questions and deny actions; approvals stay on the Mac."
          controlLayout="wide"
          control={
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {step?.fix && !serving && (
                <LinkButton onClick={() => void openExternal(step.fix!.url)}>{step.fix.label}</LinkButton>
              )}
              {(serving || offer || ready?.service) && (
                <GhostButton onClick={() => void stop()} disabled={busy !== null}>
                  {busy === "stop" ? "Turning off…" : "Turn off"}
                </GhostButton>
              )}
              <button
                type="button"
                className="klide-button klide-button-primary"
                disabled={busy !== null || ((ready === undefined || step !== null) && !serving)}
                onClick={() => void start()}
              >
                {busy === "start" ? "Turning on…" : offer || serving ? "New code" : "Show code"}
              </button>
            </div>
          }
          footer={
            offer ? (
              <div className="klide-phone-offer">
                <QrCode rows={offer.qr} />
                <p>
                  The code works once and expires in {OFFER_MINUTES} minutes.
                  {ready?.phone ? ` ${ready.phone} is online in your tailnet.` : ready ? " Open Tailscale on your iPhone, signed in to the same account." : ""}
                </p>
              </div>
            ) : undefined
          }
        />
        <Row
          title="Paired devices"
          description={
            state === null ? "Loading…" : devices === 0 ? "No device is paired yet." : devices === 1 ? "1 device can open this Mac's conversations." : `${devices} devices can open this Mac's conversations.`
          }
          control={null}
          footer={
            devices > 0 ? (
              <ul className="klide-trusted-list">
                {state!.devices.map((device) => (
                  <li key={device.id} className="klide-trusted-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="klide-trusted-name">iPhone</div>
                      <div className="klide-trusted-path">Until {expiry(device.expiresAt)}{GAP}{device.id.slice(0, 6)}</div>
                    </div>
                    <GhostButton onClick={() => void revoke(device.id)} disabled={busy !== null}>
                      {busy === device.id ? "Removing…" : "Remove"}
                    </GhostButton>
                  </li>
                ))}
              </ul>
            ) : undefined
          }
        />
      </Panel>
    </SettingBlock>
  );
}
