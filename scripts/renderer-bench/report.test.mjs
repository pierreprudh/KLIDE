import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, quantile, trialMetrics } from './report.mjs';
const trial = (host, round, values, extra = {}) => ({ host, round, warmup: false, shellReadyMs: 100, result: { ok: true, workloads: [{ name: 'example', readyMs: 20, metrics: { action: values } }] }, ...extra });
test('each trial has equal weight regardless of its sample count; pairs use matching rounds', () => {
  const result = summarize([trial('tauri', 0, [10]), trial('tauri', 1, Array(100).fill(30)), trial('electron', 1, [15]), trial('electron', 0, [5])], 2);
  const row = result.rows.find(r => r.metric === 'action');
  assert.equal(row.tauriMedian, 20); assert.equal(row.electronMedian, 10);
  assert.equal(row.pairedMedianChangePct, -50); assert.equal(result.complete, true);
});
test('warmups are excluded and failures/missing pairs prevent a complete claim', () => {
  const result = summarize([trial('tauri', -1, [999], { warmup: true }), trial('tauri', 0, [10]), trial('electron', 0, [1], { result: { ok: false, error: 'lost focus' } })], 1);
  assert.equal(result.complete, false); assert.equal(result.failures.length, 1); assert.equal(result.measured, 2); assert.deepEqual(result.rows, []);
});
test('invalid timing data fails instead of producing plausible numbers', () => {
  assert.throws(() => quantile([], .5)); assert.throws(() => quantile([NaN], .5));
  assert.equal(quantile([10, 20, 30], .95), 29);
});
test('frame budgets distinguish callback cadence from rendering stalls', () => {
  const sixty = trial('tauri', 0, [32]); sixty.result.baselineFrameGaps = [16];
  sixty.result.workloads[0].metrics = { 'fold.renderOpportunity.ms': [32] };
  const fast = trial('electron', 0, [16]); fast.result.baselineFrameGaps = [8];
  fast.result.workloads[0].metrics = { 'fold.renderOpportunity.ms': [16] };
  assert.equal(trialMetrics(sixty)['fold.renderOpportunity.ms.frameBudgets'], 2);
  assert.equal(trialMetrics(fast)['fold.renderOpportunity.ms.frameBudgets'], 2);
});
test('warmup failures are visible and invalidate an otherwise complete measured set', () => {
  const result = summarize([trial('tauri', -1, [], { warmup: true, result: { ok: false, error: 'hidden' } }), trial('tauri', 0, [10]), trial('electron', 0, [10])], 1);
  assert.equal(result.complete, false); assert.equal(result.warmupFailures[0].error, 'hidden');
});
