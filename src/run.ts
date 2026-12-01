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

// Runs fn under the lock, or returns busy if another run holds it.
export async function withLock<T>(env: Env, fn: () => Promise<T>): Promise<{ busy: true; since: string } | { busy: false; value: T }> {
  const now = new Date();
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('run_lock', '')").run();
  const got = await env.DB.prepare("UPDATE settings SET value = ? WHERE key = 'run_lock' AND value < ?")
    .bind(now.toISOString(), new Date(now.getTime() - LOCK_MAX_MS).toISOString()).run();
  if (!got.meta.changes) {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'run_lock'").first<{ value: string }>();
    return { busy: true, since: row?.value ?? "" };
  }
  try {
    return { busy: false, value: await fn() };
  } finally {
    await env.DB.prepare("UPDATE settings SET value = '' WHERE key = 'run_lock'").run();
  }
}

export async function runAll(env: Env, source: "cron" | "manual"): Promise<RunResult> {
  const r = await withLock(env, () => runSteps(env, source));
  return r.busy ? r : { busy: false, health: r.value };
}

async function runSteps(env: Env, source: "cron" | "manual"): Promise<Record<string, unknown>> {
  const now = new Date();
  // Each step runs even if the previous one failed; the result goes to 'health'.
  const health: Record<string, unknown> = { at: now.toISOString(), source };
  // Nothing set up (e.g. after "clear all"): stand still and say why.
  const setup = await readiness(env);
  if (setup.idle) health.idle = setup.idle;
  // recheck: the queue always follows the current rules (they or the filter code may have changed).
  const all = [["scan", scanAll], ["recheck", recheckAds], ["review", reviewNew], ["notify", notifyReviewed]] as const;
  const steps = all.slice(0, setup.steps);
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
  return health;
}

// How many steps can run: 0 = no search, 2 = search only (no AI requirements), 4 = all.
async function readiness(env: Env): Promise<{ steps: number; idle?: string }> {
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM searches WHERE enabled = 1) AS searches,
            (SELECT COUNT(*) FROM settings WHERE key = 'filter') AS filter,
            (SELECT COUNT(*) FROM settings WHERE key = 'prompt' AND value <> '') AS prompt`,
  ).first<{ searches: number; filter: number; prompt: number }>();
  if (!r?.searches || !r.filter) {
    return { steps: 0, idle: "Бот стоит: поиск не задан или выключен. Заполните «Поиск и отбор» в настройках ⚙️." };
  }
  if (!r.prompt) {
    return { steps: 2, idle: "Машины собираются, но ИИ их не оценивает и в бот ничего не идёт: заполните «Анализ ИИ» в настройках ⚙️." };
  }
  return { steps: 4 };
}

// Start from scratch: all ads, reviews, prices, the search, filter, requirements and prompt.
// Kept: AI models and limits, notify thresholds, rank, cities, Turbo.az catalog.
export async function resetData(env: Env): Promise<{ ads: number }> {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM ads").first<{ n: number }>();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM reviews"),
    env.DB.prepare("DELETE FROM price_history"),
    env.DB.prepare("DELETE FROM ads"),
    env.DB.prepare("DELETE FROM searches"),
    env.DB.prepare("DELETE FROM settings WHERE key IN ('filter', 'requirements', 'prompt')"),
    env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('health', ?)").bind(JSON.stringify({
      at: new Date().toISOString(), source: "manual",
      idle: "Всё очищено. Задайте «Поиск и отбор» и «Анализ ИИ» в настройках ⚙️ — до этого бот стоит.",
    })),
  ]);
  return { ads: n?.n ?? 0 };
}
