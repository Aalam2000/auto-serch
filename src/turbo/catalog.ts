// Turbo.az search form lists: makes, models, fuel, gearbox, engine volume.
// Read from the search page, cached in settings 'turbo_catalog' for a week.

import type { Env } from "../env";
import { checkTurboUrl, fetchTurbo } from "./fetch";
import { clean } from "./parse-list";

export interface Option {
  value: string;
  label: string;
}

export interface ModelOption extends Option {
  make: string;          // make id
  group?: string;        // "7" -> belongs to "group7"
  count?: number;        // ads on Turbo.az now
}

export interface Catalog {
  at: string;
  makes: Option[];
  models: ModelOption[];
  fuels: Option[];
  gearboxes: Option[];
  volumes: Option[]; // cm³
}

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// form field -> catalog list
const LISTS: Record<string, keyof Omit<Catalog, "at">> = {
  "q[make][]": "makes",
  "q[model][]": "models",
  "q[fuel_type][]": "fuels",
  "q[transmission][]": "gearboxes",
  "q[engine_volume_from]": "volumes",
};

export async function getCatalog(env: Env, refresh = false): Promise<Catalog> {
  if (!refresh) {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'turbo_catalog'").first<{ value: string }>();
    if (row) {
      const cached = JSON.parse(row.value) as Catalog;
      if (Date.now() - Date.parse(cached.at) < MAX_AGE_MS) return cached;
    }
  }
  const catalog = await loadCatalog();
  if (catalog.makes.length === 0) throw new Error("Turbo.az: не удалось прочитать список марок");
  await env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('turbo_catalog', ?)")
    .bind(JSON.stringify(catalog)).run();
  return catalog;
}

async function loadCatalog(): Promise<Catalog> {
  const catalog: Catalog = { at: new Date().toISOString(), makes: [], models: [], fuels: [], gearboxes: [], volumes: [] };
  let list: keyof Omit<Catalog, "at"> | null = null;
  let current: ModelOption | null = null;

  const url = checkTurboUrl("https://ru.turbo.az/autos");
  await new HTMLRewriter()
    .on("select", {
      element(el) {
        list = LISTS[el.getAttribute("name") ?? ""] ?? null;
        el.onEndTag(() => { list = null; });
      },
    })
    .on("select option", {
      element(el) {
        current = null;
        const value = el.getAttribute("value");
        if (!list || !value) return;
        const opt: ModelOption = { value, label: "", make: el.getAttribute("class") ?? "" };
        const group = el.getAttribute("data-group");
        const count = el.getAttribute("data-count");
        if (group) opt.group = group;
        if (count) opt.count = Number(count);
        if (list !== "models") {
          catalog[list].push({ value, label: "" });
          current = catalog[list][catalog[list].length - 1] as ModelOption;
        } else {
          catalog.models.push(opt);
          current = opt;
        }
      },
      text(t) {
        if (current) current.label += t.text;
      },
    })
    .transform(await fetchTurbo(url))
    .arrayBuffer();

  for (const key of Object.values(LISTS)) {
    for (const o of catalog[key]) o.label = clean(o.label);
  }
  return catalog;
}
