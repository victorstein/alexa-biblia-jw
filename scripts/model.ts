// The Alexa interaction model, built from the book list. scripts/gen-models.ts
// writes it to models/<locale>.json; test/model.test.ts fails if those are stale.
import { BOOKS, synonyms } from "../src/books.ts";

export const INVOCATION = "lector bíblico";
export const LOCALES = ["es-US", "es-MX", "es-ES"] as const;

const PREFIXES = ["", "pon ", "lee ", "léeme ", "reproduce ", "quiero escuchar ", "escuchar ", "leer "];

const PATTERNS = [
  "{book}",
  "el libro de {book}",
  "{book} {chapter}",
  "{book} capítulo {chapter}",
  "el capítulo {chapter} de {book}",
  "{book} {chapter} versículo {verse}",
  "{book} capítulo {chapter} versículo {verse}",
  "{book} capítulo {chapter} desde el versículo {verse}",
  "{book} capítulos {chapter} al {toChapter}",
  "{book} del capítulo {chapter} al {toChapter}",
  "{book} capítulo {chapter} al {toChapter}",
  "{book} del {chapter} al {toChapter}",
];

function samples(): string[] {
  const out = new Set<string>();
  for (const prefix of PREFIXES) for (const p of PATTERNS) out.add(`${prefix}${p}`);
  return [...out];
}

function stripParens(name: string): string {
  return name.replace(/\s*\(.*\)$/, "");
}

export function model() {
  return {
    interactionModel: {
      languageModel: {
        invocationName: INVOCATION,
        intents: [
          {
            name: "PlayIntent",
            slots: [
              { name: "book", type: "BIBLE_BOOK" },
              { name: "chapter", type: "AMAZON.NUMBER" },
              { name: "verse", type: "AMAZON.NUMBER" },
              { name: "toChapter", type: "AMAZON.NUMBER" },
            ],
            samples: samples(),
          },
          ...[
            "AMAZON.CancelIntent",
            "AMAZON.HelpIntent",
            "AMAZON.StopIntent",
            "AMAZON.NavigateHomeIntent",
            "AMAZON.FallbackIntent",
            "AMAZON.PauseIntent",
            "AMAZON.ResumeIntent",
            "AMAZON.NextIntent",
            "AMAZON.PreviousIntent",
            "AMAZON.StartOverIntent",
            "AMAZON.RepeatIntent",
            "AMAZON.LoopOnIntent",
            "AMAZON.LoopOffIntent",
            "AMAZON.ShuffleOnIntent",
            "AMAZON.ShuffleOffIntent",
          ].map((name) => ({ name, samples: [] as string[] })),
        ],
        types: [
          {
            name: "BIBLE_BOOK",
            values: BOOKS.map((b) => {
              const value = stripParens(b.es);
              return {
                id: String(b.num),
                name: { value, synonyms: synonyms(b, "es").filter((s) => s !== value && !s.includes("(")) },
              };
            }),
          },
        ],
      },
    },
  };
}

export function modelText(): string {
  return `${JSON.stringify(model(), null, 2)}\n`;
}
