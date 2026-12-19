// Looks up a chapter's MP3 and verse markers in jw.org's public pub-media API.
// Spanish (langwritten=S), Traducción del Nuevo Mundo (pub=nwt).
import { bookByNumber } from "./books.ts";
import { TtlCache } from "./cache.ts";

export interface Chapter {
  book: number;
  chapter: number;
  url: string;
  title: string;
  durationMs: number;
  /** Start of each verse in milliseconds, keyed by verse number. */
  verses: Record<number, number>;
}

export const API = "https://b.jw-cdn.org/apis/pub-media/GETPUBMEDIALINKS";

export function apiUrl(book: number, chapter: number): string {
  const q = new URLSearchParams({
    pub: "nwt",
    langwritten: "S",
    booknum: String(book),
    track: String(chapter),
    fileformat: "MP3",
    output: "json",
  });
  return `${API}?${q}`;
}

/** "00:00:14.122" → 14122 */
export function parseTime(t: string): number {
  const m = t.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return NaN;
  return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000);
}

interface ApiFile {
  title?: string;
  track?: number;
  duration?: number;
  file?: { url?: string };
  markers?: { markers?: { verseNumber?: number; startTime?: string }[] };
}

export function parseChapter(json: unknown, book: number, chapter: number): Chapter {
  const files = (json as { files?: Record<string, Record<string, ApiFile[]>> })?.files?.S?.MP3;
  if (!Array.isArray(files)) throw new Error(`jw.org returned no MP3 for ${book}:${chapter}`);
  const file = files.find((f) => f.track === chapter) ?? (files.length === 1 ? files[0] : undefined);
  const url = file?.file?.url;
  if (!file || !url) throw new Error(`jw.org returned no MP3 for ${book}:${chapter}`);
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !(parsed.hostname === "jw-cdn.org" || parsed.hostname.endsWith(".jw-cdn.org"))) {
    throw new Error(`unexpected audio host ${parsed.hostname}`);
  }
  const verses: Record<number, number> = {};
  for (const m of file.markers?.markers ?? []) {
    if (typeof m.verseNumber === "number" && typeof m.startTime === "string") {
      const ms = parseTime(m.startTime);
      if (Number.isFinite(ms)) verses[m.verseNumber] = ms;
    }
  }
  return {
    book,
    chapter,
    url,
    title: file.title ?? `Capítulo ${chapter}`,
    durationMs: Math.round((file.duration ?? 0) * 1000),
    verses,
  };
}

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

export const defaultFetcher: Fetcher = (url, init) => fetch(url, { signal: AbortSignal.timeout(6000), ...init });

// A chapter's link and markers don't change for months, so a chapter stays cached for
// 60 days. Keys come only from real book and chapter numbers, so the cache holds at most
// the Bible's 1,189 chapters, whatever anyone asks for.
const chapters = new TtlCache<Chapter>(1200);

export function clearChapterCache(): void {
  chapters.clear();
}

/** Forgets one chapter, e.g. when jw.org no longer serves its cached audio link. */
export function forgetChapter(book: number, chapter: number): void {
  chapters.delete(`${book}:${chapter}`);
}

/** How long ago a chapter was looked up, if it is cached; undefined if it isn't. */
export function chapterAge(book: number, chapter: number, now: number = Date.now()): number | undefined {
  return chapters.ageOf(`${book}:${chapter}`, now);
}

export function chapterCacheStats() {
  return chapters.stats();
}

export async function getChapter(
  book: number,
  chapter: number,
  fetcher: Fetcher = defaultFetcher,
  now: number = Date.now(),
): Promise<Chapter> {
  const b = bookByNumber(book);
  if (!b || !Number.isInteger(chapter) || chapter < 1 || chapter > b.chapters) {
    throw new Error(`no such chapter ${book}:${chapter}`);
  }
  return chapters.getOrLoad(
    `${book}:${chapter}`,
    async () => {
      const res = await fetcher(apiUrl(book, chapter));
      if (!res.ok) throw new Error(`jw.org answered HTTP ${res.status} for ${book}:${chapter}`);
      return parseChapter(await res.json(), book, chapter);
    },
    now,
  );
}
