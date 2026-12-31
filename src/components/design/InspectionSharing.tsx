// An agent asks to see the app, or to do one thing in it, and the person says
// yes here: once for looking, until sharing stops, and every time for an action.
// It renders the question and, while the page is shared, the word that ends it.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { CloseIcon } from "../../icons";
import { claimPreviewAction, previewAsking, previewSnapshot, type DesignCanvas, type PreviewAction } from "../../ipc/design";
import { checkRepair, compareAction, isReport, samplePreview, type Look, type Repair } from "./previewComparison";
import { answerInspection, registerInspection, type Inspection } from "./previewInspection";

type Props = {
  /** The preview session this pane answers for. */
  conversation: string;
  /** Who asks: "Kit", "Claude Code"… */
  agent: string;
  canvas: DesignCanvas | null;
  frame: RefObject<HTMLIFrameElement | null>;
  /** The page is on screen. */
  ready: boolean;
  /** Why there will not be a page, if that is known. */
  problem?: string;
  /** One per page load. */
  epoch: number;
  selection?: number;
  /** The page takes clicks: Design's own tools are not in the way. */
  interactive: boolean;
  resize: (size: Extract<PreviewAction, { action: "viewport" }>["size"]) => Promise<void>;
};

/** How long a page may take to show, to settle and to answer. */
const PAGE = 30_000, SETTLE = 6_000, REPLY = 4_000;
/** How often the question says that it is still on screen. */
const ASKING = 5_000;

/** The next frame. A window behind another one draws none, so not forever. */
const paint = () => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, 500);
  requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
});

/** Where the page is, if nothing covers it: a picture is of the window, so it
 *  would take whatever lies on top along. */
function clearRect(frame: HTMLIFrameElement) {
  const rect = frame.getBoundingClientRect();
  if (document.hidden || !frame.isConnected || frame.closest("[inert]") || rect.width < 1 || rect.height < 1) return null;
  for (const el of document.querySelectorAll('dialog[open], [role="dialog"], [role="menu"], [role="listbox"], [role="tooltip"], [role="status"], .klide-preview-notice')) {
    const box = el.getBoundingClientRect();
    if (box.width > 2 && box.height > 2 && box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top
      && !el.contains(frame) && getComputedStyle(el).visibility === "visible") return null;
  }
  // Anything else on top, felt for at the middle, the edges and the corners.
  // The card is round there, so those points lie a little further in.
  for (const col of [-1, 0, 1]) for (const row of [-1, 0, 1]) {
    const margin = Math.min(col && row ? 7 : 1, rect.width / 2, rect.height / 2);
    const x = rect.left + rect.width / 2 + col * (rect.width / 2 - margin), y = rect.top + rect.height / 2 + row * (rect.height / 2 - margin);
    if (document.elementsFromPoint(x, y).find(el => !el.classList.contains("klide-preview-grip")) !== frame) return null;
  }
  return rect;
}
const same = (a: DOMRect, b: DOMRect) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** Wait until the page stands still and clear, twice in a row. */
async function settled(frame: HTMLIFrameElement, going: () => boolean) {
  const end = performance.now() + SETTLE;
  for (let last: DOMRect | null = null; going() && performance.now() < end;) {
    await paint();
    const rect = clearRect(frame);
    if (rect && last && same(rect, last) && getComputedStyle(frame).opacity === "1") return rect;
    last = rect;
  }
  return null;
}

/** Ask the page's own script (design_agent.js) and wait for its answer. */
function askPage(frame: HTMLIFrameElement, canvas: DesignCanvas, message: object) {
  return new Promise<Record<string, unknown> | null>(resolve => {
    const { port1, port2 } = new MessageChannel();
    const done = (value: Record<string, unknown> | null) => { clearTimeout(timer); port1.close(); resolve(value); };
    const timer = setTimeout(() => done(null), REPLY);
    port1.onmessage = e => done(e.data && typeof e.data === "object" ? e.data : null);
    frame.contentWindow?.postMessage({ klideDesign: canvas.token, ...message }, canvas.origin, [port2]);
  });
}

type Target = { target: string; label: string; tag: string; action: "click" | "fill" };
/** The last look, and the page it was of: an action may only use its targets. */
type Seen = Look & { epoch: number; targets: Target[] };

/** What the person says yes to, in their words. */
function sentence(action: PreviewAction, seen: Seen | undefined) {
  switch (action.action) {
    case "viewport": return action.size === "fit" ? "Fit the page to the panel" : `Show the page at ${action.size} size`;
    case "navigate": return `Open ${action.path}`;
    case "scroll": return `Scroll ${action.deltaY > 0 ? "down" : "up"} ${Math.abs(action.deltaY)} px`;
    default: {
      const on = seen?.targets.find(t => t.target === action.target && t.action === action.action);
      if (!on) return;
      const name = on.label ? `“${on.label}”` : `an unnamed ${on.tag}`;
      return action.action === "click" ? `Click ${name}` : action.value ? `Type “${action.value}” in ${name}` : `Empty ${name}`;
    }
  }
}

export function InspectionSharing({ conversation, agent, canvas, frame, ready, problem, epoch, selection, interactive, resize }: Props) {
  const [request, setRequest] = useState<Inspection>();
  const live = useRef<Inspection>(undefined);
  const [sharing, setSharing] = useState<"picture" | "layout">();
  const [acting, setActing] = useState(false);
  const [skipped, setSkipped] = useState("");
  const seen = useRef<Seen>(undefined);
  /** The page right before a click or fill, for what that changed. */
  const beforeAction = useRef<Look>(undefined);
  const repair = useRef<Repair>(undefined);

  const finish = useCallback((to: Inspection, answer: object) => {
    if (live.current !== to) return;
    live.current = undefined;
    setRequest(undefined); setActing(false);
    answerInspection(to, answer);
  }, []);
  const forget = useCallback(() => {
    seen.current = beforeAction.current = repair.current = undefined;
    setSharing(undefined); setSkipped("");
  }, []);

  useLayoutEffect(() => {
    const release = registerInspection(conversation, next => {
      if (live.current) return answerInspection(next, { error: "Another preview request is still waiting." });
      live.current = next;
      setRequest(next);
    });
    return () => {
      release();
      if (live.current) finish(live.current, { error: "The preview was closed." });
      forget();
    };
  }, [conversation, finish, forget]);

  // A yes is for one server. Another one in this pane asks again.
  const server = canvas?.origin;
  const shared = useRef(server);
  useLayoutEffect(() => {
    if (!server || shared.current === server) return;
    if (shared.current) forget();
    shared.current = server;
  }, [server, forget]);
  // The targets of a look go with the page they were found in.
  useLayoutEffect(() => { seen.current = undefined; }, [epoch]);

  const action = request?.action;
  const step = action && ready ? sentence(action, seen.current?.epoch === epoch ? seen.current : undefined) : undefined;
  const asksToAct = !!step && !!sharing && interactive && !acting;
  const asksToShare = !!request && !action && ready && !sharing;
  const asking = asksToAct || asksToShare;

  // Why there is nothing to ask about. Without a page yet, wait a little for it.
  useEffect(() => {
    if (!request || acting || asking) return;
    if (problem) return finish(request, { error: `The preview shows no page: ${problem}` });
    if (action && ready) {
      return finish(request, { error: !interactive ? "The user is in Design mode. Ask them to leave it first." : "Call preview_inspect first, and use a target from its answer." });
    }
    if (ready) return;
    const timer = setTimeout(() => finish(request, { error: "The preview has no page yet. If the project's server is not running, ask the user to press Run there." }), PAGE);
    return () => clearTimeout(timer);
  }, [request, action, acting, asking, ready, problem, interactive, finish]);

  // The Run waits as long as its question is on screen, and the question goes
  // when the Run does.
  useEffect(() => {
    if (!request || !asking) return;
    const tell = async () => {
      if (!await previewAsking(request.runId, request.requestId).catch(() => false)) finish(request, { error: "Too late." });
    };
    void tell();
    const timer = setInterval(tell, ASKING);
    return () => clearInterval(timer);
  }, [request, asking, finish]);

  useEffect(() => {
    if (!request || request.action || !ready || !sharing || !canvas || !frame.current) return;
    const page = frame.current;
    let going = true;
    const on = () => going && live.current === request && frame.current === page;
    const look = async () => {
      if (request.verification === "compare" && !repair.current) return { error: "There is no baseline yet. Take one before the change." };
      // The question itself has to leave first.
      const rect = await settled(page, on);
      if (!rect && document.hidden) return { error: "Klide's window is hidden behind another one, so its page is not drawn. Ask the user to bring it to the front, then try again." };
      if (!rect) return { error: "Something covers the preview, or it is moving. Try again in a moment." };
      const report = (await askPage(page, canvas, { type: "look", selection }))?.report;
      if (!isReport(report) || JSON.stringify(report).length > 26_000) return { error: "The page did not answer. It may be busy or still loading." };
      let jpeg: string | undefined, why = "";
      if (request.screenshot) {
        if (sharing === "layout") why = "the user shares measurements only";
        else if (report.privateVisible) why = "a private field is on screen";
        else {
          jpeg = on() ? await previewSnapshot(canvas.token, rect).catch(() => undefined) || undefined : undefined;
          if (!jpeg) why = "it could not be taken";
        }
      }
      const after = clearRect(page);
      if (!after || !same(after, rect)) return { error: "The preview moved. Try again in a moment." };
      const now: Look = { report, sample: await samplePreview(jpeg) };
      if (!on()) return;
      setSkipped(sharing === "picture" ? why : "");
      seen.current = { ...now, epoch, targets: report.elements.filter(el => "target" in el) as unknown as Target[] };
      const before = beforeAction.current;
      beforeAction.current = undefined;
      let comparison;
      if (request.verification === "baseline") repair.current = { base: now, attempt: 0, issues: [] };
      else if (request.verification === "compare") comparison = checkRepair(repair.current!, now);
      else if (before) {
        const changed = compareAction(before, now);
        // The action led to another view: there is nothing to hold it against.
        if (changed.status !== "incomparable") comparison = changed;
      }
      return { report: why ? { ...report, noScreenshot: why } : report, jpeg, comparison };
    };
    void look().catch(() => ({ error: "The preview could not be read." })).then(answer => { if (on() && answer) finish(request, answer); });
    return () => { going = false; };
  }, [request, ready, sharing, canvas, frame, epoch, selection, finish]);

  // Only ever from the button: no effect and no replayed event may act.
  const allow = async () => {
    const page = frame.current, before = seen.current;
    if (!request?.action || !canvas || !page) return;
    setActing(true);
    const act = async (todo: PreviewAction) => {
      if (!await claimPreviewAction(request.runId, request.requestId)) return { error: "Too late: nothing was done." };
      if (todo.action === "viewport") await resize(todo.size);
      else {
        const answer = await askPage(page, canvas, { type: "act", action: todo });
        if (answer?.done !== true) return { error: answer ? "The page changed since the last look, so nothing was done. Call preview_inspect again." : "The page did not confirm it. Call preview_inspect to see where it is." };
      }
      // The old targets are spent; what was there tells what this changed.
      seen.current = undefined;
      beforeAction.current = todo.action === "click" || todo.action === "fill" ? before : undefined;
      await paint(); await paint();
      return { dispatched: true };
    };
    finish(request, await act(request.action).catch(() => ({ error: "It may not have worked. Call preview_inspect to see." })));
  };

  const no = "The user said no. Do not ask again unless they bring it up.";
  const stop = () => { if (live.current) finish(live.current, { error: no }); forget(); };
  const word = acting ? "Acting" : request && !asking && sharing ? "Looking" : sharing === "layout" ? "Sharing layout" : "Sharing";
  return <>
    <div className="klide-preview-reveal" data-on={sharing || undefined} inert={!sharing}><div>
      <button type="button" className="klide-design-soft klide-preview-sharing" onClick={stop} aria-label={`Stop sharing with ${agent}`}
        title={skipped ? `No picture: ${skipped}. Click to stop sharing` : `${agent} can look at this page. Click to stop sharing`}>
        <span aria-live="polite">{word}</span><CloseIcon size={11} />
      </button>
    </div></div>
    {request && asking && <section className="klide-preview-notice klide-preview-ask" role="dialog" aria-label={asksToAct ? "Allow an action" : "Share the page"}>
      {asksToAct ? <>
        <b>{agent} wants to use the page</b>
        <p className="klide-preview-step"><bdi>{step}</bdi></p>
        <p>This happens once, in your running app.</p>
        <div>
          <button type="button" className="klide-button klide-button-secondary" onClick={() => finish(request, { error: no })}>Don’t allow</button>
          <button type="button" className="klide-button klide-button-primary" onClick={() => void allow()}>Allow once</button>
        </div>
      </> : <>
        <b>{agent} wants to see this page</b>
        <p>{request.screenshot ? "Pictures, visible text and recent errors" : "Visible text, layout and recent errors"} go to its model and stay in this conversation. It ends when you close the preview.</p>
        <div>
          <button type="button" className="klide-button klide-button-secondary" onClick={stop}>Don’t share</button>
          {request.screenshot && <button type="button" className="klide-button klide-button-secondary" onClick={() => setSharing("layout")}>Without pictures</button>}
          <button type="button" className="klide-button klide-button-primary" onClick={() => setSharing(request.screenshot ? "picture" : "layout")}>Share</button>
        </div>
      </>}
    </section>}
  </>;
}
