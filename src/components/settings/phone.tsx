// Settings › Phone — open this Mac's Claude Code conversations on an iPhone.
// The session itself runs as `klide companion serve` outside the app
// (companion.rs), so the phone keeps working after Klide quits. This pane
// starts it, shows its one-time QR code, stops it, and lists paired devices.

import { useCallback, useEffect, useState } from "react";
import {
  companionState,
  revokeCompanionDevice,
  startCompanion,
  stopCompanion,
  type CompanionOffer,
  type CompanionState,
} from "../../ipc/companion";
import { errMessage } from "../../errors";
import { notify } from "../../toast";
import { GhostButton, Panel, Row, SettingBlock } from "./controls";

const OFFER_MINUTES = 5;

/** The QR modules as crisp squares; always dark on white so any camera reads it. */
function QrCode({ rows }: { rows: string[] }) {
  const size = rows.length;
  const quiet = 4;
  const cells: string[] = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === "1") cells.push(`M${x + quiet} ${y + quiet}h1v1h-1z`);
    }
  });
  return (
    <svg
      role="img"
      aria-label="Pairing QR code"
      viewBox={`0 0 ${size + quiet * 2} ${size + quiet * 2}`}
      width={184}
      height={184}
      shapeRendering="crispEdges"
      style={{ display: "block", borderRadius: 12, background: "#FFFFFF" }}
    >
      <path d={cells.join("")} fill="#1c1c1c" />
    </svg>
  );
}

function expiry(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function PhoneSection() {
  const [state, setState] = useState<CompanionState | null>(null);
  const [offer, setOffer] = useState<CompanionOffer | null>(null);
  const [busy, setBusy] = useState<"start" | "stop" | string | null>(null);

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
    void refresh();
  }, [refresh]);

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
      await refresh();
    } catch (error) {
      notify(`Couldn't start the phone session: ${errMessage(error)}`, { tone: "error" });
    } finally {
      setBusy(null);
    }
  }

  async function stop() {
    setBusy("stop");
    try {
      await stopCompanion();
      setOffer(null);
      await refresh();
    } catch (error) {
      notify(`Couldn't stop the phone session: ${errMessage(error)}`, { tone: "error" });
    } finally {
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
  const description =
    state === null
      ? "Loading…"
      : offer
        ? "Scan with your iPhone's camera, then tap Pair this device."
        : serving
          ? conversations === 1
            ? "Your phone can open 1 Claude Code conversation."
            : `Your phone can open ${conversations} Claude Code conversations.`
          : "Read, reply to and answer your Claude Code conversations from your phone.";

  return (
    <SettingBlock title="Phone">
      <Panel>
        <Row
          title="Pair your iPhone"
          description={description}
          help="The phone reaches this Mac over your own Tailscale network, never the internet. Both devices need the same Tailscale account, with MagicDNS and HTTPS certificates on. A code works once and expires in five minutes. The phone can reply, answer questions and deny actions; approvals stay on the Mac."
          controlLayout="wide"
          control={
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {(serving || offer) && (
                <GhostButton onClick={() => void stop()} disabled={busy !== null}>
                  {busy === "stop" ? "Stopping…" : "Stop"}
                </GhostButton>
              )}
              <button
                type="button"
                className="klide-button klide-button-primary"
                disabled={busy !== null}
                onClick={() => void start()}
              >
                {busy === "start" ? "Starting…" : offer || serving ? "New code" : "Show code"}
              </button>
            </div>
          }
          footer={
            offer ? (
              <div className="klide-phone-offer">
                <QrCode rows={offer.qr} />
                <p>The code works once and expires in {OFFER_MINUTES} minutes.</p>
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
                      <div className="klide-trusted-path">Until {expiry(device.expiresAt)} · {device.id.slice(0, 6)}</div>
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
