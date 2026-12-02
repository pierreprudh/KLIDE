// Preview: an approved Mission's workers above the composer (MissionTray).
// `?state=review|later` shows other moments; `?theme=light|dark`.
import { createRoot } from 'react-dom/client';
import '@fontsource/monaspace-neon/400.css';
import '../src/styles/tokens.css';
import { MissionTaskLine, MissionTray, type MissionTrayRow } from '../src/components/ai/MissionTray';
import { InlineDiffReview } from '../src/components/InlineDiffReview';

const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get('theme') ?? 'light';
const now = Date.now();
const route = { workerKind: 'harness' as const, provider: 'openrouter', model: 'deepseek/deepseek-v4.1-flash' };
const moment = params.get('state') ?? 'running';
const rows: MissionTrayRow[] = moment === 'later' ? [
  { taskId: '1', title: 'Add the CSV formatter module', status: 'done', runId: 'a', startedMs: now - 400_000, settledMs: now - 190_000, ...route },
  { taskId: '2', title: 'Unit tests for the formatter', status: 'running', runId: 'b', startedMs: now - 72_000, ...route },
  { taskId: '3', title: 'Write the CSV formatter usage guide', status: 'running', runId: 'c', startedMs: now - 64_000, workerKind: 'delegate', provider: 'claude-code', model: 'claude-sonnet-5-5' },
  { taskId: '4', title: 'Verify the docs against the formatter', status: 'blocked' },
  { taskId: '5', title: 'Run the full check', status: 'blocked' },
] : moment === 'review' ? [
  { taskId: '1', title: 'Add the CSV formatter module', status: 'review', runId: 'a', startedMs: now - 400_000, settledMs: now - 10_000, ...route },
  { taskId: '2', title: 'Unit tests for the formatter', status: 'blocked' },
  { taskId: '3', title: 'Write the CSV formatter usage guide', status: 'blocked' },
  { taskId: '4', title: 'Verify the docs against the formatter', status: 'interrupted', runId: 'x', failure: 'Stopped before it finished — the app closed or reloaded', ...route },
  { taskId: '5', title: 'Run the full check', status: 'blocked' },
] : [
  { taskId: '1', title: 'Add the CSV formatter module', status: 'running', runId: 'a', startedMs: now - 209_000, ...route },
  { taskId: '2', title: 'Unit tests for the formatter', status: 'blocked' },
  { taskId: '3', title: 'Write the CSV formatter usage guide', status: 'blocked' },
  { taskId: '4', title: 'Verify the docs against the formatter', status: 'blocked' },
  { taskId: '5', title: 'Run the full check', status: 'blocked' },
];

createRoot(document.getElementById('root')!).render(
  <main style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--fg)', fontFamily: 'var(--font-ui)', padding: '24px 32px', boxSizing: 'border-box' }}>
    <div style={{ maxWidth: 760, margin: '0 auto' }}>
      <section style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)', background: 'var(--bg-elevated)', marginBottom: 24 }}>
        <div style={{ padding: '10px 14px 8px', borderBottom: '1px solid var(--border)', fontSize: 13, fontWeight: 600 }}>Card task list (same marks)</div>
        <ul style={{ listStyle: 'none', padding: '8px 14px', margin: 0, display: 'grid', gap: 6 }}>
          {rows.map((r) => <li key={r.taskId}><MissionTaskLine row={r} inset={14} fontSize={13} onClick={() => {}} /></li>)}
        </ul>
      </section>
      <div style={{ margin: '0 0 16px 32px' }}>
        <div style={{ fontSize: 11.5, color: 'var(--fg-dim)', marginBottom: 4 }}>Add the CSV formatter module</div>
        <InlineDiffReview
          edit={{ path: 'src/csvFormat.ts', isCreate: false, oldContent: 'export function format(rows) {\n  return rows.join(",");\n}\n', newContent: 'export function format(rows: string[][]) {\n  return rows.map((r) => r.map(quote).join(",")).join("\\n");\n}\n' }}
          onRevert={() => {}} onOpenInGit={() => {}}
        />
      </div>
      <MissionTray rows={rows} onOpenRun={() => {}} />
      <div className="klide-composer-surface" style={{ padding: '14px 16px 44px', color: 'var(--fg-dim)', fontSize: 14, border: '1px solid var(--composer-border)', borderRadius: 16 }}>Ask anything…</div>
    </div>
  </main>,
);
