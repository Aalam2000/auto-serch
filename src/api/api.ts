// JSON API for the Mini App. Every request must carry valid Telegram initData.

import type { Env } from "../env";
import { checkInitData } from "./auth";
import { checkSearchUrl, draftPrompt, getSettings, previewPrompt, saveAi, saveNotify, saveSearchAndFilter, testPrompt } from "./settings";
import { getCatalog } from "../turbo/catalog";
import { resetData, runAll, withLock } from "../run";
import { checkTurboUrl, fetchTurbo } from "../turbo/fetch";
import { parseAdPage } from "../turbo/parse-ad";

interface RankSettings {
  pricePenaltyPer: number;    // -1 point per this many ₼
  distancePenaltyPer: number; // -1 point per this many km
}

interface TopRow {
  id: string;
  name: string;
  year: number | null;
  price: number | null;
  city: string | null;
  distance_km: number | null;
  fuel: string | null;
  credit: number;
  photo: string | null;
  url: string;
  status: string;
  total_score: number;
  has_ac: number | null;
}

export async function handleApi(request: Request, env: Env, pathname: string): Promise<Response> {
  const ok = await checkInitData(
    request.headers.get("X-Telegram-Init-Data") ?? "",
    env.TELEGRAM_BOT_TOKEN,
    env.OWNER_TG_ID,
  );
  if (!ok) return json({ error: "unauthorized" }, 401);

  if (pathname === "/api/top" && request.method === "GET") return json(await top(env));
  if (pathname === "/api/health" && request.method === "GET") return json(await health(env));
  if (pathname === "/api/queue" && request.method === "GET") return json(await listByStatus(env, ["new"]));
  if (pathname === "/api/removed" && request.method === "GET") return json(await removed(env));
  if (pathname === "/api/run" && request.method === "POST") {
    const r = await runAll(env, "manual");
    if (r.busy) return json({ error: "Проверка уже идёт, подождите минуту и обновите." }, 409);
    return json(r.health);
  }
  if (pathname === "/api/reset" && request.method === "POST") {
    const r = await withLock(env, () => resetData(env));
    if (r.busy) return json({ error: "Сейчас идёт проверка, подождите минуту и попробуйте снова." }, 409);
    return json(r.value);
  }
  if (pathname === "/api/settings" && request.method === "GET") return json(await getSettings(env));
  if (pathname === "/api/settings/search" && request.method === "PUT") {
    const body = (await request.json()) as Record<string, unknown>;
    return safe(async () => {
      const r = await saveSearchAndFilter(env, body);
      if ("error" in r) throw new Error(r.error);
      return r;
    });
  }
  if (pathname === "/api/settings/notify" && request.method === "PUT") {
    const r = await saveNotify(env, await request.json());
    return json(r, "error" in r ? 400 : 200);
  }
  if (pathname === "/api/settings/ai" && request.method === "PUT") {
    const r = await saveAi(env, await request.json());
    return json(r, "error" in r ? 400 : 200);
  }
  if (pathname === "/api/prompt/preview" && request.method === "POST") {
    const r = await previewPrompt(await request.json());
    return json(r, "error" in r ? 400 : 200);
  }
  if (pathname === "/api/prompt/draft" && request.method === "POST") {
    const body = await request.json();
    return safe(async () => {
      const r = await draftPrompt(env, body as object);
      if ("error" in r) throw new Error(r.error);
      return r;
    });
  }
  if (pathname === "/api/prompt/test" && request.method === "POST") {
    const body = await request.json();
    return safe(() => testPrompt(env, body as object));
  }
  if (pathname === "/api/catalog" && request.method === "GET") {
    return safe(() => getCatalog(env, new URL(request.url).searchParams.has("refresh")));
  }
  if (pathname === "/api/searches/check" && request.method === "POST") {
    const body = await request.json();
    return safe(() => checkSearchUrl(env, body as Record<string, unknown>));
  }
  if (pathname === "/api/refused" && request.method === "GET") {
    return json(await listByStatus(env, ["filtered_out", "skipped", "rejected"], "COALESCE(a.status_at, a.first_seen) DESC"));
  }

  const m = pathname.match(/^\/api\/ad\/(\d+)(\/mark)?$/);
  if (m && !m[2] && request.method === "GET") return json(await adDetails(env, m[1]));
  if (m && m[2] && request.method === "POST") {
    const { status } = (await request.json()) as { status?: string };
    if (status !== "interesting" && status !== "rejected" && status !== "sent") {
      return json({ error: "bad status" }, 400);
    }
    await env.DB.prepare("UPDATE ads SET status = ? WHERE id = ?").bind(status, m[1]).run();
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

async function top(env: Env) {
  const rankRow = await env.DB.prepare("SELECT value FROM settings WHERE key = 'rank'").first<{ value: string }>();
  const rank: RankSettings = rankRow ? JSON.parse(rankRow.value) : { pricePenaltyPer: 100, distancePenaltyPer: 20 };

  const { results } = await env.DB.prepare(
    `SELECT a.id, a.name, a.year, a.price, a.city, a.distance_km, a.fuel, a.credit, a.photo, a.url, a.status,
            r.total_score, r.has_ac
       FROM ads a
       JOIN reviews r ON r.id = (SELECT MAX(id) FROM reviews WHERE ad_id = a.id)
      WHERE a.status IN ('interesting', 'sent') AND a.removed_at IS NULL`,
  ).all<TopRow>();

  const ranked = results.map((a) => ({
    ...a,
    rank: Math.round(
      a.total_score -
        (a.price ?? 0) / rank.pricePenaltyPer -
        (a.distance_km ?? 300) / rank.distancePenaltyPer,
    ),
  }));
  ranked.sort((x, y) =>
    x.status === y.status ? y.rank - x.rank : x.status === "interesting" ? -1 : 1,
  );
  return { rank, ads: ranked };
}

// Queue / refused lists: everything the Mini App needs to tune the filter.
// order: queue by first seen, refused by when it was refused (newest first).
async function listByStatus(env: Env, statuses: string[], order = "a.status, a.first_seen DESC") {
  const marks = statuses.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.name, a.year, a.price, a.city, a.distance_km, a.engine, a.fuel, a.photo, a.url,
            a.status, a.status_reason, a.first_seen, a.status_at,
            (SELECT total_score FROM reviews WHERE ad_id = a.id ORDER BY id DESC LIMIT 1) AS total_score
       FROM ads a
      WHERE a.status IN (${marks}) AND a.removed_at IS NULL
      ORDER BY ${order}
      LIMIT 300`,
  ).bind(...statuses).all();
  return { ads: results };
}

// Ads gone from Turbo.az: last price and when. Left out: filter rejects (wrong cars) and the owner's 👎.
async function removed(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.name, a.year, a.price, a.city, a.distance_km, a.engine, a.fuel, a.photo, a.url,
            a.status, a.first_seen, a.removed_at,
            (SELECT price FROM price_history WHERE ad_id = a.id ORDER BY seen_at LIMIT 1) AS first_price,
            (SELECT total_score FROM reviews WHERE ad_id = a.id ORDER BY id DESC LIMIT 1) AS total_score
       FROM ads a
      WHERE a.removed_at IS NOT NULL AND a.status NOT IN ('filtered_out', 'rejected')
      ORDER BY a.removed_at DESC
      LIMIT 300`,
  ).all();
  return { ads: results };
}

// Lamp: green = last cron run fresh and clean, yellow = ran with errors, red = not running or Turbo.az fails.
const STALE_MIN = 40;

async function health(env: Env) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'health'").first<{ value: string }>();
  if (!row) return { lamp: "red", text: "Проверка ещё ни разу не запускалась" };

  const h = JSON.parse(row.value) as {
    at: string;
    idle?: string; // setup missing, some steps did not run
    queue?: number;
    scan?: { seen?: number; added?: number; passed?: number; removed?: number; errors?: string[] };
    review?: { reviewed?: number; removed?: number; errors?: string[] };
    notify?: { sent?: number; errors?: string[] };
  };
  const ageMin = Math.round((Date.now() - Date.parse(h.at)) / 60000);
  if (h.idle && !h.scan) return { lamp: "yellow", text: h.idle, at: h.at };
  const scanErrors = h.scan?.errors ?? [];
  const otherErrors = [...(h.review?.errors ?? []), ...(h.notify?.errors ?? [])];

  // Last run in one line + what is waiting for the AI.
  const when = ageMin < 1 ? "только что" : `${ageMin} мин назад`;
  const removed = (h.scan?.removed ?? 0) + (h.review?.removed ?? 0);
  let summary = `Проверка ${when}: в поиске ${h.scan?.seen ?? 0} объявл., из них появилось с прошлой проверки ${h.scan?.added ?? 0}` +
    `, разобрано ИИ ${h.review?.reviewed ?? 0}, в бот ${h.notify?.sent ?? 0}` + (removed ? `, снято ${removed}` : "") + ".";
  if (h.queue) {
    const ai = await env.DB.prepare("SELECT value FROM settings WHERE key = 'ai'").first<{ value: string }>();
    const perRun = Math.max(1, Number(ai ? JSON.parse(ai.value).adsPerRun : 2) || 2);
    const min = Math.ceil(h.queue / perRun) * 15;
    const eta = min < 60 ? `${min} мин` : `${Math.round(min / 6) / 10} ч`;
    summary += ` Ждут разбора ИИ: ${h.queue} (по ${perRun} за проход, ≈ ${eta}).`;
  }

  let lamp = "green";
  let text = summary;
  if (ageMin > STALE_MIN) {
    lamp = "red";
    text = `Проверка не запускалась ${ageMin} мин. ` + summary;
  } else if (scanErrors.length > 0 || (h.scan?.seen ?? 0) === 0) {
    lamp = "red";
    text = `Turbo.az не отдаёт данные: ${scanErrors[0] ?? "0 объявлений"}`;
  } else if (otherErrors.length > 0) {
    lamp = "yellow";
    text = `${plainError(otherErrors[0])} ` + summary;
  }
  if (h.idle && lamp === "green") {
    lamp = "yellow";
    text = `${h.idle} ` + summary;
  }
  return { lamp, text, at: h.at };
}

// Turn a raw error into one short line for the lamp.
function plainError(err: string): string {
  if (/Gemini (503|500)|недоступны/.test(err)) return "ИИ сейчас перегружен у Google, машину разберу в следующий проход.";
  if (/Gemini 429/.test(err)) return "Дневной лимит ИИ исчерпан, продолжу после сброса лимита.";
  if (/Telegram/.test(err)) return "Не удалось отправить сообщение в Telegram.";
  return err.length > 120 ? err.slice(0, 117) + "…" : err;
}

async function adDetails(env: Env, id: string) {
  const ad = await env.DB.prepare("SELECT * FROM ads WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!ad) return { error: "not found" };

  const review = await env.DB.prepare("SELECT * FROM reviews WHERE ad_id = ? ORDER BY id DESC LIMIT 1").bind(id).first();
  const { results: prices } = await env.DB.prepare(
    "SELECT price, seen_at FROM price_history WHERE ad_id = ? ORDER BY seen_at",
  ).bind(id).all();

  // Photos are stored at review time; older ads get them on first open.
  let photos: string[] = ad.photos ? JSON.parse(String(ad.photos)) : [];
  if (photos.length === 0) {
    try {
      const url = checkTurboUrl(String(ad.url));
      photos = (await parseAdPage(await fetchTurbo(url), url)).photos;
      await env.DB.prepare("UPDATE ads SET photos = ? WHERE id = ?").bind(JSON.stringify(photos), id).run();
    } catch {
      // Ad may be gone from Turbo.az: show what we have.
    }
  }
  return { ad: { ...ad, photos }, review, prices };
}

// Turbo.az calls can fail: answer with the error text instead of a crash.
async function safe(fn: () => Promise<unknown>): Promise<Response> {
  try {
    return json(await fn());
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}
