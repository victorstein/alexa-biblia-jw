// Regenerates src/books-data.ts from jw.org's pub-media API, so book names and
// chapter counts come from the official source and never from memory.
// Usage: node scripts/fetch-books.mjs
import { writeFileSync } from "node:fs";

const api = (lang, book) =>
  `https://b.jw-cdn.org/apis/pub-media/GETPUBMEDIALINKS?pub=nwt&langwritten=${lang}&booknum=${book}&fileformat=MP3&output=json`;

async function get(lang, book) {
  const res = await fetch(api(lang, book));
  if (!res.ok) throw new Error(`${lang} ${book}: HTTP ${res.status}`);
  return res.json();
}

const rows = [];
for (let num = 1; num <= 66; num++) {
  const es = await get("S", num);
  const en = await get("E", num);
  rows.push({ num, es: es.pubName, en: en.pubName, chapters: es.files.S.MP3.length });
}

const out = [
  "// Book names and chapter counts as jw.org's pub-media API serves them for the",
  "// Traducción del Nuevo Mundo (revisión del 2019): `es` is pubName for langwritten=S,",
  "// `en` for langwritten=E, `chapters` the number of MP3 tracks. Regenerate with",
  "// scripts/fetch-books.mjs; do not edit by hand.",
  "export interface Book {",
  "  num: number;",
  "  es: string;",
  "  en: string;",
  "  chapters: number;",
  "}",
  "",
  "export const BOOKS: readonly Book[] = [",
  ...rows.map(
    (r) => `  { num: ${r.num}, es: ${JSON.stringify(r.es)}, en: ${JSON.stringify(r.en)}, chapters: ${r.chapters} },`,
  ),
  "];",
  "",
].join("\n");

writeFileSync(new URL("../src/books-data.ts", import.meta.url), out);
console.log(`wrote ${rows.length} books`);
