// Serves part of a chapter's MP3: from the start of one verse to the end of another.
// Alexa's AudioPlayer can start a stream at an offset but can't stop it at one, so a
// verse range plays from /clip/… on this server, cut from jw.org's file with HTTP Range.
// jw.org's NWT files are constant-bitrate MP3, so a time maps to a byte position.
import { bookByNumber } from "./books.ts";
import { TtlCache } from "./cache.ts";
import { chapterAge, defaultFetcher, forgetChapter, getChapter, type Chapter, type Fetcher } from "./jw.ts";

export interface Clip {
  book: number;
  chapter: number;
  from: number;
  to: number;
}

const MAX_VERSE = 200;

export function clipPath(c: Clip): string {
  return `/clip/${c.book}/${c.chapter}/${c.from}-${c.to}.mp3`;
}

export function validClip(c: Clip): boolean {
  const b = bookByNumber(c.book);
  return (
    !!b &&
    Number.isInteger(c.chapter) &&
    c.chapter >= 1 &&
    c.chapter <= b.chapters &&
    Number.isInteger(c.from) &&
    Number.isInteger(c.to) &&
    c.from >= 1 &&
    c.from <= c.to &&
    c.to <= MAX_VERSE
  );
}

export function parseClipPath(pathname: string): Clip | undefined {
  const m = pathname.match(/^\/clip\/(\d{1,2})\/(\d{1,3})\/(\d{1,3})-(\d{1,3})\.mp3$/);
  if (!m) return undefined;
  const [book, chapter, from, to] = m.slice(1).map(Number) as [number, number, number, number];
  const clip = { book, chapter, from, to };
  return validClip(clip) ? clip : undefined;
}

/**
 * Where a verse range starts and ends, in milliseconds. The end is the start of the
 * next verse, or undefined to play to the end of the chapter.
 */
export function clipTimes(ch: Chapter, from: number, to: number): { startMs: number; endMs?: number } | undefined {
  const startMs = ch.verses[from];
  if (startMs === undefined || ch.verses[to] === undefined || from > to) return undefined;
  const later = Object.keys(ch.verses)
    .map(Number)
    .filter((v) => v > to)
    .sort((a, b) => a - b)[0];
  const endMs = later === undefined ? undefined : ch.verses[later];
  if (endMs !== undefined && endMs <= startMs) return undefined;
  return { startMs, endMs };
}

// ---- MP3 layout -------------------------------------------------------------

interface FrameHeader {
  version: number; // bits 4-3 of byte 1: 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
  sampleRate: number;
  kbps: number;
  length: number;
}

const KBPS_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const KBPS_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Reads a layer III frame header, or undefined if the bytes aren't one. */
export function frameHeader(b: Uint8Array, i: number): FrameHeader | undefined {
  if (i + 4 > b.length) return undefined;
  const b0 = b[i]!,
    b1 = b[i + 1]!,
    b2 = b[i + 2]!;
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return undefined;
  const version = (b1 >> 3) & 3;
  const layer = (b1 >> 1) & 3;
  if (version === 1 || layer !== 1) return undefined; // reserved version, or not layer III
  const kbps = (version === 3 ? KBPS_V1 : KBPS_V2)[b2 >> 4];
  const sampleRate = RATES[version]![(b2 >> 2) & 3];
  if (!kbps || !sampleRate) return undefined;
  const padding = (b2 >> 1) & 1;
  const length = Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / sampleRate) + padding;
  return { version, sampleRate, kbps, length };
}

/** The first frame at or after the start of `b` that is followed by another frame like it. */
export function findFrame(b: Uint8Array, like: FrameHeader): number | undefined {
  for (let i = 0; i + 4 <= b.length; i++) {
    const h = frameHeader(b, i);
    if (!h || h.version !== like.version || h.sampleRate !== like.sampleRate) continue;
    const next = frameHeader(b, i + h.length);
    if (i + h.length + 4 > b.length || (next && next.version === h.version && next.sampleRate === h.sampleRate))
      return i;
  }
  return undefined;
}

interface Layout {
  total: number;
  audioStart: number;
  first: FrameHeader;
}

/** jw.org answered a range request with something other than 206. */
export class UpstreamStatusError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string) {
    super(`jw.org answered HTTP ${status} to a range request`);
    this.status = status;
    this.url = url;
  }
}

async function fetchRange(fetcher: Fetcher, url: string, from: number, to: number, idleMs?: number): Promise<Response> {
  // The timeout covers the wait for jw.org's headers. A streamed clip then gets an idle
  // timeout per chunk instead, so a slow listener (an Echo reads at playback speed) never
  // has a long clip cut short.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error("jw.org did not answer in time")), 6000);
  let res: Response;
  try {
    res = await fetcher(url, { headers: { Range: `bytes=${from}-${to}` }, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
  if (res.status !== 206) {
    await res.body?.cancel();
    throw new UpstreamStatusError(res.status, url);
  }
  if (idleMs === undefined || !res.body) return res;
  return new Response(
    idleBody(res.body, idleMs, () => ctrl.abort(new Error("jw.org stalled"))),
    {
      status: res.status,
      headers: res.headers,
    },
  );
}

/** Passes a body through, aborting the upstream if a read waits longer than idleMs. */
export function idleBody(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
  abort: () => void,
  onEnd?: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const end = () => {
    clearTimeout(timer);
    if (!ended) {
      ended = true;
      onEnd?.();
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      timer = setTimeout(abort, idleMs);
      try {
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) {
          end();
          c.close();
        } else c.enqueue(value);
      } catch (err) {
        end();
        c.error(err);
      }
    },
    cancel(reason) {
      end();
      abort();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

async function rangeBytes(
  fetcher: Fetcher,
  url: string,
  from: number,
  to: number,
): Promise<{ bytes: Uint8Array; total: number }> {
  const res = await fetchRange(fetcher, url, from, to, 6000);
  const total = Number(res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1]);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { bytes, total };
}

async function readLayout(fetcher: Fetcher, url: string): Promise<Layout> {
  const head = await rangeBytes(fetcher, url, 0, 9);
  if (!Number.isFinite(head.total) || head.total <= 0) throw new Error("jw.org gave no file size");
  let audioStart = 0;
  const h = head.bytes;
  if (h.length >= 10 && h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
    // ID3v2: 10-byte header, then a syncsafe size (+10 more when a footer is present).
    audioStart = 10 + ((h[6]! << 21) | (h[7]! << 14) | (h[8]! << 7) | h[9]!) + (h[5]! & 0x10 ? 10 : 0);
  }
  const probe = await rangeBytes(fetcher, url, audioStart, Math.min(audioStart + 4095, head.total - 1));
  const first = frameHeader(probe.bytes, 0);
  if (!first) throw new Error("jw.org's file doesn't start with an MP3 frame");
  return { total: head.total, audioStart, first };
}

// ---- Byte ranges --------------------------------------------------------------

export interface ClipBytes {
  url: string;
  start: number; // inclusive
  end: number; // inclusive
}

// Both caches are keyed by jw.org's audio link, which comes only from jw.org's own
// answer for a real chapter, never from the request. A layout is one entry per chapter
// file; a verse start is one entry per verse marker jw.org gives (about 31,000 in the
// whole Bible), so neither can be filled with made-up keys. The ceilings are a backstop.
const layouts = new TtlCache<Layout>(1200);
const verseStarts = new TtlCache<number>(32_000);

export function clearClipCache(): void {
  layouts.clear();
  verseStarts.clear();
}

/** Forgets everything cached about one jw.org file. */
function forgetFile(url: string): void {
  layouts.delete(url);
  verseStarts.deleteWhere((key) => key.startsWith(`${url}#`));
}

export function clipCacheStats() {
  return { layouts: layouts.stats(), verseStarts: verseStarts.stats() };
}

/**
 * Keyed by the verse's marker time, not its number: if jw.org corrects a marker while the
 * link stays the same, the corrected time gets its own probe.
 */
function startKey(url: string, startMs: number): string {
  return `${url}#${startMs}`;
}

/** The byte where the first MP3 frame at or after a verse's start begins. */
async function verseStart(ch: Chapter, startMs: number, layout: Layout, fetcher: Fetcher): Promise<number> {
  return verseStarts.getOrLoad(startKey(ch.url, startMs), async () => {
    const bytesPerMs = (layout.first.kbps * 1000) / 8 / 1000;
    const last = layout.total - 1;
    const guess = Math.min(layout.audioStart + Math.floor(startMs * bytesPerMs), last);
    const probe = await rangeBytes(fetcher, ch.url, guess, Math.min(guess + 4095, last));
    const offset = findFrame(probe.bytes, layout.first);
    if (offset === undefined) throw new Error("no MP3 frame near the verse start");
    return guess + offset;
  });
}

/** The bytes of jw.org's file that hold a verse range, starting on a frame boundary. */
export async function clipBytes(
  ch: Chapter,
  clip: Clip,
  fetcher: Fetcher = defaultFetcher,
): Promise<ClipBytes | undefined> {
  const times = clipTimes(ch, clip.from, clip.to);
  if (!times) return undefined;
  const layout = await layouts.getOrLoad(ch.url, () => readLayout(fetcher, ch.url));
  const bytesPerMs = (layout.first.kbps * 1000) / 8 / 1000;
  const last = layout.total - 1;
  const start = await verseStart(ch, times.startMs, layout, fetcher);
  const end =
    times.endMs === undefined ? last : Math.min(layout.audioStart + Math.ceil(times.endMs * bytesPerMs) - 1, last);
  if (end < start) return undefined;
  return { url: ch.url, start, end };
}

/**
 * Looks up a verse range's bytes ahead of time, so the Echo's request for the clip,
 * which follows the skill's answer within a second, finds them cached. Never throws.
 */
export function warmClip(clip: Clip, fetcher: Fetcher = defaultFetcher): Promise<void> {
  if (!validClip(clip)) return Promise.resolve();
  return getChapter(clip.book, clip.chapter, fetcher)
    .then((ch) => clipBytes(ch, clip, fetcher))
    .then(
      () => {},
      (err: unknown) => {
        let why = "unknown error";
        try {
          why = (err as Error | undefined)?.message ?? String(err);
        } catch {
          // The error has no readable message; keep "unknown error".
        }
        console.warn(`warming clip ${clipPath(clip)} failed: ${why}`);
      },
    );
}

// ---- The HTTP answer ----------------------------------------------------------

function text(body: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain;charset=UTF-8", ...headers } });
}

/** Parses one `bytes=` range against a size; undefined for none, null for unsatisfiable. */
export function parseRange(header: string | null, size: number): { a: number; b: number } | undefined | null {
  if (!header) return undefined;
  const m = header.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const n = Number(m[2]);
    if (n === 0) return null;
    return { a: Math.max(size - n, 0), b: size - 1 };
  }
  const a = Number(m[1]);
  const b = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (a >= size || b < a) return null;
  return { a, b };
}

const MAX_STREAMS = 12;
let streaming = 0;

/** Clips being relayed right now (for tests). */
export function activeClipStreams(): number {
  return streaming;
}

// A clip is the same bytes for as long as jw.org keeps the file, so the Cloudflare edge
// may keep it for 30 days and answer repeats without reaching this server.
const CLIP_MAX_AGE_S = 30 * 24 * 3600;

// jw.org's answers that mean the cached link no longer points at the file.
const GONE = new Set([403, 404, 410, 416]);
// A chapter looked up this recently is not looked up again on a refusal: its link is
// already jw.org's newest, and refreshing on every request would only add traffic.
const REFRESH_AFTER_MS = 10 * 60 * 1000;

export async function serveClip(request: Request, clip: Clip, fetcher: Fetcher = defaultFetcher): Promise<Response> {
  const age = chapterAge(clip.book, clip.chapter);
  try {
    return await serveClipOnce(request, clip, fetcher);
  } catch (err) {
    // jw.org refused a file whose link was cached a while ago: the link or the file
    // changed. Forget the chapter and that file, and try once more from fresh answers.
    if (!(err instanceof UpstreamStatusError) || !GONE.has(err.status)) throw err;
    if (age === undefined || age < REFRESH_AFTER_MS) throw err;
    forgetChapter(clip.book, clip.chapter);
    forgetFile(err.url);
    console.warn(`clip ${clipPath(clip)}: jw.org answered HTTP ${err.status}, refreshing its link`);
    return serveClipOnce(request, clip, fetcher);
  }
}

async function serveClipOnce(request: Request, clip: Clip, fetcher: Fetcher): Promise<Response> {
  // Whether every lookup this clip needs was already cached, for the x-clip-cache header.
  // Checked before the lookups, so a request that waits on one already running is a miss.
  let hit = chapterAge(clip.book, clip.chapter) !== undefined;
  const ch = await getChapter(clip.book, clip.chapter, fetcher);
  const times = clipTimes(ch, clip.from, clip.to);
  hit &&=
    layouts.ageOf(ch.url) !== undefined &&
    times !== undefined &&
    verseStarts.ageOf(startKey(ch.url, times.startMs)) !== undefined;
  const plan = await clipBytes(ch, clip, fetcher);
  if (!plan) return text("Not found\n", 404);
  const size = plan.end - plan.start + 1;
  const base = {
    "content-type": "audio/mpeg",
    "accept-ranges": "bytes",
    "cache-control": `public, max-age=${CLIP_MAX_AGE_S}, immutable`,
    "x-clip-cache": hit ? "hit" : "miss",
  };
  const range = parseRange(request.headers.get("range"), size);
  if (range === null) return text("Range not satisfiable\n", 416, { "content-range": `bytes */${size}` });
  const { a, b } = range ?? { a: 0, b: size - 1 };
  const headers: Record<string, string> = { ...base, "content-length": String(b - a + 1) };
  if (range) headers["content-range"] = `bytes ${a}-${b}/${size}`;
  const status = range ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });
  // The route is public, so cap how many clips this server relays at once.
  if (streaming >= MAX_STREAMS) return text("Busy\n", 503, { "retry-after": "5" });
  streaming++;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      streaming--;
    }
  };
  try {
    const upstream = await fetchRange(fetcher, plan.url, plan.start + a, plan.start + b, 30_000);
    if (!upstream.body) {
      release();
      return new Response(null, { status, headers });
    }
    const body = idleBody(upstream.body, 30_000, () => {}, release);
    return new Response(body, { status, headers });
  } catch (err) {
    release();
    throw err;
  }
}
