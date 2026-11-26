import '@fontsource/monaspace-neon/400.css';
import { check, frames, renderOpportunity } from './measure';

async function boot() {
  const root = document.getElementById('root')!;
  await document.fonts.load('400 14px "Monaspace Neon"');
  const kind = new URLSearchParams(location.search).get('kind');
  if (kind === 'terminal') {
    const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')]);
    const terminal = new Terminal({ fontFamily: 'Monaspace Neon', fontSize: 14, scrollback: 10000 });
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(root); fit.fit();
    const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
    await write('Renderer benchmark ready\r\n'); await renderOpportunity();
    window.__rendererWorkload = { ready: true, run: async () => {
      const start = performance.now(); const batches: number[] = [];
      for (let batch = 0; batch < 100; batch++) {
        const before = performance.now();
        await write(Array.from({ length: 100 }, (_, line) => `\x1b[32m${batch * 100 + line}\x1b[0m: deterministic terminal output payload 0123456789\r\n`).join(''));
        await renderOpportunity(); batches.push(performance.now() - before);
      }
      await write('KLIDE_TERMINAL_COMPLETE\r\n'); await renderOpportunity();
      const lines = Array.from({ length: terminal.buffer.active.length }, (_, index) => terminal.buffer.active.getLine(index)?.translateToString(true) ?? '');
      check(lines.some(line => line.includes('9999:')), 'Terminal lost final numbered line');
      check(lines.some(line => line.includes('KLIDE_TERMINAL_COMPLETE')), 'Terminal lost sentinel');
      check(document.querySelector('.xterm-screen')?.getBoundingClientRect().height, 'Terminal is not laid out');
      return { metrics: { 'terminal.complete.ms': [performance.now() - start], 'terminal.batch.renderOpportunity.ms': batches }, facts: { numberedLinesWritten: 10000, retainedLines: lines.length, columns: terminal.cols, rows: terminal.rows } };
    } };
  } else {
    await import('../../src/monaco-setup');
    const monaco = await import('monaco-editor');
    const source = Array.from({ length: 10000 }, (_, index) => `export const item${index} = { name: "deterministic fixture", value: ${index} };`).join('\n');
    const model = monaco.editor.createModel(source, 'typescript');
    const editor = monaco.editor.create(root, { model, automaticLayout: true, fontFamily: 'Monaspace Neon', fontSize: 14, minimap: { enabled: false } });
    await renderOpportunity();
    window.__rendererWorkload = { ready: true, run: async () => {
      const edits: number[] = [];
      for (let index = 0; index < 30; index++) {
        const start = performance.now();
        editor.executeEdits('renderer-benchmark', [{ range: new monaco.Range(1, 1, 1, 1), text: 'x' }]);
        await renderOpportunity(); edits.push(performance.now() - start);
      }
      check(model.getValue().startsWith('x'.repeat(30)), 'Monaco lost edits');
      const gaps = await frames(2000, progress => { editor.setScrollTop(progress * editor.getScrollHeight()); });
      check(model.getLineCount() === 10000, 'Monaco fixture line count changed');
      check(root.querySelector('.view-lines')?.textContent?.length, 'Monaco has no rendered lines');
      return { metrics: { 'editor.edit.renderOpportunity.ms': edits, 'editor.scroll.frameGap.ms': gaps }, facts: { lineCount: model.getLineCount(), sourceBytes: source.length } };
    } };
  }
}
void boot().catch(error => { document.body.dataset.error = String(error); console.error(error); });
