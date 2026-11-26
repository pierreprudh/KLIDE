import '../design-feedback';
import { RUN_ID } from '../design-feedback/events';
import type { AgentEvent } from '../../src/agent/types';
import { check, frame, frames, renderOpportunity, waitFor } from './measure';

// The fixture owns the React tree; measurement uses its real DOM and event door.
type Fixture = { status: string; error?: string; native: { unexpected: string[]; replay: (events: AgentEvent[]) => Promise<void> } };
const fixture = () => (window as unknown as { __designFeedback?: Fixture }).__designFeedback;
window.__rendererWorkload = { ready: false, run: async () => {
  const metrics: Record<string, number[]> = {};
  const api = fixture()!;
  const streaming = new URLSearchParams(location.search).get('scenario') === 'subagent-activity';
  if (streaming) {
    const text = Array.from({ length: 120 }, (_, i) => `chunk${i} `);
    const start = performance.now();
    const gaps: number[] = [], scheduleLags: number[] = [];
    let sampling = true, previous = await frame();
    const sampleFrame = (now: number) => {
      if (!sampling) return;
      gaps.push(now - previous); previous = now;
      requestAnimationFrame(sampleFrame);
    };
    requestAnimationFrame(sampleFrame);
    // Fixed 25 Hz feed, independent of display refresh rate. Record delivery lag.
    const feedStart = performance.now();
    for (let index = 0; index < text.length; index++) {
      const due = feedStart + index * 40;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, due - performance.now())));
      scheduleLags.push(Math.max(0, performance.now() - due));
      await api.native.replay([{ type: 'assistant_delta', runId: RUN_ID, messageId: 'renderer-stream', text: text[index], ts: Date.now() }]);
      check(document.visibilityState === 'visible', 'Streaming window became hidden');
    }
    // Verify the delta path before the full final message can mask lost work.
    const drainStart = performance.now();
    try { await waitFor(() => document.body.textContent?.includes('chunk119'), 5000); }
    catch { throw new Error(`Stream deltas never rendered their tail. Native state: ${JSON.stringify(api.native)}. Visible tail: ${document.body.textContent?.slice(-1500)}`); }
    metrics['stream.deltaTailDrain.ms'] = [performance.now() - drainStart];
    await api.native.replay([{ type: 'assistant_message', runId: RUN_ID, messageId: 'renderer-stream', content: [{ type: 'text', text: text.join('') }], ts: Date.now() }]);
    await api.native.replay([{ type: 'run_result', runId: RUN_ID, result: { status: 'done' }, ts: Date.now() }]);
    try { await waitFor(() => document.body.textContent?.includes('chunk119')); }
    catch { throw new Error(`Stream never rendered its final chunk. Native calls: ${JSON.stringify(api.native)}. Visible tail: ${document.body.textContent?.slice(-1500)}`); }
    await renderOpportunity();
    sampling = false;
    const content = document.body.textContent ?? '';
    check(text.every(chunk => content.includes(chunk.trim())), 'Stream lost content');
    metrics['stream.complete.ms'] = [performance.now() - start];
    metrics['stream.deliveryLag.ms'] = scheduleLags;
    metrics['stream.frameGap.ms'] = gaps;
  } else {
    const scroller = document.querySelector<HTMLElement>('[data-transcript-scroller]');
    check(scroller && scroller.scrollHeight > scroller.clientHeight, 'Missing scrollable transcript');
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event('scroll'));
    await renderOpportunity();
    const fold = document.querySelector<HTMLButtonElement>('.klide-tool-run-row');
    check(fold, 'Missing production tool fold');
    const folds: number[] = [];
    for (let index = 0; index < 10; index++) {
      const start = performance.now(); fold.click(); await renderOpportunity();
      check(document.querySelector('.klide-tool-run-body[data-open="true"]'), 'Tool fold did not open');
      folds.push(performance.now() - start);
      fold.click(); await renderOpportunity();
      check(document.querySelector('.klide-tool-run-body[data-open="false"]'), 'Tool fold did not close');
    }
    metrics['conversation.fold.renderOpportunity.ms'] = folds;
    metrics['conversation.scroll.frameGap.ms'] = await frames(2000, progress => {
      const extent = scroller.scrollHeight - scroller.clientHeight;
      scroller.scrollTop = extent * (0.5 - 0.5 * Math.cos(progress * 4 * Math.PI));
      scroller.dispatchEvent(new Event('scroll'));
    });
    const composer = document.querySelector<HTMLTextAreaElement>('textarea[data-ai-composer="true"]');
    check(composer, 'Missing composer'); composer.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    metrics['conversation.syntheticInput.renderOpportunity.ms'] = [];
    for (let index = 1; index <= 20; index++) {
      const start = performance.now();
      setter.call(composer, 'x'.repeat(index));
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      await renderOpportunity();
      check(composer.value === 'x'.repeat(index), 'Composer lost input');
      const send = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
      check(send && !send.disabled, 'Composer input did not reach React state');
      metrics['conversation.syntheticInput.renderOpportunity.ms'].push(performance.now() - start);
    }
  }
  check(api.native.unexpected.length === 0, `Unmocked native calls: ${api.native.unexpected}`);
  check(document.visibilityState === 'visible', 'Conversation window became hidden');
  return { metrics, facts: { scenario: streaming ? 'stream' : 'conversation', unexpected: api.native.unexpected, textLength: document.body.textContent?.length } };
} };
void waitFor(() => {
  const api = fixture();
  if (api?.error) throw new Error(api.error);
  return api?.status === 'ready';
}).then(() => { window.__rendererWorkload!.ready = true; });
