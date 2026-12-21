import { BOOKS, type Book } from "./books-data.ts";

export { BOOKS, type Book };

const ORDINALS: Record<number, { es: string[]; en: string[] }> = {
  1: { es: ["primero", "primera", "primer", "uno"], en: ["first", "one"] },
  2: { es: ["segundo", "segunda", "dos"], en: ["second", "two"] },
  3: { es: ["tercero", "tercera", "tercer", "tres"], en: ["third", "three"] },
};

/** Lowercase, strip accents and punctuation, collapse spaces. */
export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9ñ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Turns a spoken ordinal prefix ("primera de samuel", "second kings") into "1 samuel". */
function canonical(text: string): string {
  let t = normalize(text).replace(
    /^(?:el |la |los |las |the )(?=(?:libro de |book of )?(?:[123]|primer|segund|tercer|uno |dos |tres |first|second|third|i |ii |iii ))/,
    "",
  );
  t = t.replace(
    /^(?:el |la |the )?(?:libro de |book of )(?=[123] |primer|segund|tercer|uno |dos |tres |first|second|third)/,
    "",
  );
  t = t.replace(/^(\d)(?:st|nd|rd|ro|ra|do|da|er|o|a)? (?:carta |epistola )?(?:a los |a las |de |a |of )?/, "$1 ");
  for (const [n, words] of Object.entries(ORDINALS)) {
    for (const w of [...words.es, ...words.en, n === "1" ? "i" : n === "2" ? "ii" : "iii"]) {
      const re = new RegExp(`^${w} (?:carta |epistola )?(?:a los |a las |de |del libro de |a |of )?`);
      if (re.test(t)) return t.replace(re, `${n} `);
    }
  }
  return t.replace(/^(?:el |la |los |las |the )?(?:libro de |book of )/, "");
}

function baseNames(name: string): string[] {
  const out = [name];
  const paren = name.match(/^(.*?)\s*\((.*)\)\s*$/);
  if (paren) out.push(paren[1]!, paren[2]!);
  return out;
}

// How the letters are spoken in Spanish: "Segunda a Timoteo", "Primera a los Corintios",
// "Primera de Pedro" (also with "carta"). Keyed by the name without its number.
const LETTER_LINK: Record<string, string> = {
  Corintios: "a los",
  Tesalonicenses: "a los",
  Timoteo: "a",
  Pedro: "de",
  Juan: "de",
};

// Extra names people say that the official titles don't cover.
const EXTRA_ES: Record<number, string[]> = {
  19: ["Salmo"],
  22: ["Cantar de los Cantares", "Cantares"],
  44: ["Hechos de los Apóstoles"],
};
const EXTRA_EN: Record<number, string[]> = {
  19: ["Psalm"],
  22: ["Song of Songs"],
  44: ["Acts of the Apostles"],
};

/**
 * Every form a book may be called by: official names plus spoken ordinals
 * ("primera de Samuel"). `lang` limits it to Spanish or English forms.
 */
export function synonyms(book: Book, lang: "es" | "en" | "all" = "all"): string[] {
  const names = new Set<string>();
  const add = (bases: string[], ords: "es" | "en") => {
    for (const base of bases) {
      names.add(base);
      const m = base.match(/^([123]) (.*)$/);
      if (!m) continue;
      const rest = m[2]!;
      for (const w of ORDINALS[Number(m[1])]![ords]) {
        names.add(`${w} ${rest}`);
        if (ords !== "es") continue;
        names.add(`${w} de ${rest}`);
        const link = LETTER_LINK[rest];
        if (link) {
          if (link !== "de") names.add(`${w} ${link} ${rest}`);
          if (w.endsWith("a")) names.add(`${w} carta ${link} ${rest}`); // "la primera carta"
        }
      }
    }
  };
  if (lang !== "en") add([...baseNames(book.es), ...(EXTRA_ES[book.num] ?? [])], "es");
  if (lang !== "es") add([...baseNames(book.en), ...(EXTRA_EN[book.num] ?? [])], "en");
  return [...names];
}

const INDEX = new Map<string, Book>();
for (const book of BOOKS) {
  for (const name of synonyms(book)) INDEX.set(canonical(name), book);
}

export function bookByNumber(num: number): Book | undefined {
  return BOOKS[num - 1];
}

/** Finds a book from whatever text the user (or a slot) gave. */
export function findBook(text: string | undefined): Book | undefined {
  if (!text) return undefined;
  const key = canonical(text);
  const exact = INDEX.get(key);
  if (exact) return exact;
  // "salmos 23" style leftovers or a trailing word: try the longest known prefix.
  let best: Book | undefined;
  let bestLen = 0;
  for (const [name, book] of INDEX) {
    if ((key === name || key.startsWith(`${name} `)) && name.length > bestLen) {
      best = book;
      bestLen = name.length;
    }
  }
  return best;
}

/** How Alexa should say a reference, e.g. "Ezequiel, capítulo 6". */
export function spokenName(book: Book): string {
  return book.es.replace(/\s*\(.*\)$/, "");
}
