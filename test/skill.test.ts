import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "bun:test";
import { BOOKS, findBook, synonyms } from "../src/books.ts";
import { apiUrl, clearChapterCache, getChapter, parseChapter, parseTime } from "../src/jw.ts";
import {
  decodeToken,
  encodeToken,
  handle,
  nextRef,
  previousRef,
  type AlexaRequestEnvelope,
  type Slot,
} from "../src/skill.ts";
import { handleFetch } from "../src/index.ts";

// A real jw.org pub-media answer for Ezequiel 6 (Spanish NWT).
const EZE6 = JSON.parse(readFileSync(new URL("./fixtures/eze6.json", import.meta.url), "utf8"));

/** Fake jw.org: answers any chapter with Ezequiel 6's shape, renumbered. */
const fetcher = async (url: string) => {
  const u = new URL(url);
  const book = Number(u.searchParams.get("booknum"));
  const track = Number(u.searchParams.get("track"));
  const copy = structuredClone(EZE6);
  const f = copy.files.S.MP3[0];
  f.track = track;
  f.title = `Capítulo ${track}`;
  f.file.url = `https://cfp2.jw-cdn.org/a/x/1/o/nwt_${book}_S_${track}.mp3`;
  return new Response(JSON.stringify(copy));
};

beforeEach(() => clearChapterCache());

const intent = (name: string, slots: Record<string, string> = {}, extra: Partial<AlexaRequestEnvelope> = {}) => {
  const s: Record<string, Slot> = {};
  for (const [k, v] of Object.entries(slots)) s[k] = { name: k, value: v };
  return {
    version: "1.0",
    request: { type: "IntentRequest", intent: { name, slots: s } },
    ...extra,
  } as AlexaRequestEnvelope;
};

const play = (res: Awaited<ReturnType<typeof handle>>) => res.response.directives?.[0] as any;

describe("request log line", () => {
  it("shows the intent and slots as heard, without ids", async () => {
    const { describeRequest } = await import("../src/index.ts");
    const env = intent("PlayIntent", { book: "segunda a timoteo", chapter: "316" });
    env.request.locale = "es-MX";
    env.request.intent!.slots!.book!.resolutions = {
      resolutionsPerAuthority: [
        { status: { code: "ER_SUCCESS_MATCH" }, values: [{ value: { name: "2 Timoteo", id: "55" } }] },
      ],
    };
    env.session = { application: { applicationId: "amzn1.ask.skill.x" } };
    const line = describeRequest(env);
    expect(line).toBe('alexa IntentRequest es-MX PlayIntent book="segunda a timoteo"→"2 Timoteo" chapter="316"');
  });

  it("shows the book waiting in the session, and drops a malformed one", async () => {
    const { describeRequest } = await import("../src/index.ts");
    const ok = intent(
      "PlayIntent",
      { chapter: "21" },
      { session: { user: { userId: "u" }, attributes: { pending: { book: 66, extra: "x" } } } as any },
    );
    expect(describeRequest(ok)).toBe('alexa IntentRequest PlayIntent chapter="21" pending={"book":66}');
    const bad = intent("PlayIntent", { chapter: "21" }, { session: { attributes: { pending: { book: "a b" } } } });
    expect(describeRequest(bad)).toBe('alexa IntentRequest PlayIntent chapter="21"');
  });
});

describe("books", () => {
  it("has the 66 books with jw.org's chapter counts", () => {
    expect(BOOKS).toHaveLength(66);
    expect(BOOKS.reduce((n, b) => n + b.chapters, 0)).toBe(1189);
  });

  it.each([
    ["Ezequiel", 26],
    ["ezequiel", 26],
    ["Génesis", 1],
    ["genesis", 1],
    ["primera de samuel", 9],
    ["primero samuel", 9],
    ["1 Samuel", 9],
    ["segunda de reyes", 12],
    ["tercera de juan", 64],
    ["Juan", 43],
    ["Apocalipsis", 66],
    ["Revelación", 66],
    ["Cantares", 22],
    ["salmo", 19],
    ["el libro de Job", 18],
    ["Psalms", 19],
    ["second kings", 12],
    ["Segunda a Timoteo", 55],
    ["dos timoteo", 55],
    ["primera a los corintios", 46],
    ["primera carta a los corintios", 46],
    ["segunda carta de pedro", 61],
    ["primera de juan", 62],
    ["la primera carta de pedro", 60],
    ["el libro de segunda de samuel", 10],
    ["la segunda a timoteo", 55],
  ])("finds %s", (text, num) => expect(findBook(text)?.num).toBe(num));

  it("does not invent a book", () => expect(findBook("Mormón")).toBeUndefined());

  it("resolves every name and synonym of every book to that book", () => {
    for (const b of BOOKS) for (const name of synonyms(b)) expect(findBook(name)?.num, name).toBe(b.num);
  });

  it("keeps Spanish synonyms Spanish", () => {
    expect(synonyms(BOOKS[8]!, "es")).not.toContain("first Samuel");
  });
});

describe("jw.org parsing", () => {
  it("builds the API URL", () => {
    expect(apiUrl(26, 6)).toBe(
      "https://b.jw-cdn.org/apis/pub-media/GETPUBMEDIALINKS?pub=nwt&langwritten=S&booknum=26&track=6&fileformat=MP3&output=json",
    );
  });

  it("reads the MP3 and verse markers", () => {
    const c = parseChapter(EZE6, 26, 6);
    expect(c.url).toBe("https://cfp2.jw-cdn.org/a/04bddd/1/o/nwt_26_Eze_S_06.mp3");
    expect(c.verses[1]).toBe(2912);
    expect(c.verses[3]).toBe(14122);
    expect(c.durationMs).toBe(205192);
  });

  it("refuses audio from another host", () => {
    const evil = structuredClone(EZE6);
    evil.files.S.MP3[0].file.url = "https://evil.example.com/x.mp3";
    expect(() => parseChapter(evil, 26, 6)).toThrow(/unexpected audio host/);
  });

  it("parses times", () => expect(parseTime("01:02:03.500")).toBe(3723500));
});

describe("tokens and navigation", () => {
  it("round-trips a token", () => {
    const p = { book: 26, chapter: 6, endBook: 26, endChapter: 8 };
    expect(decodeToken(encodeToken(p))).toEqual(p);
  });

  it("round-trips a verse-range token and rejects a bad one", () => {
    const p = { book: 26, chapter: 6, endBook: 26, endChapter: 6, verses: { from: 3, to: 6 } };
    expect(decodeToken(encodeToken(p))).toEqual(p);
    expect(decodeToken("nwt:26:6:26:8:v3-6")).toBeUndefined();
    expect(decodeToken("nwt:26:6:26:6:v6-3")).toBeUndefined();
    expect(decodeToken("nwt:26:6:26:6:v0-3")).toBeUndefined();
  });

  it("rejects tokens outside the Bible", () => {
    expect(decodeToken("nwt:26:49:26:49")).toBeUndefined();
    expect(decodeToken("nwt:67:1:67:1")).toBeUndefined();
    expect(decodeToken("other")).toBeUndefined();
  });

  it("crosses book boundaries", () => {
    expect(nextRef(26, 48)).toEqual({ book: 27, chapter: 1 });
    expect(nextRef(66, 22)).toBeUndefined();
    expect(previousRef(27, 1)).toEqual({ book: 26, chapter: 48 });
    expect(previousRef(1, 1)).toBeUndefined();
  });
});

describe("handle", () => {
  it("plays a chapter", async () => {
    const res = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6" }), { fetcher });
    expect(res.response.outputSpeech).toBeUndefined();
    const d = play(res);
    expect(d.type).toBe("AudioPlayer.Play");
    expect(d.playBehavior).toBe("REPLACE_ALL");
    expect(d.audioItem.stream).toMatchObject({ token: "nwt:26:6:26:6", offsetInMilliseconds: 0 });
    expect(d.audioItem.metadata.title).toBe("Ezequiel 6");
    expect(res.response.shouldEndSession).toBe(true);
  });

  it("prefers the slot's resolved id", async () => {
    const env = intent("PlayIntent", { chapter: "1" });
    env.request.intent!.slots!.book = {
      name: "book",
      value: "apocalipsis",
      resolutions: {
        resolutionsPerAuthority: [
          { status: { code: "ER_SUCCESS_MATCH" }, values: [{ value: { name: "Revelación", id: "66" } }] },
        ],
      },
    };
    const res = await handle(env, { fetcher });
    expect(play(res).audioItem.stream.token).toBe("nwt:66:1:66:1");
    expect(res.response.outputSpeech).toBeUndefined();
  });

  it("starts at a verse and reads on", async () => {
    const res = await handle(intent("PlayFromVerseIntent", { book: "Ezequiel", chapter: "6", verse: "3" }), {
      fetcher,
    });
    expect(play(res).audioItem.stream).toMatchObject({ offsetInMilliseconds: 14122, token: "nwt:26:6:26:6" });
    expect(play(res).audioItem.stream.url).toMatch(/^https:\/\/cfp2\.jw-cdn\.org\//);
    expect(res.response.outputSpeech).toBeUndefined();
  });

  const base = { fetcher, baseUrl: "https://alexa-biblia.example" };

  it("plays a range of verses from a clip that stops at the last one", async () => {
    const res = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6", verse: "3", toVerse: "6" }), base);
    const d = play(res);
    expect(d.audioItem.stream).toMatchObject({
      url: "https://alexa-biblia.example/clip/26/6/3-6.mp3",
      token: "nwt:26:6:26:6:v3-6",
      offsetInMilliseconds: 0,
    });
    expect(d.audioItem.metadata.title).toBe("Ezequiel 6:3-6");
    expect(res.response.outputSpeech).toBeUndefined();
  });

  it("plays one verse said right after the chapter (PlayVerseIntent, spoken verse slot)", async () => {
    const env = intent("PlayVerseIntent", { book: "Ezequiel", chapter: "6", spokenVerse: "tres" });
    env.request.intent!.slots!.spokenVerse!.resolutions = {
      resolutionsPerAuthority: [
        { status: { code: "ER_SUCCESS_MATCH" }, values: [{ value: { name: "tres", id: "3" } }] },
      ],
    };
    const res = await handle(env, base);
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-3.mp3");
    expect(res.response.outputSpeech).toBeUndefined();
  });

  it("ignores spoken verse words that aren't a number and plays the chapter", async () => {
    const env = intent("PlayVerseIntent", { book: "Ezequiel", chapter: "6", spokenVerse: "por favor" });
    env.request.intent!.slots!.spokenVerse!.resolutions = {
      resolutionsPerAuthority: [{ status: { code: "ER_SUCCESS_NO_MATCH" } }],
    };
    const res = await handle(env, base);
    expect(play(res).audioItem.stream.token).toBe("nwt:26:6:26:6");
  });

  it("reads a spoken verse given as digits", async () => {
    const res = await handle(intent("PlayVerseIntent", { book: "Ezequiel", chapter: "6", spokenVerse: "3" }), base);
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-3.mp3");
  });

  it("reads Salmo ciento diecinueve as chapter 119, not 100:19", async () => {
    const env = intent("PlayVerseIntent", { book: "Salmos", chapter: "100", spokenVerse: "diecinueve" });
    env.request.intent!.slots!.spokenVerse!.resolutions = {
      resolutionsPerAuthority: [
        { status: { code: "ER_SUCCESS_MATCH" }, values: [{ value: { name: "diecinueve", id: "19" } }] },
      ],
    };
    const res = await handle(env, base);
    expect(play(res).audioItem.stream.token).toBe("nwt:19:119:19:119");
  });

  it("completes a pending book with a chapter and a spoken verse", async () => {
    const res = await handle(
      intent("PlayVerseIntent", { chapter: "6", spokenVerse: "3" }, {
        session: { attributes: { pending: { book: 26 } } },
      } as any),
      base,
    );
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-3.mp3");
  });

  it("plays one verse", async () => {
    const res = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6", verse: "3" }), base);
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-3.mp3");
    expect(res.response.outputSpeech).toBeUndefined();
  });

  it("reads a one-chapter book by verse alone, and asks for the chapter otherwise", async () => {
    const res = await handle(intent("PlayIntent", { book: "Judas", verse: "3", toVerse: "4" }), base);
    expect(play(res).audioItem.stream.token).toBe("nwt:65:1:65:1:v3-4");
    const ask = await handle(intent("PlayIntent", { book: "Ezequiel", verse: "3" }), base);
    expect(ask.response.outputSpeech?.text).toBe("¿De qué capítulo de Ezequiel? Por ejemplo: capítulo 1.");
    expect(ask.response.shouldEndSession).toBe(false);
  });

  it("refuses a backwards range or a missing first verse, and stops a long range at the last verse", async () => {
    const back = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6", verse: "6", toVerse: "3" }), base);
    expect(back.response.outputSpeech?.text).toMatch(/^No puedo ir del versículo 6 al 3/);
    const missing = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6", verse: "40" }), base);
    expect(missing.response.outputSpeech?.text).toMatch(/^No encontré el versículo 40 en Ezequiel 6/);
    expect(missing.response.directives).toBeUndefined();
    const long = await handle(
      intent("PlayIntent", { book: "Ezequiel", chapter: "6", verse: "3", toVerse: "40" }),
      base,
    );
    expect(play(long).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-14.mp3");
    expect(long.response.outputSpeech).toBeUndefined();
  });

  it("resumes a verse range on its clip, and doesn't enqueue after it", async () => {
    const ctx = { context: { AudioPlayer: { token: "nwt:26:6:26:6:v3-6", offsetInMilliseconds: 4000 } } };
    const res = await handle(intent("AMAZON.ResumeIntent", {}, ctx), base);
    expect(play(res).audioItem.stream).toMatchObject({
      url: "https://alexa-biblia.example/clip/26/6/3-6.mp3",
      offsetInMilliseconds: 4000,
    });
    const near = await handle(
      { version: "1.0", request: { type: "AudioPlayer.PlaybackNearlyFinished", token: "nwt:26:6:26:6:v3-6" } },
      base,
    );
    expect(near.response.directives).toBeUndefined();
  });

  it("goes from a verse range to the whole next chapter", async () => {
    const ctx = { context: { AudioPlayer: { token: "nwt:26:6:26:6:v3-6" } } };
    const res = await handle(intent("AMAZON.NextIntent", {}, ctx), base);
    expect(play(res).audioItem.stream.token).toBe("nwt:26:7:26:7");
    expect(play(res).audioItem.stream.url).toMatch(/jw-cdn\.org/);
  });

  it("plays a range of chapters", async () => {
    const res = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6", toChapter: "8" }), { fetcher });
    expect(play(res).audioItem.stream.token).toBe("nwt:26:6:26:8");
  });

  it("asks for the chapter instead of playing a whole book, unless asked for the book", async () => {
    const ask = await handle(intent("PlayIntent", { book: "Apocalipsis" }), { fetcher });
    expect(ask.response.outputSpeech?.text).toMatch(/^¿Qué capítulo de Revelación\?/);
    expect(ask.response.directives).toBeUndefined();
    expect(ask.response.shouldEndSession).toBe(false);
    const judas = await handle(intent("PlayIntent", { book: "Judas" }), { fetcher });
    expect(play(judas).audioItem.stream.token).toBe("nwt:65:1:65:1");
  });

  it("starts the audio with no spoken line, so Alexa doesn't talk over the reading", async () => {
    const base = { fetcher, baseUrl: "https://alexa-biblia.example" };
    const ctx = { context: { AudioPlayer: { token: "nwt:26:6:26:6", offsetInMilliseconds: 5000 } } };
    for (const env of [
      intent("PlayBookIntent", { book: "Rut" }),
      intent("PlayIntent", { book: "Judas" }),
      intent("PlayIntent", { book: "Ezequiel", chapter: "6", toChapter: "7" }),
      intent("AMAZON.NextIntent", {}, ctx),
      intent("AMAZON.StartOverIntent", {}, ctx),
      intent("AMAZON.ResumeIntent", {}, ctx),
    ]) {
      const res = await handle(env, base);
      expect(play(res).type).toBe("AudioPlayer.Play");
      expect(res.response.outputSpeech).toBeUndefined();
    }
  });

  it("keeps the book in the session so the answer to the question completes it", async () => {
    const base = { fetcher, baseUrl: "https://alexa-biblia.example" };
    const session = (r: Awaited<ReturnType<typeof handle>>) => ({ session: { attributes: r.sessionAttributes } });
    const ask = await handle(intent("PlayIntent", { book: "Apocalipsis" }), base);
    expect(ask.sessionAttributes).toEqual({ pending: { book: 66 } });
    const chapter = await handle(intent("PlayIntent", { chapter: "21" }, session(ask)), base);
    expect(play(chapter).audioItem.stream.token).toBe("nwt:66:21:66:21");
    const verses = await handle(intent("PlayIntent", { chapter: "21", verse: "3", toVerse: "4" }, session(ask)), base);
    expect(play(verses).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/66/21/3-4.mp3");
    const whole = await handle(intent("PlayBookIntent", {}, session(ask)), base);
    expect(play(whole).audioItem.stream.token).toBe("nwt:66:1:66:22");
    // A book named in the answer wins over the one waiting.
    const other = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "6" }, session(ask)), base);
    expect(play(other).audioItem.stream.token).toBe("nwt:26:6:26:6");
    // Without the session, a chapter alone asks for the book again.
    const lost = await handle(intent("PlayIntent", { chapter: "21" }), base);
    expect(lost.response.outputSpeech?.text).toBe("¿Qué libro y capítulo quieres escuchar?");
    expect(lost.sessionAttributes).toBeUndefined();
  });

  it("keeps the verses too when only the chapter was missing", async () => {
    const base = { fetcher, baseUrl: "https://alexa-biblia.example" };
    const session = (r: Awaited<ReturnType<typeof handle>>) => ({ session: { attributes: r.sessionAttributes } });
    const ask = await handle(intent("PlayIntent", { book: "Ezequiel", verse: "3", toVerse: "6" }), base);
    expect(ask.sessionAttributes).toEqual({ pending: { book: 26, verse: 3, toVerse: 6 } });
    const res = await handle(intent("PlayIntent", { chapter: "6" }, session(ask)), base);
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/3-6.mp3");
    const from = await handle(intent("PlayFromVerseIntent", { book: "Ezequiel", verse: "3" }), base);
    expect(from.sessionAttributes).toEqual({ pending: { book: 26, verse: 3, from: true } });
    const fromRes = await handle(intent("PlayIntent", { chapter: "6" }, session(from)), base);
    expect(play(fromRes).audioItem.stream.token).toBe("nwt:26:6:26:6");
    expect(play(fromRes).audioItem.stream.offsetInMilliseconds).toBeGreaterThan(0);
    // A chapter out of range asks again and keeps the book.
    const tooFar = await handle(intent("PlayIntent", { chapter: "60" }, session(ask)), base);
    expect(tooFar.response.outputSpeech?.text).toMatch(/^Ezequiel tiene 48 capítulos/);
    expect(tooFar.sessionAttributes).toEqual({ pending: { book: 26, verse: 3, toVerse: 6 } });
    // The answer's own verses replace the waiting ones.
    const own = await handle(intent("PlayIntent", { chapter: "6", verse: "7" }, session(ask)), base);
    expect(play(own).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/26/6/7-7.mp3");
    // "capítulo seis desde el versículo tres" after a question plays on from the verse.
    const book = await handle(intent("PlayIntent", { book: "Ezequiel" }), base);
    const on = await handle(intent("PlayFromVerseIntent", { chapter: "6", verse: "3" }, session(book)), base);
    expect(play(on).audioItem.stream.token).toBe("nwt:26:6:26:6");
    expect(play(on).audioItem.stream.offsetInMilliseconds).toBeGreaterThan(0);
    // A number Alexa couldn't read re-asks and keeps the book.
    const unread = await handle(intent("PlayIntent", { chapter: "?" }, session(book)), base);
    expect(unread.sessionAttributes).toEqual({ pending: { book: 26 } });
    // Help and a misheard answer keep the question; without one they keep nothing.
    for (const name of ["AMAZON.HelpIntent", "AMAZON.FallbackIntent"]) {
      const kept = await handle(intent(name, {}, session(ask)), base);
      expect(kept.sessionAttributes).toEqual(ask.sessionAttributes);
      expect(kept.response.reprompt?.outputSpeech.text).toMatch(/^¿Qué capítulo de Ezequiel\?/);
      const none = await handle(intent(name), base);
      expect(none.sessionAttributes).toBeUndefined();
    }
    // "todo el libro" with nothing waiting asks for a book.
    const noBook = await handle(intent("PlayBookIntent"), base);
    expect(noBook.response.outputSpeech?.text).toBe("¿Qué libro y capítulo quieres escuchar?");
    // Malformed session data is ignored.
    for (const pending of [{ book: 99 }, { book: "26" }, { book: 26.5 }, "x", null]) {
      const r = await handle(intent("PlayIntent", { chapter: "6" }, { session: { attributes: { pending } } }), base);
      expect(r.response.outputSpeech?.text).toBe("¿Qué libro y capítulo quieres escuchar?");
    }
  });

  it("re-asks when Alexa heard a number it couldn't read", async () => {
    const res = await handle(intent("PlayIntent", { book: "Apocalipsis", chapter: "21", verse: "?" }), { fetcher });
    expect(res.response.outputSpeech?.text).toMatch(/^No te entendí bien/);
    expect(res.response.directives).toBeUndefined();
  });

  it("splits two numbers Alexa ran together into chapter and verse", async () => {
    const base = { fetcher, baseUrl: "https://alexa-biblia.example" };
    const res = await handle(intent("PlayIntent", { book: "dos timoteo", chapter: "314" }), base);
    expect(play(res).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/55/3/14-14.mp3");
    const range = await handle(intent("PlayIntent", { book: "2 Timoteo", chapter: "34", toVerse: "6" }), base);
    expect(play(range).audioItem.stream.url).toBe("https://alexa-biblia.example/clip/55/3/4-6.mp3");
    // A number that could just be a wrong chapter is still refused, not split.
    for (const chapter of ["49", "60"]) {
      const none = await handle(intent("PlayIntent", { book: "Ezequiel", chapter }), base);
      expect(none.response.outputSpeech?.text).toMatch(/^Ezequiel tiene 48 capítulos/);
    }
  });

  it("keeps trying splits when jw.org fails for one, and ignores huge numbers", async () => {
    const { splitReference } = await import("../src/skill.ts");
    const salmos = findBook("Salmos")!;
    const calls: number[] = [];
    const load = async (_b: number, chapter: number) => {
      calls.push(chapter);
      if (chapter === 1) throw new Error("down");
      return { verses: { 5: 0 } as Record<number, number> };
    };
    expect(await splitReference(salmos, 1105, load)).toEqual({ chapter: 110, verse: 5 });
    expect(calls).toEqual([1, 110]); // 11:05 is skipped: no verse starts with 0
    expect(await splitReference(salmos, 1e21, load)).toBeUndefined();
  });

  it("plays a whole book", async () => {
    const res = await handle(intent("PlayBookIntent", { book: "Rut" }), { fetcher });
    expect(play(res).audioItem.stream.token).toBe("nwt:8:1:8:4");
    expect(res.response.outputSpeech).toBeUndefined();
  });

  it("says when a chapter does not exist", async () => {
    const res = await handle(intent("PlayIntent", { book: "Ezequiel", chapter: "60" }), { fetcher });
    expect(res.response.outputSpeech?.text).toMatch(/^Ezequiel tiene 48 capítulos/);
    expect(res.response.shouldEndSession).toBe(false);
    expect(res.response.directives).toBeUndefined();
  });

  it("asks again for an unknown book", async () => {
    const res = await handle(intent("PlayIntent", { book: "Mormón", chapter: "1" }), { fetcher });
    expect(res.response.outputSpeech?.text).toMatch(/No encontré el libro Mormón/);
    expect(res.response.shouldEndSession).toBe(false);
  });

  it("enqueues the next chapter inside the range only", async () => {
    const near = (token: string) =>
      handle({ version: "1.0", request: { type: "AudioPlayer.PlaybackNearlyFinished", token } }, { fetcher });
    const res = await near("nwt:26:6:26:8");
    const d = play(res);
    expect(d.playBehavior).toBe("ENQUEUE");
    expect(d.audioItem.stream).toMatchObject({ token: "nwt:26:7:26:8", expectedPreviousToken: "nwt:26:6:26:8" });
    expect(res.response.outputSpeech).toBeUndefined();
    expect((await near("nwt:26:8:26:8")).response.directives).toBeUndefined();
  });

  it("goes to the next chapter, past the range end", async () => {
    const ctx = { context: { AudioPlayer: { token: "nwt:26:48:26:48", offsetInMilliseconds: 5000 } } };
    const res = await handle(intent("AMAZON.NextIntent", {}, ctx), { fetcher });
    expect(play(res).audioItem.stream.token).toBe("nwt:27:1:27:1");
  });

  it("resumes where it paused", async () => {
    const ctx = { context: { AudioPlayer: { token: "nwt:26:6:26:8", offsetInMilliseconds: 61234 } } };
    const res = await handle(intent("AMAZON.ResumeIntent", {}, ctx), { fetcher });
    expect(play(res).audioItem.stream).toMatchObject({ token: "nwt:26:6:26:8", offsetInMilliseconds: 61234 });
  });

  it("starts a finished chapter over instead of resuming at its end", async () => {
    const ctx = {
      context: { AudioPlayer: { token: "nwt:26:6:26:6", offsetInMilliseconds: 300000, playerActivity: "FINISHED" } },
    };
    const res = await handle(intent("AMAZON.ResumeIntent", {}, ctx), { fetcher });
    expect(play(res).audioItem.stream.offsetInMilliseconds).toBe(0);
  });

  it("pauses with AudioPlayer.Stop", async () => {
    const res = await handle(intent("AMAZON.PauseIntent"), { fetcher });
    expect(res.response.directives).toEqual([{ type: "AudioPlayer.Stop" }]);
  });

  it("answers playback buttons without speech", async () => {
    const res = await handle(
      {
        version: "1.0",
        context: { AudioPlayer: { token: "nwt:26:6:26:6" } },
        request: { type: "PlaybackController.NextCommandIssued" },
      },
      { fetcher },
    );
    expect(res.response.outputSpeech).toBeUndefined();
    expect(res.response.shouldEndSession).toBeUndefined();
    expect(play(res).audioItem.stream.token).toBe("nwt:26:7:26:7");
  });

  it("greets on launch and keeps the session open", async () => {
    const res = await handle({ version: "1.0", request: { type: "LaunchRequest" } });
    expect(res.response.shouldEndSession).toBe(false);
    expect(res.response.reprompt).toBeDefined();
  });
});

describe("handleFetch", () => {
  const skill = "amzn1.ask.skill.test";
  const ts = "2026-12-17T00:00:00Z";
  const body = (appId: string, timestamp = ts) =>
    JSON.stringify({
      version: "1.0",
      context: { System: { application: { applicationId: appId } } },
      request: { type: "LaunchRequest", timestamp },
    });
  const req = (b: string) => new Request("https://x.example/", { method: "POST", body: b });
  const hooks = { verify: async () => {}, now: () => Date.parse(ts) };

  it("answers the configured skill", async () => {
    const res = await handleFetch(req(body(skill)), { ALEXA_SKILL_IDS: skill }, hooks);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).response.shouldEndSession).toBe(false);
  });

  it("refuses another skill, and everything when none is configured", async () => {
    expect((await handleFetch(req(body("amzn1.ask.skill.other")), { ALEXA_SKILL_IDS: skill }, hooks)).status).toBe(403);
    expect((await handleFetch(req(body(skill)), {}, hooks)).status).toBe(403);
  });

  it("refuses stale requests", async () => {
    const res = await handleFetch(req(body(skill, "2026-12-16T23:50:00Z")), { ALEXA_SKILL_IDS: skill }, hooks);
    expect(res.status).toBe(400);
  });

  it("refuses unsigned requests with the real verifier", async () => {
    const res = await handleFetch(req(body(skill)), { ALEXA_SKILL_IDS: skill }, { now: hooks.now });
    expect(res.status).toBe(400);
  });

  it("serves a health check and nothing else", async () => {
    expect((await handleFetch(new Request("https://x.example/health"), {})).status).toBe(200);
    expect((await handleFetch(new Request("https://x.example/"), {})).status).toBe(404);
  });
});

const DAY = 24 * 3600_000;

describe("chapter cache", () => {
  it("asks jw.org once per chapter within 60 days, and again after", async () => {
    let calls = 0;
    const counting = async (url: string) => {
      calls++;
      return fetcher(url);
    };
    const t0 = 1_000_000;
    await getChapter(26, 6, counting, t0);
    await getChapter(26, 6, counting, t0 + 59 * DAY);
    expect(calls).toBe(1);
    await getChapter(26, 7, counting, t0);
    expect(calls).toBe(2);
    await getChapter(26, 6, counting, t0 + 61 * DAY);
    expect(calls).toBe(3);
  });

  it("refuses a chapter that doesn't exist without asking jw.org", async () => {
    let calls = 0;
    const counting = async (url: string) => {
      calls++;
      return fetcher(url);
    };
    await expect(getChapter(26, 49, counting)).rejects.toThrow(/no such chapter/);
    await expect(getChapter(67, 1, counting)).rejects.toThrow(/no such chapter/);
    await expect(getChapter(26, 1.5, counting)).rejects.toThrow(/no such chapter/);
    expect(calls).toBe(0);
  });

  it("asks jw.org once when two requests for a chapter arrive together", async () => {
    let calls = 0;
    const slow = async (url: string) => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return fetcher(url);
    };
    const [a, b] = await Promise.all([getChapter(26, 6, slow), getChapter(26, 6, slow)]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
  });

  it("asks jw.org again for a chapter whose audio failed on the Echo", async () => {
    let calls = 0;
    const counting = async (url: string) => {
      calls++;
      return fetcher(url);
    };
    await getChapter(26, 6, counting);
    await handle(
      {
        version: "1.0",
        request: {
          type: "AudioPlayer.PlaybackFailed",
          token: encodeToken({ book: 26, chapter: 6, endBook: 26, endChapter: 6 }),
        },
      } as AlexaRequestEnvelope,
      { fetcher: counting },
    );
    await getChapter(26, 6, counting);
    expect(calls).toBe(2);
  });

  it("doesn't keep a failed answer", async () => {
    let calls = 0;
    const failing = async () => {
      calls++;
      return new Response("no", { status: 503 });
    };
    await expect(getChapter(1, 1, failing)).rejects.toThrow(/503/);
    await expect(getChapter(1, 1, failing)).rejects.toThrow(/503/);
    expect(calls).toBe(2);
  });
});
