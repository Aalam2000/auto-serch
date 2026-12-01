// Settings page of the Mini App.

import type { Env } from "../env";
import { checkTurboUrl } from "../turbo/fetch";
import { runSearch } from "../turbo/search";
import { recheckAds } from "../scan/recheck";
import { buildPrompt, checkRequirements, type Requirements } from "../ai/prompt";
import { draftRequirements } from "../ai/draft";
import { testReview } from "../review/review";
import { getCatalog } from "../turbo/catalog";
import type { EngineRule, FilterSettings } from "../scan/filter";

// settings keys shown on the page; value is JSON except 'prompt'.
const JSON_KEYS = ["filter", "notify", "ai", "rank", "requirements"] as const;

export async function getSettings(env: Env) {
  const [searches, rows, cities] = await Promise.all([
    env.DB.prepare("SELECT id, name, url, enabled, last_run, last_error FROM searches ORDER BY id").all(),
    env.DB.prepare(
      `SELECT key, value FROM settings WHERE key IN (${[...JSON_KEYS, "prompt"].map(() => "?").join(", ")})`,
    ).bind(...JSON_KEYS, "prompt").all<{ key: string; value: string }>(),
    env.DB.prepare("SELECT COUNT(*) AS n, MAX(distance_km) AS maxKm FROM cities").first<{ n: number; maxKm: number }>(),
  ]);

  const byKey = new Map(rows.results.map((r) => [r.key, r.value]));
  const parsed: Record<string, unknown> = {};
  for (const k of JSON_KEYS) {
    const v = byKey.get(k);
    parsed[k] = v ? JSON.parse(v) : null;
  }
  return {
    searches: searches.results,
    ...parsed,
    prompt: byKey.get("prompt") ?? "",
    cities: { count: cities?.n ?? 0, maxKm: cities?.maxKm ?? 0 },
  };
}

// ---- Search and filter: one form, one source for every value.
// The page edits the main search (lowest id) and the filter together. Price, fuel and engine
// volume are written into the Turbo.az link from the filter, so the two cannot disagree.

const FUELS = ["Бензин", "Дизель", "Газ", "Гибрид", "Электро", "Плагин-Гибрид", "Дизель-Гибрид", "Водородный"];

// Link params that come from the filter, not from the form.
const SYNCED = ["q[price_from]", "q[price_to]", "q[currency]", "q[fuel_type][]", "q[engine_volume_from]", "q[engine_volume_to]"];

interface Checker {
  errors: string[];
  num(v: unknown, label: string, min: number, max: number): number;
  regex(v: unknown, label: string): string;
}

function checker(): Checker {
  const errors: string[] = [];
  return {
    errors,
    num(v, label, min, max) {
      const x = Number(v);
      if (v === "" || v === null || v === undefined || !Number.isFinite(x) || x < min || x > max) {
        errors.push(`${label}: число от ${min} до ${max}`);
      }
      return x;
    },
    regex(v, label) {
      const s = String(v ?? "").trim();
      try {
        new RegExp(s);
      } catch {
        errors.push(`${label}: ошибка в шаблоне`);
      }
      return s;
    },
  };
}

function checkFilter(f: Record<string, unknown>, old: Record<string, unknown>, c: Checker): FilterSettings {
  const liters = (v: unknown, label: string): number[] => {
    const list = Array.isArray(v) ? v.map(Number) : [];
    if (list.length === 0 || list.some((x) => !Number.isFinite(x) || x <= 0 || x > 10)) {
      c.errors.push(`${label}: объёмы через запятую, например 2.0, 2.5`);
    }
    return [...new Set(list.map((x) => Math.round(x * 10) / 10))].sort((a, b) => a - b);
  };
  const engines: EngineRule[] = (Array.isArray(f.engines) ? f.engines : []).map((e: Record<string, unknown>, i: number) => {
    const label = String(e.label ?? "").trim() || `Мотор ${i + 1}`;
    const fuel = String(e.fuel ?? "");
    if (!FUELS.includes(fuel)) c.errors.push(`${label}: выберите топливо`);
    const rule: EngineRule = { label, fuel, liters: liters(e.liters, label) };
    if (e.yearFrom !== undefined && e.yearFrom !== null && e.yearFrom !== "") {
      rule.yearFrom = c.num(e.yearFrom, `${label}, год от`, 1900, 2100);
    }
    const pattern = String(e.namePattern ?? "").trim();
    if (pattern) rule.namePattern = c.regex(pattern, `${label}, шаблон`);
    return rule;
  });
  if (engines.length === 0) c.errors.push("Нужен хотя бы один подходящий мотор");
  return {
    ...(old as unknown as FilterSettings), // keeps fields the page does not edit
    currency: "₼",
    maxPrice: c.num(f.maxPrice, "Цена до", 100, 10_000_000),
    maxDistanceKm: c.num(f.maxDistanceKm, "Расстояние до", 0, 2000),
    namePattern: c.regex(f.namePattern, "Шаблон названия"),
    // Card check uses every volume any engine rule allows.
    listLiters: [...new Set(engines.flatMap((e) => e.liters))].sort((a, b) => a - b),
    engines,
  };
}

// Form link + filter -> final Turbo.az link.
async function syncUrl(env: Env, raw: unknown, f: FilterSettings): Promise<string> {
  let url: URL;
  try {
    url = checkTurboUrl(String(raw ?? ""));
  } catch {
    throw new Error("Ссылка должна вести на turbo.az");
  }
  if (url.pathname !== "/autos") throw new Error("Нужна ссылка на поиск: turbo.az/autos?...");
  const p = url.searchParams;
  for (const k of SYNCED) p.delete(k);
  p.set("q[price_to]", String(f.maxPrice));
  p.set("q[currency]", "azn");
  const fuels = new Set(f.engines.map((e) => e.fuel));
  const catalog = await getCatalog(env);
  for (const o of catalog.fuels) if (fuels.has(o.label)) p.append("q[fuel_type][]", o.value);
  // ±100 cm³: "2.0 л" is often 1997 cm³. The exact check is the card filter (listLiters).
  if (f.listLiters.length) {
    p.set("q[engine_volume_from]", String(Math.round(Math.min(...f.listLiters) * 10) * 100 - 100));
    p.set("q[engine_volume_to]", String(Math.round(Math.max(...f.listLiters) * 10) * 100 + 100));
  }
  if (!p.get("q[sort]")) p.set("q[sort]", "price_asc");
  return url.toString();
}

async function mainSearch(env: Env) {
  return env.DB.prepare("SELECT id, name FROM searches ORDER BY id LIMIT 1").first<{ id: number; name: string }>();
}

export async function saveSearchAndFilter(env: Env, body: Record<string, unknown>) {
  const c = checker();
  const name = String(body.name ?? "").trim();
  if (!name || name.length > 100) c.errors.push("Название: от 1 до 100 символов");
  const filter = checkFilter((body.filter ?? {}) as Record<string, unknown>, await loadJson(env, "filter"), c);
  if (c.errors.length) return { error: c.errors.join("; ") };
  let url: string;
  try {
    url = await syncUrl(env, body.url, filter);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const enabled = body.enabled === false ? 0 : 1;

  const main = await mainSearch(env);
  await env.DB.batch([
    main
      ? env.DB.prepare("UPDATE searches SET name = ?, url = ?, enabled = ? WHERE id = ?").bind(name, url, enabled, main.id)
      : env.DB.prepare("INSERT INTO searches (name, url, enabled) VALUES (?, ?, ?)").bind(name, url, enabled),
    putSetting(env, "filter", filter),
  ]);
  return { ok: true, url, recheck: await recheckAds(env) };
}

// Try the search before saving: how many ads it finds now.
export async function checkSearchUrl(env: Env, body: Record<string, unknown>) {
  const c = checker();
  const filter = checkFilter((body.filter ?? {}) as Record<string, unknown>, {}, c);
  if (c.errors.length) return { error: c.errors.join("; ") };
  const url = await syncUrl(env, body.url, filter);
  const { cards, pages, complete } = await runSearch(url);
  return {
    url, count: cards.length, pages, complete,
    sample: cards.slice(0, 5).map((x) => `${x.name}, ${x.year ?? "?"}, ${x.engine ?? "?"}, ${x.price ?? "?"} ${x.currency ?? ""}`),
  };
}

// ---- Notify tiers and rank.

export async function saveNotify(env: Env, body: Record<string, unknown>) {
  const c = checker();
  const n = (body.notify ?? {}) as Record<string, unknown>;
  const r = (body.rank ?? {}) as Record<string, unknown>;
  const tiers = (Array.isArray(n.tiers) ? n.tiers : []).map((t: Record<string, unknown>, i: number) => ({
    maxKm: c.num(t.maxKm, `Порог ${i + 1}, км`, 0, 2000),
    minScore: c.num(t.minScore, `Порог ${i + 1}, оценка`, 0, 100),
  })).sort((a, b) => a.maxKm - b.maxKm);
  if (tiers.length === 0) c.errors.push("Нужен хотя бы один порог отправки");
  const notify = {
    tiers,
    unknownDistanceKm: c.num(n.unknownDistanceKm, "Неизвестный город, км", 0, 2000),
    perRun: c.num(n.perRun, "Машин за проход", 1, 20),
  };
  const rank = {
    pricePenaltyPer: c.num(r.pricePenaltyPer, "Штраф за цену", 1, 100_000),
    distancePenaltyPer: c.num(r.distancePenaltyPer, "Штраф за расстояние", 1, 10_000),
  };
  if (c.errors.length) return { error: c.errors.join("; ") };
  await env.DB.batch([putSetting(env, "notify", notify), putSetting(env, "rank", rank)]);
  return { ok: true, recheck: await recheckAds(env) };
}

function putSetting(env: Env, key: string, value: unknown) {
  return env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, JSON.stringify(value));
}

async function loadJson(env: Env, key: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first<{ value: string }>();
  return row ? JSON.parse(row.value) : {};
}

// ---- AI: requirements -> prompt, models and limits.

export async function previewPrompt(body: { requirements?: unknown }) {
  const r = checkRequirements(body.requirements);
  return Array.isArray(r) ? { error: r.join("; ") } : { prompt: buildPrompt(r) };
}

// Run the new prompt on one ad; nothing is saved.
export async function testPrompt(env: Env, body: { requirements?: unknown; adId?: unknown }) {
  const r = checkRequirements(body.requirements);
  if (Array.isArray(r)) return { error: r.join("; ") };
  const adId = String(body.adId ?? "");
  if (!/^\d+$/.test(adId)) return { error: "Выберите машину" };
  return testReview(env, adId, buildPrompt(r));
}

export async function saveAi(env: Env, body: { requirements?: unknown; ai?: Record<string, unknown> }) {
  const r = checkRequirements(body.requirements);
  const errors = Array.isArray(r) ? [...r] : [];
  const a = body.ai ?? {};
  const models = (Array.isArray(a.models) ? a.models : []).map((m) => String(m).trim()).filter(Boolean);
  if (models.length === 0 || models.length > 5 || models.some((m) => !/^[a-z0-9][a-z0-9.\-]{1,60}$/.test(m))) {
    errors.push("Модели ИИ: от 1 до 5 названий, например gemini-3.5-flash-lite");
  }
  const int = (v: unknown, label: string, min: number, max: number) => {
    const x = Number(v);
    if (!Number.isInteger(x) || x < min || x > max) errors.push(`${label}: целое от ${min} до ${max}`);
    return x;
  };
  const old = await loadJson(env, "ai");
  const { model: _old, ...rest } = old; // drop the old single-model field
  const ai = { ...rest, models, adsPerRun: int(a.adsPerRun, "Машин за проход", 1, 5), maxPhotos: int(a.maxPhotos, "Фото", 1, 20) };
  if (errors.length || Array.isArray(r)) return { error: errors.join("; ") };

  const prompt = buildPrompt(r);
  const put = (key: string, value: string) =>
    env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").bind(key, value);
  await env.DB.batch([put("requirements", JSON.stringify(r)), put("prompt", prompt), put("ai", JSON.stringify(ai))]);
  return { ok: true };
}

// Owner's words -> filled requirements form. Nothing is saved.
export async function draftPrompt(env: Env, body: { wish?: unknown; requirements?: unknown }) {
  const wish = String(body.wish ?? "").trim();
  if (!wish) return { error: "Опишите своими словами, что ищете" };
  if (wish.length > 3000) return { error: "Описание: не длиннее 3000 символов" };
  // Current form (may be unsaved) is the base for edits; an empty form means "write from scratch".
  const cur = body.requirements ? checkRequirements(body.requirements) : null;
  const ai = await loadJson(env, "ai");
  const models = (ai.models as string[] | undefined) ?? (ai.model ? [String(ai.model)] : []);
  if (models.length === 0) return { error: "Не заданы модели ИИ" };
  const requirements = await draftRequirements(
    env.GEMINI_API_KEY, models, wish, Array.isArray(cur) ? null : (cur as Requirements | null), await carContext(env),
  );
  return { requirements };
}

// "Mercedes-Benz: E-Class, 190; 1991-1995; motors: ..." from the main search, for the AI.
async function carContext(env: Env): Promise<string> {
  const search = await env.DB.prepare("SELECT name, url FROM searches ORDER BY id LIMIT 1").first<{ name: string; url: string }>();
  if (!search) return "";
  const p = new URL(search.url).searchParams;
  const out = [search.name];
  try {
    const c = await getCatalog(env);
    const names = (list: { value: string; label: string }[], key: string) =>
      p.getAll(key).map((v) => list.find((o) => o.value === v)?.label).filter(Boolean).join(", ");
    const makes = names(c.makes, "q[make][]"), models = names(c.models, "q[model][]");
    if (makes) out.push(`марка ${makes}` + (models ? `, модели ${models}` : ""));
  } catch {
    // catalog is only for names
  }
  const y1 = p.get("q[year_from]"), y2 = p.get("q[year_to]");
  if (y1 || y2) out.push(`годы ${y1 || "…"}–${y2 || "…"}`);
  const f = (await loadJson(env, "filter")) as unknown as Partial<FilterSettings>;
  if (f.engines?.length) out.push("моторы: " + f.engines.map((e) => e.label).join(", "));
  return out.join("; ");
}
