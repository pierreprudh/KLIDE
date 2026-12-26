#!/usr/bin/env node
// Wait for a pull request's checks, say what happened, and optionally merge.
//
//   node scripts/pr-wait.mjs <number> [--merge] [--sha <commit>] [--minutes 90]
//
// Exit 0: green (and merged, with --merge). 1: a check failed. 2: gave up.
// It stops at the first failure, waits for checks GitHub has not registered
// yet, and keeps a Mac awake meanwhile, on mains power only.
import { execFile, spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const gh = async (...args) => (await run("gh", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
const FIELDS = "state,isDraft,headRefOid,statusCheckRollup";
const BAD = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** The status the ruleset on main requires; it can arrive after CI is done. */
const REQUIRED = "review";

/** What a `gh pr view` answer means: { done, ok, text, failed? }. */
export function verdict(view, sha) {
  if (view.state !== "OPEN") return { done: true, ok: view.state === "MERGED", text: `the pull request is ${view.state.toLowerCase()}` };
  // GitHub can show the previous commit for a moment after a push.
  if (sha && !view.headRefOid.startsWith(sha)) return { done: false, text: `waiting for ${sha.slice(0, 8)} to be the head` };
  // A check that ran twice on this commit counts once, by its latest run.
  const latest = new Map();
  for (const c of view.statusCheckRollup ?? []) {
    const key = `${c.workflowName ?? ""}/${c.name ?? c.context}`;
    if (!(latest.get(key)?.startedAt > c.startedAt)) latest.set(key, c);
  }
  const checks = [...latest.values()].map((c) => ({
    name: c.name ?? c.context,
    result: (c.conclusion || c.state || "").toUpperCase(),
    url: c.detailsUrl ?? c.targetUrl ?? "",
  }));
  const failed = checks.filter((c) => BAD.has(c.result));
  if (failed.length) return { done: true, ok: false, failed, text: `failed: ${failed.map((c) => c.name).join(", ")}` };
  // A draft's review stays pending until it is marked ready: not worth waiting for.
  const pending = checks
    .filter((c) => !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.result) && !(view.isDraft && c.name === REQUIRED))
    .map((c) => c.name);
  if (!view.isDraft && !checks.some((c) => c.name === REQUIRED)) pending.push(REQUIRED);
  if (!checks.length) return { done: false, text: "no checks registered yet" };
  if (pending.length) return { done: false, text: `waiting for ${pending.join(", ")}` };
  return { done: true, ok: true, text: `green: ${checks.length} checks` };
}

/** The end of a failed GitHub Actions job's log, without its timestamps. */
export async function logTail(url) {
  const job = url.match(/\/job\/(\d+)/)?.[1];
  if (!job) return url;
  const log = await gh("run", "view", "--job", job, "--log-failed").catch(() => "");
  return log.trimEnd().split("\n").slice(-40).map((l) => l.replace(/^.*?\d{4}-\d\d-\d\dT[\d:.]+Z /, "").replace(/\x1b\[[\d;]*m/g, "")).join("\n") || url;
}

async function main(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const pr = argv.find((a) => /^\d+$/.test(a) && a !== value("--minutes"));
  if (!pr) {
    console.error("usage: node scripts/pr-wait.mjs <number> [--merge] [--sha <commit>] [--minutes 90]");
    return 2;
  }
  if (process.platform === "darwin") spawn("caffeinate", ["-s", "-w", String(process.pid)], { stdio: "ignore" }).on("error", () => {}).unref();
  const end = Date.now() + Number(value("--minutes") ?? 90) * 60_000;
  let said = "";
  for (;;) {
    let view;
    try {
      view = JSON.parse(await gh("pr", "view", pr, "--json", FIELDS));
    } catch (error) {
      // One dropped connection is not an answer.
      view = null;
      if (said !== "retry") console.log(`gh: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
      said = "retry";
    }
    const now = view && verdict(view, value("--sha"));
    if (now && now.text !== said) console.log(`${new Date().toTimeString().slice(0, 8)} #${pr} ${(said = now.text)}`);
    if (now?.done) {
      for (const check of now.failed ?? []) console.log(`\n--- ${check.name}\n${await logTail(check.url)}`);
      if (!now.ok || !argv.includes("--merge") || view.state === "MERGED") return now.ok ? 0 : 1;
      try {
        await gh("pr", "merge", pr, "--merge", "--match-head-commit", view.headRefOid);
      } catch (error) {
        console.log(`not merged: ${String(error.stderr || error.message).trim().split("\n")[0]}`);
        return 1;
      }
      console.log(`merged ${view.headRefOid.slice(0, 8)}`);
      return 0;
    }
    if (Date.now() > end) {
      console.log("gave up: out of time");
      return 2;
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = await main(process.argv.slice(2));
