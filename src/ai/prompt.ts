// Build the review prompt from the owner's requirements (settings 'requirements').
// The owner edits only the human text; field names and ranges of the answer stay here,
// they must match SCHEMA in gemini.ts and the reviews table.

export type Weight = 0 | 1 | 2 | 3;

export interface Criterion {
  text: string;    // what to look at
  weight: Weight;  // share in total_score
}

export interface Requirements {
  role: string;     // who is looking at the car
  goal: string;     // what the buyer wants
  howTo: string;    // how strict to be
  criteria: {
    body: Criterion;
    rust: Criterion;
    accident: Criterion;
    interior: Criterion;
    ac: Criterion;
    mileage: Criterion;
    engine: Criterion;
  };
  credit: string;          // what counts as credit / barter
  mustHave: string[];      // broken -> total_score capped
  mustHaveCap: number;     // 0..100
  pluses: string[];        // nice to have
  extra: string;           // free text at the end
  summarySentences: string; // "2-4"
  wish: string;             // owner's own words the AI filled this from; not in the prompt
}

export type CriterionKey = keyof Requirements["criteria"];

// Order, answer field and fixed tail of each item.
export const ITEMS: { key: CriterionKey; field: string; title: string; tail?: string }[] = [
  { key: "body", field: "body_score (0-10)", title: "кузов" },
  { key: "rust", field: "rust_score (0-10, 10 = ржавчины нет)", title: "ржавчина" },
  { key: "accident", field: "accident_signs", title: "следы ДТП", tail: 'Если не видно, напиши "не видно".' },
  { key: "interior", field: "interior_score (0-10)", title: "салон" },
  { key: "ac", field: "has_ac", title: "кондиционер", tail: "null, если не понять." },
  { key: "mileage", field: "real_mileage_note", title: "реальный пробег" },
  { key: "engine", field: "engine_note", title: "мотор" },
];

const LEVELS: Record<Weight, string> = {
  3: "очень важно",
  2: "важно",
  1: "учитывай немного",
  0: "не влияет на оценку",
};

export function buildPrompt(r: Requirements): string {
  const out: string[] = [];
  const head = [r.role, r.goal].map((s) => s.trim()).filter(Boolean).join(" ");
  if (head) out.push(head);
  out.push("Цена и расстояние считаются отдельно, их не оценивай.");
  if (r.howTo.trim()) out.push(r.howTo.trim());

  const lines = ITEMS.map((it, i) => {
    const text = [r.criteria[it.key].text.trim(), it.tail].filter(Boolean).join(" ");
    return `${i + 1}. ${it.field}: ${text}`;
  });
  let n = ITEMS.length;
  lines.push(`${++n}. credit_possible: ${r.credit.trim() || "есть ли в тексте кредит, рассрочка или обмен."}`);

  // total_score: weights, must-haves, pluses.
  const byLevel = ([3, 2, 1, 0] as Weight[])
    .map((w) => [w, ITEMS.filter((it) => r.criteria[it.key].weight === w).map((it) => it.title)] as const)
    .filter(([, list]) => list.length > 0)
    .map(([w, list]) => `${LEVELS[w]}: ${list.join(", ")}`);
  let total = `${++n}. total_score (0-100): общая оценка машины как покупки для себя. Вес пунктов: ${byLevel.join("; ")}.`;
  const must = r.mustHave.map((s) => s.trim()).filter(Boolean);
  if (must.length) {
    total += ` Если нарушено хоть одно обязательное требование (список ниже), total_score не выше ${r.mustHaveCap}, и скажи об этом в summary.`;
  }
  const pluses = r.pluses.map((s) => s.trim()).filter(Boolean);
  if (pluses.length) total += " Плюсы из списка ниже немного поднимают оценку.";
  lines.push(total);
  lines.push(`${++n}. summary: ${r.summarySentences.trim() || "2-4"} коротких предложения по-русски. Главные плюсы, главные риски, что проверить при осмотре.`);
  out.push(lines.join("\n"));

  if (must.length) out.push("Обязательные требования:\n" + must.map((s) => `- ${s}`).join("\n"));
  if (pluses.length) out.push("Будет плюсом:\n" + pluses.map((s) => `- ${s}`).join("\n"));
  if (r.extra.trim()) out.push("Дополнительно:\n" + r.extra.trim());
  return out.join("\n\n");
}

// Clean user input. Returns requirements or a list of problems.
export function checkRequirements(body: unknown): Requirements | string[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  const text = (v: unknown, label: string, max: number, required = false): string => {
    const s = String(v ?? "").trim();
    if (s.length > max) errors.push(`${label}: не длиннее ${max} символов`);
    if (required && !s) errors.push(`${label}: заполните`);
    return s;
  };
  const list = (v: unknown, label: string): string[] => {
    const arr = (Array.isArray(v) ? v : []).map((x) => text(x, label, 300)).filter(Boolean);
    if (arr.length > 30) errors.push(`${label}: не больше 30 пунктов`);
    return arr;
  };

  const c = (b.criteria ?? {}) as Record<string, Record<string, unknown>>;
  const criteria = {} as Requirements["criteria"];
  for (const it of ITEMS) {
    const w = Number(c[it.key]?.weight);
    if (![0, 1, 2, 3].includes(w)) errors.push(`${it.title}: выберите важность`);
    criteria[it.key] = { text: text(c[it.key]?.text, it.title, 1500, true), weight: w as Weight };
  }
  const cap = Number(b.mustHaveCap);
  if (!Number.isInteger(cap) || cap < 0 || cap > 100) errors.push("Потолок оценки: число от 0 до 100");
  const sentences = text(b.summarySentences, "Длина вывода", 10);
  if (sentences && !/^\d{1,2}(-\d{1,2})?$/.test(sentences)) errors.push("Длина вывода: например 2-4");

  const r: Requirements = {
    role: text(b.role, "Кто оценивает", 500),
    goal: text(b.goal, "Что важно покупателю", 1500),
    howTo: text(b.howTo, "Как оценивать", 1500),
    criteria,
    credit: text(b.credit, "Кредит", 500),
    mustHave: list(b.mustHave, "Обязательные требования"),
    mustHaveCap: cap,
    pluses: list(b.pluses, "Плюсы"),
    extra: text(b.extra, "Дополнительно", 3000),
    summarySentences: sentences || "2-4",
    wish: text(b.wish, "Описание своими словами", 3000),
  };
  return errors.length ? errors : r;
}
