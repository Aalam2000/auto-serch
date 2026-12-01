// One full check: scan -> review -> notify. Used by the cron and by the "check now" button.
// A lock in settings 'run_lock' keeps two runs from overlapping (same ad reviewed or sent twice).

import type { Env } from "./env";
import { scanAll } from "./scan/scan";
import { reviewNew } from "./review/review";
import { notifyReviewed } from "./notify/notify";
import { recheckAds } from "./scan/recheck";

// A run that crashed leaves the lock; after this it is ignored.
const LOCK_MAX_MS = 10 * 60 * 1000;

export type RunResult = { busy: true; since: string } | { busy: false; health: Record<string, unknown> };

export async function runAll(env: Env, source: "cron" | "manual"): Promise<RunResult> {
  const now = new Date();
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('run_lock', '')").run();
  const got = await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'run_lock' AND value < ?")
    .bind(now.toISOString(), new Date(now.getTime() - LOCK_MAX_MS).toISOString()).run();
  if (!got.meta.changes) {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'run_lock'").first<{ value: string }>();
    return { busy: true, since: row?.value ?? "" };
  }

  try {
    // Each step runs even if the previous one failed; the result goes to 'health'.
    const health: Record<string, unknown> = { at: now.toISOString(), source };
    // recheck: the queue always follows the current rules (they or the filter code may have changed).
    const steps = [["scan", scanAll], ["recheck", recheckAds], ["review", reviewNew], ["notify", notifyReviewed]] as const;
    for (const [name, step] of steps) {
      try {
        health[name] = await step(env);
      } catch (e) {
        health[name] = { errors: [e instanceof Error ? e.message : String(e)] };
      }
    }
    // What is left for the AI after this run.
    const q = await env.DB.prepare("SELECT COUNT(*) AS n FROM ads WHERE status = 'new' AND removed_at IS NULL")
      .first<{ n: number }>();
    health.queue = q?.n ?? 0;
    await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('health', ?)")
      .bind(JSON.stringify(health)).run();
    return { busy: false, health };
  } finally {
    await env.DB.prepare("UPDATE settings SET value = '' WHERE key = 'run_lock'").run();
  }
}
