import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
  activeClipStreams,
  clearClipCache,
  clipBytes,
  clipTimes,
  idleBody,
  findFrame,
  frameHeader,
  parseClipPath,
  parseRange,
  warmClip,
} from "../src/clip.ts";
import { handleFetch } from "../src/index.ts";
import { clearChapterCache, parseChapter } from "../src/jw.ts";

const EZE6 = JSON.parse(readFileSync(new URL("./fixtures/eze6.json", import.meta.url), "utf8"));
const MP3_URL = "https://cfp2.jw-cdn.org/a/x/1/o/nwt_26_Eze_S_06.mp3";

// A fake jw.org MP3 shaped like the real one: an ID3 tag, then constant-bitrate
// 64 kbps / 48 kHz MPEG-1 layer III frames of 192 bytes (8 bytes per millisecond).
const ID3_BODY = 100;
const FRAME = 192;
const FRAMES = 8550;
function fakeMp3(): Uint8Array {
  const b = new Uint8Array(10 + ID3_BODY + FRAMES * FRAME);
  b.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, ID3_BODY]);
  for (let i = 0; i < FRAMES; i++) b.set([0xff, 0xfb, 0x54, 0xc4], 10 + ID3_BODY + i * FRAME);
  return b;
}
const MP3 = fakeMp3();
const AUDIO_START = 10 + ID3_BODY;

let requests: string[] = [];
const fetcher = async (url: string, init?: RequestInit) => {
  if (url.startsWith("https://b.jw-cdn.org/")) {
    const copy = structuredClone(EZE6);
    copy.files.S.MP3[0].file.url = MP3_URL;
    return new Response(JSON.stringify(copy));
  }
  if (url !== MP3_URL) return new Response("no", { status: 404 });
  const range = new Headers(init?.headers).get("range");
  requests.push(range ?? "none");
  const m = range?.match(/^bytes=(\d+)-(\d+)$/);
  if (!m) return new Response(MP3);
  const a = Number(m[1]);
  const b = Math.min(Number(m[2]), MP3.length - 1);
  return new Response(MP3.slice(a, b + 1), {
    status: 206,
    headers: { "content-range": `bytes ${a}-${b}/${MP3.length}` },
  });
};

beforeEach(() => {
  clearChapterCache();
  clearClipCache();
  requests = [];
});

const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  handleFetch(new Request(`https://alexa-biblia.example${path}`, { method, headers }), {}, { deps: { fetcher } });

describe("clip paths", () => {
  it("parses only real book and chapter numbers and forward ranges", () => {
    expect(parseClipPath("/clip/26/6/3-6.mp3")).toEqual({ book: 26, chapter: 6, from: 3, to: 6 });
    expect(parseClipPath("/clip/26/49/3-6.mp3")).toBeUndefined();
    expect(parseClipPath("/clip/67/1/1-2.mp3")).toBeUndefined();
    expect(parseClipPath("/clip/26/6/6-3.mp3")).toBeUndefined();
    expect(parseClipPath("/clip/26/6/0-3.mp3")).toBeUndefined();
    expect(parseClipPath("/clip/26/6/3-6.mp3/x")).toBeUndefined();
    expect(parseClipPath("/clip/26/6/3-6")).toBeUndefined();
  });
});

describe("clip times", () => {
  const ch = parseChapter(EZE6, 26, 6);
  it("ends at the start of the verse after the range", () => {
    expect(clipTimes(ch, 3, 6)).toEqual({ startMs: 14122, endMs: 77098 });
    expect(clipTimes(ch, 3, 3)).toEqual({ startMs: 14122, endMs: 37056 });
  });
  it("runs to the end of the chapter from its last verse", () => {
    expect(clipTimes(ch, 13, 14)).toEqual({ startMs: 161408, endMs: undefined });
  });
  it("refuses verses that aren't there", () => {
    expect(clipTimes(ch, 3, 15)).toBeUndefined();
    expect(clipTimes(ch, 15, 15)).toBeUndefined();
  });
});

describe("MP3 frames", () => {
  it("reads a 64 kbps 48 kHz layer III header", () => {
    expect(frameHeader(MP3, AUDIO_START)).toEqual({ version: 3, sampleRate: 48000, kbps: 64, length: 192 });
    expect(frameHeader(MP3, AUDIO_START + 1)).toBeUndefined();
  });
  it("skips a false sync that isn't followed by a frame", () => {
    const like = frameHeader(MP3, AUDIO_START)!;
    const b = MP3.slice(AUDIO_START + 50, AUDIO_START + 50 + 1000);
    b.set([0xff, 0xfb, 0x54, 0xc4], 10); // a lone header-looking pattern
    expect(findFrame(b, like)).toBe(FRAME - 50);
  });
});

describe("GET /clip", () => {
  it("serves the bytes of a verse range, starting on a frame", async () => {
    const res = await get("/clip/26/6/3-6.mp3");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    const start = AUDIO_START + Math.ceil((14122 * 8) / FRAME) * FRAME; // first frame at or after 14.122 s
    const end = AUDIO_START + 77098 * 8 - 1;
    const body = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("content-length"))).toBe(end - start + 1);
    expect(body.length).toBe(end - start + 1);
    expect([...body.slice(0, 4)]).toEqual([0xff, 0xfb, 0x54, 0xc4]);
    expect(body).toEqual(MP3.slice(start, end + 1));
  });

  it("serves the last verse to the end of the file", async () => {
    const res = await get("/clip/26/6/14-14.mp3");
    const body = new Uint8Array(await res.arrayBuffer());
    expect(body[body.length - 1]).toBe(MP3[MP3.length - 1]);
  });

  it("answers byte ranges inside the clip", async () => {
    const full = new Uint8Array(await (await get("/clip/26/6/3-6.mp3")).arrayBuffer());
    const res = await get("/clip/26/6/3-6.mp3", { range: "bytes=100-199" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 100-199/${full.length}`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(full.slice(100, 200));
    const bad = await get("/clip/26/6/3-6.mp3", { range: `bytes=${full.length}-` });
    expect(bad.status).toBe(416);
  });

  it("answers HEAD without fetching the audio, and caches the layout", async () => {
    await get("/clip/26/6/3-6.mp3", {}, "HEAD");
    const before = requests.length;
    const head = await get("/clip/26/6/3-6.mp3", {}, "HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(requests.length).toBe(before);
  });

  it("lets the edge keep a clip for 30 days and says whether it came from cache", async () => {
    const first = await get("/clip/26/6/3-6.mp3", {}, "HEAD");
    expect(first.headers.get("cache-control")).toBe("public, max-age=2592000, immutable");
    expect(first.headers.get("x-clip-cache")).toBe("miss");
    const again = await get("/clip/26/6/3-6.mp3", {}, "HEAD");
    expect(again.headers.get("x-clip-cache")).toBe("hit");
  });

  it("reuses a verse's start for every range that begins there", async () => {
    await get("/clip/26/6/3-6.mp3", {}, "HEAD");
    requests = [];
    const res = await get("/clip/26/6/3-4.mp3");
    expect(res.headers.get("x-clip-cache")).toBe("hit");
    await res.arrayBuffer();
    expect(requests).toHaveLength(1); // only the audio itself
  });

  describe("when jw.org refuses a cached file", () => {
    const MOVED = "https://cfp2.jw-cdn.org/a/y/2/o/nwt_26_Eze_S_06.mp3";
    let apiCalls = 0;
    let mp3Calls = 0;
    // jw.org moves the file: the old link answers `status` and the API names a new one.
    const moved = (status: number) => async (url: string, init?: RequestInit) => {
      if (url.startsWith("https://b.jw-cdn.org/")) {
        apiCalls++;
        const copy = structuredClone(EZE6);
        copy.files.S.MP3[0].file.url = MOVED;
        return new Response(JSON.stringify(copy));
      }
      mp3Calls++;
      if (url === MOVED) return fetcher(MP3_URL, init);
      return new Response("no", { status });
    };
    const getWith = (f: typeof fetcher, path = "/clip/26/6/3-6.mp3") =>
      handleFetch(new Request(`https://alexa-biblia.example${path}`), {}, { deps: { fetcher: f } });

    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000_000_000);
      apiCalls = 0;
      mp3Calls = 0;
      await get("/clip/26/6/3-6.mp3", {}, "HEAD"); // caches the old link
    });
    afterEach(() => vi.useRealTimers());

    it("looks the link up again, once, when it was cached a while ago", async () => {
      vi.setSystemTime(1_000_000_000 + 11 * 60_000);
      const res = await getWith(moved(404));
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
      expect(apiCalls).toBe(1);
    });

    it("doesn't look it up again when it was just looked up", async () => {
      const res = await getWith(moved(404));
      expect(res.status).toBe(502);
      expect(apiCalls).toBe(0);
    });

    it("doesn't treat throttling as a moved file", async () => {
      vi.setSystemTime(1_000_000_000 + 11 * 60_000);
      for (let i = 0; i < 5; i++) expect((await getWith(moved(429))).status).toBe(502);
      expect(apiCalls).toBe(0);
      expect(mp3Calls).toBe(5);
    });

    it("refreshes at most once per chapter while jw.org keeps refusing", async () => {
      vi.setSystemTime(1_000_000_000 + 11 * 60_000);
      const refusing = async (url: string, init?: RequestInit) => {
        if (url.startsWith("https://b.jw-cdn.org/")) apiCalls++;
        else mp3Calls++;
        return url.startsWith("https://b.jw-cdn.org/") ? fetcher(url, init) : new Response("gone", { status: 404 });
      };
      for (let i = 0; i < 10; i++) expect((await getWith(refusing)).status).toBe(502);
      expect(apiCalls).toBe(1);
    });
  });

  it("probes a verse again when jw.org moves its marker under the same link", async () => {
    const ch = parseChapter(EZE6, 26, 6);
    ch.url = MP3_URL;
    const before = await clipBytes(ch, { book: 26, chapter: 6, from: 3, to: 6 }, fetcher);
    const later = structuredClone(ch);
    later.verses[3] = ch.verses[3]! + 5000;
    const after = await clipBytes(later, { book: 26, chapter: 6, from: 3, to: 6 }, fetcher);
    expect(after!.start).toBeGreaterThan(before!.start + 5000 * 8 - FRAME);
  });

  it("warms a clip so the Echo's request finds it cached", async () => {
    await warmClip({ book: 26, chapter: 6, from: 7, to: 9 }, fetcher);
    requests = [];
    const res = await get("/clip/26/6/7-9.mp3", {}, "HEAD");
    expect(res.headers.get("x-clip-cache")).toBe("hit");
    expect(requests).toEqual([]);
    await warmClip({ book: 26, chapter: 6, from: 9, to: 7 }, fetcher); // invalid: ignored
  });

  it("404s a verse that isn't in the chapter and a malformed path", async () => {
    expect((await get("/clip/26/6/3-40.mp3")).status).toBe(404);
    expect((await get("/clip/26/6/abc.mp3")).status).toBe(404);
  });

  it("404s a clip path with a query string", async () => {
    expect((await get("/clip/26/6/3-6.mp3?n=1")).status).toBe(404);
    expect(requests).toEqual([]);
  });

  it("releases a stream slot when the body ends or the listener cancels", async () => {
    const done = await get("/clip/26/6/3-6.mp3");
    expect(activeClipStreams()).toBe(1);
    await done.arrayBuffer();
    expect(activeClipStreams()).toBe(0);
    const cancelled = await get("/clip/26/6/3-6.mp3");
    expect(activeClipStreams()).toBe(1);
    await cancelled.body?.cancel();
    expect(activeClipStreams()).toBe(0);
  });

  it("answers 503 once 12 clips are streaming", async () => {
    const open = await Promise.all(Array.from({ length: 12 }, () => get("/clip/26/6/3-6.mp3")));
    expect((await get("/clip/26/6/3-6.mp3")).status).toBe(503);
    await Promise.all(open.map((r) => r.body?.cancel()));
    expect(activeClipStreams()).toBe(0);
    expect((await get("/clip/26/6/3-6.mp3")).status).toBe(200);
  });

  it("502s when jw.org won't serve a byte range", async () => {
    const res = await handleFetch(
      new Request("https://x/clip/26/6/3-6.mp3"),
      {},
      {
        deps: {
          fetcher: async (url: string, init?: RequestInit) =>
            url === MP3_URL ? new Response(MP3) : fetcher(url, init),
        },
      },
    );
    expect(res.status).toBe(502);
  });
});

describe("parseRange", () => {
  it.each([
    [null, undefined],
    ["bytes=0-9", { a: 0, b: 9 }],
    ["bytes=90-", { a: 90, b: 99 }],
    ["bytes=-10", { a: 90, b: 99 }],
    ["bytes=50-500", { a: 50, b: 99 }],
    ["bytes=100-", null],
    ["bytes=9-3", null],
    ["bytes=0-1,5-6", null],
    ["items=0-1", null],
  ])("%s", (header, expected) => expect(parseRange(header, 100)).toEqual(expected));
});

describe("idleBody", () => {
  const source = (chunks: number, gapMs: number) =>
    new ReadableStream<Uint8Array>({
      async pull(c) {
        if (chunks-- === 0) return c.close();
        await new Promise((r) => setTimeout(r, gapMs));
        c.enqueue(new Uint8Array([1]));
      },
    });

  it("never times out a slow reader, however long the stream takes", async () => {
    let aborted = false;
    const reader = idleBody(source(3, 1), 50, () => (aborted = true)).getReader();
    let n = 0;
    for (;;) {
      await new Promise((r) => setTimeout(r, 120)); // the listener reads slower than the idle limit
      const { done } = await reader.read();
      if (done) break;
      n++;
    }
    expect(n).toBe(3);
    expect(aborted).toBe(false);
  });

  it("aborts the upstream when a read stalls past the limit", async () => {
    let aborted = false;
    const stalled = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    const reader = idleBody(stalled, 20, () => (aborted = true)).getReader();
    void reader.read();
    await new Promise((r) => setTimeout(r, 60));
    expect(aborted).toBe(true);
  });
});
