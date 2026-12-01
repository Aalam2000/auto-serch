// After the filter or notify settings change: apply them to ads already in the DB.
// Only automatic statuses move. Owner marks (interesting / rejected) and sent ads stay.

import type { Env } from "../env";
import { checkCard, checkEngine, litersOf } from "./filter";
import { loadFilter } from "./scan";
import { tierReason, type NotifySettings } from "../notify/notify";

export interface RecheckResult {
  reopened: number;    // filtered_out -> new
  filteredOut: number; // new -> filtered_out
  unskipped: number;   // skipped -> reviewed (will be sent)
  skipped: number;     // reviewed -> skipped
}

interface AdRow {
  id: string;
  url: string;
  name: string;
  engine: string | null;
  year: number | null;
  price: number | null;
  currency: string | null;
  city: string | null;
  distance_km: number | null;
  fuel: string | null;
  status: string;
  status_reason: string | null;
}

export async function recheckAds(env: Env): Promise<RecheckResult> {
  const result: RecheckResult = { reopened: 0, filteredOut: 0, unskipped: 0, skipped: 0 };
  // No filter (after "clear all"): there are no ads to move either.
  const hasFilter = await env.DB.prepare("SELECT 1 FROM settings WHERE key = 'filter'").first();
  if (!hasFilter) return result;
  const filter = await loadFilter(env);
  const stmts: D1PreparedStatement[] = [];
  const setStatus = (id: string, status: string, reason: string | null) =>
    stmts.push(env.DB.prepare("UPDATE ads SET status = ?, status_reason = ? WHERE id = ?").bind(status, reason, id));

  // 1. Filter: same checks as the scan (card) and the review (engine, when fuel is known).
  const { results: ads } = await env.DB.prepare(
    `SELECT id, url, name, engine, year, price, currency, city, distance_km, fuel, status, status_reason
       FROM ads WHERE removed_at IS NULL AND status IN ('new', 'filtered_out')`,
  ).all<AdRow>();
  for (const a of ads) {
    const card = {
      id: a.id, url: a.url, name: a.name, price: a.price, currency: a.currency, year: a.year,
      engine: a.engine, mileageKm: null, place: a.city, photo: null,
    };
    let reason = checkCard(card, filter, a.distance_km);
    if (!reason && a.fuel) reason = checkEngine(a.name, a.fuel, litersOf(a.engine), a.year, filter);

    if (a.status === "filtered_out" && !reason) {
      setStatus(a.id, "new", null);
      result.reopened++;
    } else if (a.status === "new" && reason) {
      setStatus(a.id, "filtered_out", reason);
      result.filteredOut++;
    } else if (a.status === "filtered_out" && reason !== a.status_reason) {
      setStatus(a.id, "filtered_out", reason); // keep the reason up to date
    }
  }

  // 2. Notify tiers: AI-scored ads that were not sent yet.
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'notify'").first<{ value: string }>();
  if (row) {
    const notify = JSON.parse(row.value) as NotifySettings;
    const { results: scored } = await env.DB.prepare(
      `SELECT a.id, a.distance_km, a.status, r.total_score
         FROM ads a JOIN reviews r ON r.id = (SELECT MAX(id) FROM reviews WHERE ad_id = a.id)
        WHERE a.removed_at IS NULL AND a.status IN ('skipped', 'reviewed')`,
    ).all<{ id: string; distance_km: number | null; status: string; total_score: number }>();
    for (const a of scored) {
      const why = tierReason(notify, a.distance_km, a.total_score);
      if (a.status === "skipped" && !why) {
        setStatus(a.id, "reviewed", null);
        result.unskipped++;
      } else if (a.status === "reviewed" && why) {
        setStatus(a.id, "skipped", why);
        result.skipped++;
      }
    }
  }

  // D1 batch limit is generous, but keep chunks small.
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return result;
}
