import { check, frames, renderOpportunity, waitFor } from './measure';
const params = new URLSearchParams(location.search);
const token = params.get('token')!;
const errors: string[] = [];
window.addEventListener('error', event => errors.push(event.message));
window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
const visibility: string[] = [];
document.addEventListener('visibilitychange', () => visibility.push(document.visibilityState));

async function run() {
  await fetch(`/bench/${token}/progress`, { method: 'POST', body: JSON.stringify({ stage: 'controller-loaded', focus: document.hasFocus(), visibility: document.visibilityState }) });
  await waitFor(() => document.hasFocus() && document.visibilityState === 'visible');
  check(innerWidth === 1440 && innerHeight === 900, `Unexpected viewport ${innerWidth}x${innerHeight}`);
  const environment = { userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], devicePixelRatio, hardwareConcurrency: navigator.hardwareConcurrency };
  await fetch(`/bench/${token}/ready`, { method: 'POST', body: JSON.stringify(environment) });
  const baselineFrameGaps = await frames(500, () => {});
  const iframe = document.querySelector('iframe')!;
  const workloads = [];
  for (const [name, url] of [
    ['conversation', './conversation.html?scenario=conversation-long'],
    ['stream', './conversation.html?scenario=subagent-activity'],
    ['editor', './surface.html?kind=editor'], ['terminal', './surface.html?kind=terminal'],
  ]) {
    await fetch(`/bench/${token}/progress`, { method: 'POST', body: JSON.stringify({ stage: name }) });
    const start = performance.now();
    await new Promise<void>((resolve, reject) => {
      iframe.onload = () => resolve(); iframe.onerror = () => reject(new Error(`Failed to load ${name}`));
      iframe.src = url;
    });
    const child = iframe.contentWindow!;
    child.addEventListener('error', event => errors.push(`${name}: ${event.message}`));
    child.addEventListener('unhandledrejection', event => errors.push(`${name}: ${String(event.reason)}`));
    await waitFor(() => {
      const error = child.document.body.dataset.error;
      if (error) throw new Error(error);
      return child.__rendererWorkload?.ready;
    });
    await renderOpportunity();
    const readyMs = performance.now() - start;
    const outcome = await child.__rendererWorkload!.run();
    workloads.push({ name, readyMs, ...outcome });
    check(!errors.length, errors.join('\n'));
    check(!visibility.includes('hidden'), 'Benchmark window became hidden');
    check(document.hasFocus(), 'Benchmark lost foreground focus');
  }
  return { environment, baselineFrameGaps, workloads, errors, visibility };
}
void run().then(result => fetch(`/bench/${token}/result`, { method: 'POST', body: JSON.stringify({ ok: true, ...result }) }))
  .catch(error => fetch(`/bench/${token}/result`, { method: 'POST', body: JSON.stringify({ ok: false, error: String(error), errors, visibility }) }));
