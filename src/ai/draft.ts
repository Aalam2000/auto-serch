// Fill the requirements form from the owner's own words (one Gemini call).
// The result is only a draft: the page shows it, the owner checks and saves.

import { askJson, withFallback } from "./gemini";
import { checkRequirements, ITEMS, type Requirements } from "./prompt";

const STR = { type: "STRING" };
const CRITERION = {
  type: "OBJECT",
  properties: { text: STR, weight: { type: "INTEGER" } },
  required: ["text", "weight"],
};

const SCHEMA = {
  type: "OBJECT",
  properties: {
    role: STR,
    goal: STR,
    howTo: STR,
    criteria: {
      type: "OBJECT",
      properties: Object.fromEntries(ITEMS.map((it) => [it.key, CRITERION])),
      required: ITEMS.map((it) => it.key),
    },
    credit: STR,
    mustHave: { type: "ARRAY", items: STR },
    mustHaveCap: { type: "INTEGER" },
    pluses: { type: "ARRAY", items: STR },
    extra: STR,
    summarySentences: STR,
  },
  required: ["role", "goal", "howTo", "criteria", "credit", "mustHave", "mustHaveCap", "pluses", "extra", "summarySentences"],
};

const GUIDE = `Ты помогаешь настроить ИИ-оценщика объявлений о продаже б/у машин на Turbo.az (Азербайджан).
Оценщик видит текст объявления и фото и по каждому пункту ниже даёт ответ, затем ставит общую оценку 0-100.
По описанию покупателя заполни его требования. Поля ответа:
- role: кто оценивает, одно предложение (например «Ты опытный автоэксперт по старым Mercedes.»).
- goal: что ищет покупатель и зачем, 1-3 предложения.
- howTo: как оценивать: насколько строго, что делать, если фото мало или не видно.
- criteria: для каждого пункта text — на что конкретно смотреть у этой машины (типичные слабые места модели), weight — важность: 3 очень важно, 2 важно, 1 немного, 0 не влияет.
  ${ITEMS.map((it) => `${it.key} — ${it.title}`).join("; ")}.
- credit: что в тексте считать кредитом, рассрочкой или обменом.
- mustHave: обязательные требования, по одному коротко. Только то, что можно понять по объявлению и фото.
- mustHaveCap: оценка не выше этого числа, если нарушено обязательное требование (обычно 20-40).
- pluses: что будет плюсом, по одному коротко.
- extra: другие указания оценщику, можно пусто.
- summarySentences: длина вывода, например "2-4".
Цена и расстояние считаются отдельно: не упоминай их.
Пиши по-русски, коротко и конкретно. Не добавляй требований, которых покупатель не просил, кроме знаний о слабых местах модели.`;

export async function draftRequirements(
  apiKey: string,
  models: string[],
  wish: string,
  current: Requirements | null,
  car: string,
): Promise<Requirements> {
  const parts = [GUIDE];
  if (car) parts.push(`Что сейчас ищется на Turbo.az: ${car}`);
  if (current) {
    const { wish: _w, ...rest } = current;
    parts.push(
      "Текущие требования (JSON):\n" + JSON.stringify(rest) +
      "\nЕсли описание — поправка к ним, меняй только то, о чём просят. Если описание про другую машину или другие цели — пиши заново.",
    );
  }
  parts.push("Описание покупателя:\n" + wish);

  const { value } = await withFallback(models, (m) =>
    askJson<Record<string, unknown>>(apiKey, m, [{ text: parts.join("\n\n") }], SCHEMA, 0.4),
  );
  // Keep the answer within the form's limits.
  const c = (value.criteria ?? {}) as Record<string, { text?: unknown; weight?: unknown }>;
  for (const it of ITEMS) {
    const w = Math.round(Number(c[it.key]?.weight));
    c[it.key] = { text: c[it.key]?.text || it.title, weight: Number.isFinite(w) ? Math.min(3, Math.max(0, w)) : 1 };
  }
  const cap = Math.round(Number(value.mustHaveCap));
  const r = checkRequirements({
    ...value,
    criteria: c,
    mustHaveCap: Number.isFinite(cap) ? Math.min(100, Math.max(0, cap)) : 30,
    summarySentences: /^\d{1,2}(-\d{1,2})?$/.test(String(value.summarySentences ?? "")) ? value.summarySentences : "2-4",
    wish,
  });
  if (Array.isArray(r)) throw new Error("ИИ ответил не по форме: " + r.join("; "));
  return r;
}
