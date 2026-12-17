// The Alexa interaction model, built from the book list. scripts/gen-models.ts
// writes it to models/<locale>.json; test/model.test.ts fails if those are stale.
import { BOOKS, synonyms } from "../src/books.ts";

export const INVOCATION = "lector bíblico";
export const LOCALES = ["es-US", "es-MX", "es-ES"] as const;

// "Alexa, pídele a lector bíblico que lea …" arrives as "que lea …".
const PREFIXES = [
  "", "pon ", "lee ", "léeme ", "reproduce ", "quiero escuchar ", "escuchar ", "leer ",
  "que lea ", "que leas ", "que me lea ", "que me leas ", "que ponga ", "que pongas ",
];

// Whole book, chapters, one verse ("Ezequiel seis versículo tres", "Ezequiel seis dos
// puntos tres") and a verse range that stops at the last verse ("del tres al seis").
const PLAY_PATTERNS = [
  "{book}",
  "{book} {chapter}",
  "{book} capítulo {chapter}",
  "el capítulo {chapter} de {book}",
  "{book} capítulos {chapter} al {toChapter}",
  "{book} del capítulo {chapter} al {toChapter}",
  "{book} capítulo {chapter} al {toChapter}",
  "{book} {chapter} versículo {verse}",
  "{book} {chapter} {verse}",
  "{book} capítulo {chapter} {verse}",
  "{book} capítulo {chapter} versículo {verse}",
  "{book} {chapter} dos puntos {verse}",
  "{book} versículo {verse}",
  "el versículo {verse} de {book} {chapter}",
  "el versículo {verse} del capítulo {chapter} de {book}",
  "{book} {chapter} versículos {verse} al {toVerse}",
  "{book} {chapter} versículos del {verse} al {toVerse}",
  "{book} {chapter} del versículo {verse} al {toVerse}",
  "{book} {chapter} versículo {verse} al {toVerse}",
  "{book} capítulo {chapter} versículos {verse} al {toVerse}",
  "{book} capítulo {chapter} versículos del {verse} al {toVerse}",
  "{book} capítulo {chapter} del versículo {verse} al {toVerse}",
  "{book} capítulo {chapter} versículo {verse} al {toVerse}",
  "{book} capítulo {chapter} versículos {verse} a {toVerse}",
  "{book} {chapter} dos puntos {verse} al {toVerse}",
  "{book} {chapter} dos puntos {verse} a {toVerse}",
  "{book} versículos {verse} al {toVerse}",
  "{book} versículos del {verse} al {toVerse}",
  "{book} {chapter} del {verse} al {toVerse}",
  "{book} {chapter} de {verse} a {toVerse}",
  "{book} {chapter} {verse} al {toVerse}",
  "{book} capítulo {chapter} del {verse} al {toVerse}",
  "{book} capítulo {chapter} de {verse} a {toVerse}",
  "{book} capítulo {chapter} {verse} al {toVerse}",
  "los versículos {verse} al {toVerse} de {book} {chapter}",
  "los versículos del {verse} al {toVerse} de {book} capítulo {chapter}",
];

// Answers to "¿Qué capítulo de …?": the book waits in the session.
const FOLLOW_UP_PATTERNS = [
  "{chapter}",
  "capítulo {chapter}",
  "el capítulo {chapter}",
  "el {chapter}",
  "{chapter} versículo {verse}",
  "capítulo {chapter} versículo {verse}",
  "capítulo {chapter} {verse}",
  "{chapter} del {verse} al {toVerse}",
  "capítulo {chapter} del {verse} al {toVerse}",
  "capítulo {chapter} versículos del {verse} al {toVerse}",
  "capítulo {chapter} versículos {verse} al {toVerse}",
  "capítulos {chapter} al {toChapter}",
  "del capítulo {chapter} al {toChapter}",
];

const FROM_VERSE_FOLLOW_UP_PATTERNS = [
  "capítulo {chapter} desde el versículo {verse}",
  "{chapter} desde el versículo {verse}",
  "capítulo {chapter} a partir del versículo {verse}",
];

const BOOK_FOLLOW_UP_PATTERNS = ["todo el libro", "el libro completo", "el libro entero"];

// The whole book, only when asked for as a book.
const BOOK_PATTERNS = [
  "el libro de {book}",
  "todo el libro de {book}",
  "el libro completo de {book}",
  "{book} completo",
  "todo {book}",
];

// From a verse to the end of the chapter (and on, like any chapter).
const FROM_VERSE_PATTERNS = [
  "{book} {chapter} desde el versículo {verse}",
  "{book} capítulo {chapter} desde el versículo {verse}",
  "{book} {chapter} a partir del versículo {verse}",
  "{book} capítulo {chapter} a partir del versículo {verse}",
  "desde el versículo {verse} de {book} {chapter}",
  "{book} desde el versículo {verse}",
];

function samples(patterns: string[]): string[] {
  const out = new Set<string>();
  for (const prefix of PREFIXES) for (const p of patterns) out.add(`${prefix}${p}`);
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
              { name: "toVerse", type: "AMAZON.NUMBER" },
            ],
            samples: [...samples(PLAY_PATTERNS), ...FOLLOW_UP_PATTERNS],
          },
          {
            name: "PlayBookIntent",
            slots: [{ name: "book", type: "BIBLE_BOOK" }],
            samples: [...samples(BOOK_PATTERNS), ...BOOK_FOLLOW_UP_PATTERNS],
          },
          {
            name: "PlayFromVerseIntent",
            slots: [
              { name: "book", type: "BIBLE_BOOK" },
              { name: "chapter", type: "AMAZON.NUMBER" },
              { name: "verse", type: "AMAZON.NUMBER" },
            ],
            samples: [...samples(FROM_VERSE_PATTERNS), ...FROM_VERSE_FOLLOW_UP_PATTERNS],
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
