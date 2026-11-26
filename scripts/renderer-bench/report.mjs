import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function quantile(values, fraction) {
  if (!values.length || values.some(value => !Number.isFinite(value))) throw new Error('Expected finite samples');
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * fraction;
  return sorted[Math.floor(index)] + (sorted[Math.ceil(index)] - sorted[Math.floor(index)]) * (index % 1);
}
export function trialMetrics(trial) {
  const metrics = { 'shell.ready.ms': trial.shellReadyMs };
  const baseline = trial.result.baselineFrameGaps?.length ? quantile(trial.result.baselineFrameGaps, .5) : null;
  if (baseline) metrics['baseline.frameGap.ms'] = baseline;
  for (const workload of trial.result.workloads) {
    metrics[`${workload.name}.ready.ms`] = workload.readyMs;
    for (const [name, samples] of Object.entries(workload.metrics)) {
      metrics[name] = quantile(samples, 0.5);
      if (samples.length > 1) metrics[`${name}.withinTrialP95`] = quantile(samples, 0.95);
      if (baseline && /renderOpportunity|frameGap/.test(name)) {
        metrics[`${name}.frameBudgets`] = quantile(samples, .5) / baseline;
        metrics[`${name}.p95FrameBudgets`] = quantile(samples, .95) / baseline;
      }
    }
  }
  return metrics;
}
export function summarize(trials, expected) {
  const measured = trials.filter(trial => !trial.warmup);
  const valid = measured.filter(trial => trial.result?.ok);
  const failure = t => ({ host: t.host, round: t.round, error: t.result?.error ?? t.error });
  const summary = { expectedPerHost: expected, measured: measured.length, failures: measured.filter(t => !t.result?.ok).map(failure), warmupFailures: trials.filter(t => t.warmup && !t.result?.ok).map(failure), complete: false, rows: [] };
  const hosts = Object.fromEntries(['tauri', 'electron'].map(host => [host, valid.filter(t => t.host === host)]));
  summary.complete = summary.failures.length === 0 && summary.warmupFailures.length === 0 && Object.values(hosts).every(list => list.length === expected);
  if (!hosts.tauri.length || !hosts.electron.length) return summary;
  const normalized = Object.fromEntries(Object.entries(hosts).map(([host, list]) => [host, list.map(trial => ({ round: trial.round, metrics: trialMetrics(trial) }))]));
  for (const name of Object.keys(normalized.tauri[0].metrics)) {
    const values = host => normalized[host].map(t => t.metrics[name]);
    const pairs = normalized.tauri.flatMap(t => {
      const other = normalized.electron.find(e => e.round === t.round);
      return other && t.metrics[name] > 0 ? [100 * (other.metrics[name] / t.metrics[name] - 1)] : [];
    });
    summary.rows.push({ metric: name, tauriMedian: quantile(values('tauri'), .5), tauriP95: quantile(values('tauri'), .95), electronMedian: quantile(values('electron'), .5), electronP95: quantile(values('electron'), .95), pairedMedianChangePct: pairs.length ? quantile(pairs, .5) : null, pairs: pairs.length });
  }
  return summary;
}
export async function writeReport(directory, manifest, trials) {
  const summary = summarize(trials, manifest.repetitions);
  summary.assetsUnchanged = manifest.assetsUnchanged ?? null;
  if (manifest.assetsUnchanged === false) summary.complete = false;
  await writeFile(`${directory}/summary.json`, JSON.stringify(summary, null, 2));
  const headlineNames = ['shell.ready.ms', 'conversation.ready.ms', 'editor.ready.ms', 'terminal.ready.ms'];
  const headline = summary.rows.filter(row => headlineNames.includes(row.metric));
  const cadence = summary.rows.find(row => row.metric === 'baseline.frameGap.ms');
  const lines = [
    '# Klide renderer comparison', '',
    `Status: **${summary.complete ? 'complete' : 'incomplete — do not treat as a conclusive comparison'}**. ${manifest.repetitions} requested measured trials per host; ${summary.measured} total measured trials collected; ${summary.failures.length} measured failures and ${summary.warmupFailures.length} warmup failures.`, '',
    'Stage 1: isolated release-mode shells, identical production-built frontend assets, synthetic fixtures. No live agents or production Rust backend. This is not a full-app startup or memory benchmark.', '',
    ...(headline.length ? [
      `Machine: ${manifest.cpu ?? 'unrecorded'}, ${manifest.arch ?? 'unrecorded'}. Power at start: ${manifest.power?.split('\n')[0] ?? 'unrecorded'}.`, '',
      '## Readiness medians', '',
      '| Metric | Tauri (ms) | Electron (ms) |', '|---|---:|---:|',
      ...headline.map(row => `| ${row.metric} | ${row.tauriMedian.toFixed(1)} | ${row.electronMedian.toFixed(1)} |`), '',
      'Readiness includes fixture font loading and animation-frame gates, so differences are not entirely JavaScript/CPU work. Shell readiness measures only these small test hosts.', '',
      ...(cadence ? [`Idle animation callbacks were approximately ${(1000 / cadence.tauriMedian).toFixed(0)} Hz in Tauri and ${(1000 / cadence.electronMedian).toFixed(0)} Hz in Electron. A two-callback wait therefore costs different amounts of time. Compare the frame-budget rows before attributing lower millisecond timings to faster execution; this does not measure actual GPU presentation.`, ''] : []),
    ] : []),
    '## Detailed measurements', '',
    'Timings are milliseconds except frameBudgets/p95FrameBudgets (ratios to the idle animation-callback interval). Each trial contributes one median per metric; p95 columns describe variation across trial medians. Rows ending in withinTrialP95 summarize each trial’s tail instead. Negative change favors Electron. Changes are paired by round.', '',
    '| Metric | Tauri median | Tauri p95 | Electron median | Electron p95 | Paired change |',
    '|---|---:|---:|---:|---:|---:|',
    ...summary.rows.map(row => `| ${row.metric} | ${row.tauriMedian.toFixed(2)} | ${row.tauriP95.toFixed(2)} | ${row.electronMedian.toFixed(2)} | ${row.electronP95.toFixed(2)} | ${row.pairedMedianChangePct?.toFixed(1) ?? 'n/a'}% |`), '',
    '## Interpretation limits', '',
    '- renderOpportunity measures action → two requestAnimationFrame callbacks. It is a rendering opportunity proxy, not native input latency or proof of displayed pixels; refresh rate sets a floor.',
    '- Scrolling is programmatic, composer input is synthetic, Monaco edits use executeEdits. Native keyboard, wheel and IME behavior are not measured.',
    '- Stream delivery is scheduled at 25 Hz. deliveryLag measures scheduling lateness; frameGap samples animation callbacks continuously during replay. Delta-tail content is checked before finalization, but per-delta presentation is not proven.',
    '- Terminal batches wait for xterm parsing plus a rendering opportunity; terminal.complete includes those deliberate waits and is not maximum parser throughput.',
    '- shell.ready is launcher spawn → focused controller handshake over loopback, including macOS Launch Services. It excludes the production app/backend, and fresh profiles are used with warm OS filesystem caches.',
    '- Both hosts use the same loopback HTTP server and strict CSP. No DevTools, screenshot raster flags or disabled GPU acceleration.',
    '- Focus/visibility loss invalidates a trial. No failed trials are silently replaced. Re-run into a new output directory after resolving failures.',
    '- Memory, energy, full workspace opening, packaging size and production native IPC are deferred to stage 2.', '',
    `Environment and asset hashes: manifest.json. Raw trials: trials.json. Host logs: *.log.`, '',
  ];
  if (manifest.assetsUnchanged === false) lines.push('**Invalid run: built assets changed during measurement.**', '');
  if (summary.failures.length || summary.warmupFailures.length) lines.push('## Failures', '', ...[...summary.warmupFailures, ...summary.failures].map(f => `- ${f.round < 0 ? 'Warmup' : 'Measured'} ${f.host} round ${f.round}: ${f.error}`));
  await writeFile(`${directory}/report.md`, lines.join('\n'));
  return summary;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2];
  await writeReport(directory, JSON.parse(await readFile(`${directory}/manifest.json`, 'utf8')), JSON.parse(await readFile(`${directory}/trials.json`, 'utf8')));
}
