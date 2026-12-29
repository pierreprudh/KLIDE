import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../icons";
import { activeSpace, type Space } from "../spaces";
import type { ProviderId } from "../agent/types";
import { useModalFocus } from "../hooks/useModalFocus";
import { morph } from "../morph";
import { Z } from "../zLayers";
import { LocalModelSetup, useLocalChoice } from "./LocalModelSetup";
import { SpaceAgents } from "./SpaceAgents";
import "./spaceSetup.css";
import "./connectModel.css";

/** Setup's "Connect your agents" step, for someone who skipped it. Not a
 *  native <dialog>: its menus portal to the body, which one would cover. */
export default function ConnectModelDialog({ onClose, onConnected }: {
  onClose: () => void;
  onConnected: (provider: ProviderId, model: string | undefined) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState<Space>(() => ({
    id: "", name: activeSpace()?.name || "Personal", github: "", email: "", folders: [],
  }));
  const [ready, setReady] = useState(false);
  const change = useCallback((patch: Partial<Space>) => setSpace((s) => ({ ...s, ...patch })), []);
  const pick = useCallback((update: () => void) => update(), []);
  const local = useLocalChoice(space, change, morph);
  useModalFocus(dialog, true);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The install window on top answers its own Escape.
      if (event.key === "Escape" && !document.querySelector("dialog:modal")) {
        if (local.active) local.back();
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, local.active, local.back]);

  return createPortal(
    // Under the popover tier, so this window's own menus open above it.
    <div className="klide-connect-scrim" style={{ zIndex: Z.popover - 1 }} onMouseDown={(event) => { if (event.target === event.currentTarget) { if (local.active) local.back(); else onClose(); } }}>
    <div ref={dialog} className="klide-connect-model" role="dialog" aria-modal="true" aria-labelledby="klide-connect-model-title" tabIndex={-1}>
      <header>
        <h2 id="klide-connect-model-title">{local.active ? local.title : "Connect a model"}</h2>
        <button type="button" className="klide-connect-close" aria-label="Close" onClick={onClose}><CloseIcon size={18} /></button>
      </header>
      <div className="klide-setup">
        {local.active ? <LocalModelSetup space={space} change={change} local={local} dialog finishLabel="Use this model"
          onContinue={() => { if (space.provider) onConnected(space.provider, space.model); }} /> : <>
        <div className="choices"><SpaceAgents onLocal={local.open} space={space} change={change} pick={pick} onReady={setReady} logins={false} /></div>
        <div className="actions">
          <button type="button" className="primary" disabled={!space.provider || !ready}
            onClick={() => { if (space.provider) onConnected(space.provider, space.model); }}>
            Use this model
          </button>
        </div>
        </>}
      </div>
    </div>
    </div>,
    document.body,
  );
}
