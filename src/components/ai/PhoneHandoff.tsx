// "Continue on phone" for a conversation on a Remote machine. The phone
// session runs on the machine itself (`klide companion start` over SSH,
// companion.rs), so the iPhone reaches the conversation there and this Mac can
// sleep. A phone pairs with each machine once; the code below pairs it.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../../icons";
import { startCompanionOnMachine, type CompanionOffer } from "../../ipc/companion";
import { errMessage } from "../../errors";
import { QrCode } from "../QrCode";

export function PhoneHandoff({ runId, machineId, machineName, onClose }: {
  runId: string;
  machineId: string;
  machineName: string;
  onClose: () => void;
}) {
  const [offer, setOffer] = useState<CompanionOffer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);

  useEffect(() => {
    let live = true;
    setOffer(null);
    setError(null);
    startCompanionOnMachine(machineId, runId)
      .then((next) => { if (live) setOffer(next); })
      .catch((reason) => { if (live) setError(errMessage(reason)); });
    return () => { live = false; };
  }, [machineId, runId, asked]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  return createPortal(
    <div className="klide-worktrees-scrim" style={{ zIndex: 1000 }} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="klide-phone-handoff-title"
        style={{
          width: "min(420px, calc(100vw - 64px))",
          boxSizing: "border-box",
          padding: "22px 24px 24px",
          display: "grid",
          gap: 18,
          border: "var(--hairline)",
          borderRadius: "var(--radius-2xl)",
          background: "var(--bg-panel)",
          color: "var(--fg)",
        }}
      >
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h2 id="klide-phone-handoff-title" style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Continue on phone</h2>
          <button type="button" className="klide-add-machine-close" aria-label="Close" onClick={onClose}
            style={{ display: "grid", placeItems: "center", width: 30, height: 30, padding: 0, border: 0, borderRadius: "var(--radius-lg)", background: "transparent", color: "var(--fg-subtle)" }}>
            <CloseIcon size={18} />
          </button>
        </header>
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--fg-subtle)" }}>
          This conversation runs on {machineName}. Scan the code with your iPhone's camera to pair it with {machineName}; your Mac can sleep. Approvals still wait for the Mac.
        </p>
        <div style={{ display: "grid", placeItems: "center", minHeight: 184 }}>
          {offer ? (
            offer.qr.length > 0 ? <QrCode rows={offer.qr} /> : <code style={{ fontSize: 12, overflowWrap: "anywhere" }}>{offer.url}</code>
          ) : error ? (
            <p role="alert" style={{ margin: 0, fontSize: 13, lineHeight: 1.6, color: "var(--danger)", overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{error}</p>
          ) : (
            <p style={{ margin: 0, fontSize: 13, color: "var(--fg-subtle)" }}>Starting the phone session on {machineName}…</p>
          )}
        </div>
        <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <span style={{ fontSize: 12, color: "var(--fg-subtle)" }}>{offer ? "The code works once, for five minutes." : ""}</span>
          <button type="button" className="klide-button" disabled={!offer && !error} onClick={() => setAsked((n) => n + 1)} style={{ borderRadius: "var(--radius-lg)" }}>
            {error ? "Try again" : "New code"}
          </button>
        </footer>
      </section>
    </div>,
    document.body,
  );
}
