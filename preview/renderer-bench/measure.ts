export const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
// A scheduling/render-opportunity proxy, NOT proof that pixels reached the display.
export async function renderOpportunity() { await frame(); await frame(); }
export function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
export async function waitFor<T>(read: () => T, timeout = 30000): Promise<NonNullable<T>> {
  const start = performance.now();
  while (performance.now() - start < timeout) {
    const value = read();
    if (value) return value as NonNullable<T>;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Workload readiness timed out');
}
export async function frames(durationMs: number, work: (progress: number) => void) {
  const gaps: number[] = [];
  let previous = await frame();
  const start = previous;
  while (previous - start < durationMs) {
    work(Math.min(1, (previous - start) / durationMs));
    const next = await frame(); gaps.push(next - previous); previous = next;
  }
  work(1);
  return gaps;
}
export type Workload = { ready: boolean; run: () => Promise<{ metrics: Record<string, number[]>; facts: Record<string, unknown> }> };
declare global { interface Window { __rendererWorkload?: Workload; } }
