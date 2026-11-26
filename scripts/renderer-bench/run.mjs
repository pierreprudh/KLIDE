import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFile, writeFile, appendFile, copyFile, chmod, mkdir, readdir, stat, mkdtemp } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { writeReport } from './report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const args = process.argv.slice(2);
function option(name, fallback) { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; }
if (args.includes('--help')) {
  console.log('node scripts/renderer-bench/run.mjs --output NEW_DIR [--repetitions 30] [--warmups 5] [--tauri PATH] [--electron PATH]'); process.exit(0);
}
const repetitions = Number(option('--repetitions', '30')), warmups = Number(option('--warmups', '5'));
if (!Number.isInteger(repetitions) || repetitions < 1 || !Number.isInteger(warmups) || warmups < 0) throw new Error('Invalid repetition counts');
const outputArg = option('--output'); if (!outputArg) throw new Error('--output NEW_DIR required');
const output = path.resolve(outputArg);
const tauri = path.resolve(option('--tauri', `${root}/.klide-design-cache/renderer-target/release/klide-renderer-bench`));
const electron = path.resolve(option('--electron', `${here}/runtime/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`));
await Promise.all([stat(tauri), stat(electron), stat(`${here}/dist/preview/renderer-bench/index.html`)]);
await mkdir(path.dirname(output), { recursive: true }); await mkdir(output); // never overwrite evidence
// A real .app gives macOS an application identity and foreground activation.
// This wrapper contains only the isolated host, never the installed Klide app.
let tauriExecutable = tauri;
if (process.platform === 'darwin') {
  const contents = path.join(output, 'Klide Renderer Benchmark.app/Contents');
  await mkdir(path.join(contents, 'MacOS'), { recursive: true });
  tauriExecutable = path.join(contents, 'MacOS/klide-renderer-bench');
  await copyFile(tauri, tauriExecutable); await chmod(tauriExecutable, 0o755);
  await writeFile(path.join(contents, 'Info.plist'), '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleExecutable</key><string>klide-renderer-bench</string><key>CFBundleIdentifier</key><string>com.pierre.klide.renderer-benchmark</string><key>CFBundleName</key><string>Klide Renderer Benchmark</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>');
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function hashes(directory, prefix = '') {
  const result = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(result, await hashes(path.join(directory, entry.name), relative));
    else result[relative] = digest(await readFile(path.join(directory, entry.name)));
  }
  return result;
}
const assets = await hashes(`${here}/dist`);
const manifest = {
  schemaVersion: 1, startedAt: new Date().toISOString(), stage: 'isolated-renderer', repetitions, warmups,
  platform: process.platform, arch: process.arch, osRelease: os.release(), cpu: os.cpus()[0]?.model, totalMemory: os.totalmem(),
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  workingTree: execFileSync('git', ['status', '--short'], { cwd: root, encoding: 'utf8' }),
  tauri, tauriBinarySha256: digest(await readFile(tauri)), electron, electronBinarySha256: digest(await readFile(electron)),
  electronVersion: JSON.parse(await readFile(`${here}/runtime/node_modules/electron/package.json`, 'utf8')).version,
  assets, order: 'alternating paired rounds; tauri first on even rounds', viewport: [1440, 900], profile: 'new per launch',
  power: process.platform === 'darwin' ? execFileSync('pmset', ['-g', 'batt'], { encoding: 'utf8' }).trim() : 'unrecorded',
};
await writeFile(`${output}/manifest.json`, JSON.stringify(manifest, null, 2));
let active, child, nativePid;
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1');
    void appendFile(`${output}/requests.log`, `${new Date().toISOString()} ${request.method} ${url.pathname}\n`);
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname.startsWith('/bench/')) {
      if (!active || url.pathname.split('/')[2] !== active.token || request.method !== 'POST') { response.writeHead(404).end(); return; }
      let body = ''; for await (const chunk of request) { body += chunk; if (body.length > 4e6) throw new Error('Oversized result'); }
      const payload = JSON.parse(body);
      if (url.pathname.endsWith('/ready')) active.shellReadyMs = performance.now() - active.started;
      else if (url.pathname.endsWith('/progress')) { void appendFile(`${output}/progress.jsonl`, JSON.stringify({ host: active.host, ...payload }) + '\n'); }
      else if (url.pathname.endsWith('/result')) active.resolve(payload);
      else { response.writeHead(404).end(); return; }
      response.end('ok'); return;
    }
    const filename = path.resolve(`${here}/dist`, `.${decodeURIComponent(url.pathname)}`);
    if (!filename.startsWith(`${here}/dist/`) || !(url.pathname in Object.fromEntries(Object.keys(assets).map(k => [`/${k}`, true])))) { response.writeHead(404).end(); return; }
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.json': 'application/json' };
    response.setHeader('Content-Type', types[path.extname(filename)] ?? 'application/octet-stream');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-src 'self'");
    response.end(await readFile(filename));
  } catch (error) { response.writeHead(500).end(String(error)); }
});
server.listen(0, '127.0.0.1'); await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
const trials = [];
let stopping = false;
const stop = () => { stopping = true; active?.resolve({ ok: false, error: 'Interrupted' }); if (nativePid) { try { process.kill(nativePid, 'SIGTERM'); } catch {} } child?.kill('SIGTERM'); };
process.once('SIGINT', stop); process.once('SIGTERM', stop);
try {
  for (let round = -warmups; round < repetitions && !stopping; round++) {
    const order = Math.abs(round) % 2 === 0 ? ['tauri', 'electron'] : ['electron', 'tauri'];
    for (const host of order) {
      if (stopping) break;
      const token = randomUUID();
      const profile = await mkdtemp(path.join(os.tmpdir(), 'klide-renderer-profile-'));
      const trial = { host, round, warmup: round < 0, profile };
      let timer;
      const result = new Promise(resolve => { active = { host, token, resolve, started: performance.now(), shellReadyMs: null }; timer = setTimeout(() => resolve({ ok: false, error: 'Trial exceeded 90 seconds' }), 90000); });
      const url = `http://127.0.0.1:${server.address().port}/preview/renderer-bench/index.html?token=${token}`;
      const log = [];
      // No shell: paths, tokens and arguments cannot become executable shell text.
      const env = { ...process.env, KLIDE_BENCH_PROFILE: profile }; delete env.ELECTRON_RUN_AS_NODE;
      const pidfile = path.join(profile, 'benchmark.pid');
      const stdoutFile = `${output}/${host}-${round}.stdout.log`, stderrFile = `${output}/${host}-${round}.stderr.log`;
      if (process.platform === 'darwin') {
        const bundle = host === 'tauri' ? path.resolve(tauriExecutable, '../../..') : path.resolve(electron, '../../..');
        child = spawn('/usr/bin/open', ['-n', '-W', '-a', bundle, '--stdout', stdoutFile, '--stderr', stderrFile, '--env', `KLIDE_BENCH_PROFILE=${profile}`, '--env', `KLIDE_BENCH_PIDFILE=${pidfile}`, '--env', 'ELECTRON_RUN_AS_NODE', '--args', ...(host === 'tauri' ? [url] : [`${here}/electron.cjs`, url])], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      } else {
        child = spawn(host === 'tauri' ? tauriExecutable : electron, host === 'tauri' ? [url] : [`${here}/electron.cjs`, url], { env: { ...env, KLIDE_BENCH_PIDFILE: pidfile }, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      const logChunk = chunk => { log.push(chunk.toString()); void appendFile(`${output}/${host}-${round}.live.log`, chunk); };
      child.stdout.on('data', logChunk); child.stderr.on('data', logChunk);
      child.once('error', error => active?.resolve({ ok: false, error: String(error) }));
      child.once('exit', (code, signal) => active?.resolve({ ok: false, error: `Host exited before result: ${code}/${signal}` }));
      trial.result = await result; clearTimeout(timer); trial.shellReadyMs = active.shellReadyMs;
      active = null;
      try { nativePid = Number(await readFile(pidfile, 'utf8')); } catch { nativePid = undefined; }
      const exited = new Promise(resolve => child.once('exit', resolve));
      if (child.exitCode === null && child.signalCode === null) {
        if (nativePid) { try { process.kill(nativePid, 'SIGTERM'); } catch {} }
        else child.kill('SIGTERM');
        const force = setTimeout(() => child?.kill('SIGKILL'), 3000);
        await exited; clearTimeout(force);
      }
      nativePid = undefined;
      for (const file of [stdoutFile, stderrFile]) { try { log.push(await readFile(file, 'utf8')); } catch {} }
      await writeFile(`${output}/${host}-${round}.log`, log.join(''));
      trials.push(trial);
      await writeFile(`${output}/trials.json`, JSON.stringify(trials, null, 2));
      console.log(`${round < 0 ? 'warmup' : 'trial'} ${round}: ${host} ${trial.result.ok ? 'PASS' : `FAIL ${trial.result.error}`}`);
      if (!trial.result.ok) { stopping = true; break; }
    }
  }
} finally {
  child?.kill('SIGTERM'); server.close();
  process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  manifest.finishedAt = new Date().toISOString(); manifest.assetsUnchanged = JSON.stringify(assets) === JSON.stringify(await hashes(`${here}/dist`));
  await writeFile(`${output}/manifest.json`, JSON.stringify(manifest, null, 2));
  await writeFile(`${output}/trials.json`, JSON.stringify(trials, null, 2));
  const summary = await writeReport(output, manifest, trials);
  console.log(`Report: ${output}/report.md`);
  if (!summary.complete || !manifest.assetsUnchanged) process.exitCode = 1;
}
