// Cron job: run every enabled search, store new ads, track prices.

import type { Env } from "../env";
import { runSearch } from "../turbo/search";
import { checkTurboUrl, fetchTurbo } from "../turbo/fetch";
import { parseAdPage } from "../turbo/parse-ad";
import type { ListingCard } from "../turbo/parse-list";
import { checkCard, cityOf, type FilterSettings } from "./filter";

export interface ScanResult {
  searches: number;
  seen: number;
  added: number;
  passed: number;
  priceChanged: number;
  removed: number;  // marked as gone from Turbo.az
  outOfSearch: number; // still on sale, but no search finds it any more
  returned: number; // was gone, came back
  removedCheck?: string; // why removed ads were not checked this run
  errors: string[];
}

// Full scans in a row without the ad before its page is checked.
const MISSES_TO_CHECK = 2;
// Ad pages checked per run. Keeps the cron under the Workers subrequest limit.
const PAGE_CHECKS_PER_RUN = 3;

export async function scanAll(env: Env): Promise<ScanResult> {
  const result: ScanResult = {
    searches: 0, seen: 0, added: 0, passed: 0, priceChanged: 0, removed: 0, outOfSearch: 0, returned: 0, errors: [],
  };
  const runStart = new Date().toISOString();
  let allComplete = true;
  const filter = await loadFilter(env);
  const cities = await loadCities(env);
  const { results: searches } = await env.DB.prepare(
    "SELECT id, url FROM searches WHERE enabled = 1",
  ).all<{ id: number; url: string }>();

  for (const s of searches) {
    const now = new Date().toISOString();
    try {
      const { cards, complete } = await runSearch(s.url);
      result.searches++;
      if (!complete) {
        allComplete = false;
        result.removedCheck = `search ${s.id}: more pages than the page limit, removed ads not checked`;
      }
      for (const card of cards) {
        result.seen++;
        await saveCard(env, s.id, card, filter, cities, now, result);
      }
      await env.DB.prepare("UPDATE searches SET last_run = ?, last_error = NULL WHERE id = ?").bind(now, s.id).run();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      allComplete = false;
      result.errors.push(`search ${s.id}: ${msg}`);
      await env.DB.prepare("UPDATE searches SET last_run = ?, last_error = ? WHERE id = ?").bind(now, msg, s.id).run();
    }
  }

  // Only after a clean full scan: a missing ad is really missing, not lost by an error.
  if (searches.length > 0 && allComplete && result.seen > 0) {
    await markMissing(env, runStart, result);
  } else {
    result.removedCheck ??= "skipped: scan had errors or saw nothing";
  }
  return result;
}

// Ads no search found: count misses, then open the page to tell "sold" from "out of search"
// (a search was narrowed). Out-of-search ads stay in the lists and are no longer tracked.
async function markMissing(env: Env, runStart: string, result: ScanResult): Promise<void> {
  await env.DB.prepare(
    `UPDATE ads SET missed = missed + 1
      WHERE removed_at IS NULL AND last_seen < ?
        AND search_id IN (SELECT id FROM searches WHERE enabled = 1)`,
  ).bind(runStart).run();

  const { results } = await env.DB.prepare(
    `SELECT id, url FROM ads
      WHERE removed_at IS NULL AND missed >= ? AND search_id IS NOT NULL
      ORDER BY last_seen LIMIT ?`,
  ).bind(MISSES_TO_CHECK, PAGE_CHECKS_PER_RUN).all<{ id: string; url: string }>();

  for (const ad of results) {
    let gone: boolean;
    try {
      const url = checkTurboUrl(ad.url);
      gone = (await parseAdPage(await fetchTurbo(url), url)).removed;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/Turbo\.az answered (404|410)/.test(msg)) {
        result.errors.push(`check ${ad.id}: ${msg}`);
        continue; // try again next run
      }
      gone = true;
    }
    if (gone) {
      // Removal date = last time the ad was seen on sale.
      await env.DB.prepare("UPDATE ads SET removed_at = last_seen WHERE id = ?").bind(ad.id).run();
      result.removed++;
    } else {
      await env.DB.prepare("UPDATE ads SET search_id = NULL, missed = 0 WHERE id = ?").bind(ad.id).run();
      result.outOfSearch++;
    }
  }
}

async function saveCard(
  env: Env,
  searchId: number,
  card: ListingCard,
  filter: FilterSettings,
  cities: Map<string, number>,
  now: string,
  result: ScanResult,
): Promise<void> {
  const existing = await env.DB.prepare("SELECT price, removed_at FROM ads WHERE id = ?")
    .bind(card.id)
    .first<{ price: number | null; removed_at: string | null }>();

  if (existing) {
    if (existing.removed_at) result.returned++;
    const stmts = [
      env.DB.prepare("UPDATE ads SET last_seen = ?, price = ?, missed = 0, removed_at = NULL, search_id = ? WHERE id = ?")
        .bind(now, card.price, searchId, card.id),
    ];
    if (card.price !== null && card.price !== existing.price) {
      stmts.push(env.DB.prepare("INSERT INTO price_history (ad_id, price, seen_at) VALUES (?, ?, ?)").bind(card.id, card.price, now));
      result.priceChanged++;
    }
    await env.DB.batch(stmts);
    return;
  }

  const city = cityOf(card.place);
  const distance = city !== null ? cities.get(city) ?? null : null;
  const reason = checkCard(card, filter, distance);
  const status = reason ? "filtered_out" : "new";

  const stmts = [
    env.DB.prepare(
      `INSERT INTO ads (id, url, search_id, name, engine, year, mileage_km, price, currency,
                        city, distance_km, photo, status, status_reason, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      card.id, card.url, searchId, card.name, card.engine, card.year, card.mileageKm, card.price, card.currency,
      city, distance, card.photo, status, reason, now, now,
    ),
  ];
  if (card.price !== null) {
    stmts.push(env.DB.prepare("INSERT INTO price_history (ad_id, price, seen_at) VALUES (?, ?, ?)").bind(card.id, card.price, now));
  }
  await env.DB.batch(stmts);
  result.added++;
  if (!reason) result.passed++;
}

export async function loadFilter(env: Env): Promise<FilterSettings> {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'filter'").first<{ value: string }>();
  if (!row) throw new Error("settings 'filter' is missing");
  return JSON.parse(row.value) as FilterSettings;
}

async function loadCities(env: Env): Promise<Map<string, number>> {
  const { results } = await env.DB.prepare("SELECT name, distance_km FROM cities").all<{ name: string; distance_km: number }>();
  return new Map(results.map((r) => [r.name, r.distance_km]));
}
