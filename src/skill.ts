// Turns Alexa requests into speech and AudioPlayer directives.
import { BOOKS, bookByNumber, findBook, spokenName, type Book } from "./books.ts";
import { clipPath, validClip, warmClip } from "./clip.ts";
import { forgetChapter, getChapter, type Fetcher } from "./jw.ts";

// ---- Minimal Alexa request / response types -------------------------------

export interface Slot {
  name: string;
  value?: string;
  resolutions?: {
    resolutionsPerAuthority?: {
      status?: { code?: string };
      values?: { value: { name: string; id: string } }[];
    }[];
  };
}

export interface AlexaRequestEnvelope {
  version: string;
  session?: { application?: { applicationId?: string }; attributes?: Record<string, unknown> };
  context?: {
    System?: { application?: { applicationId?: string } };
    AudioPlayer?: { token?: string; offsetInMilliseconds?: number; playerActivity?: string };
  };
  request: {
    type: string;
    requestId?: string;
    timestamp?: string;
    locale?: string;
    token?: string;
    offsetInMilliseconds?: number;
    intent?: { name: string; slots?: Record<string, Slot> };
  };
}

export interface AlexaResponseEnvelope {
  version: "1.0";
  sessionAttributes?: Record<string, unknown>;
  response: {
    outputSpeech?: { type: "PlainText"; text: string };
    reprompt?: { outputSpeech: { type: "PlainText"; text: string } };
    directives?: unknown[];
    shouldEndSession?: boolean;
  };
}

// ---- Playback position, carried in the AudioPlayer token ------------------

/**
 * What is playing: the current chapter and the last chapter of the reading, or,
 * for a verse range, one chapter and the first and last verse.
 */
export interface Position {
  book: number;
  chapter: number;
  endBook: number;
  endChapter: number;
  verses?: { from: number; to: number };
}

export function encodeToken(p: Position): string {
  const base = `nwt:${p.book}:${p.chapter}:${p.endBook}:${p.endChapter}`;
  return p.verses ? `${base}:v${p.verses.from}-${p.verses.to}` : base;
}

export function decodeToken(token: string | undefined): Position | undefined {
  const m = token?.match(/^nwt:(\d+):(\d+):(\d+):(\d+)(?::v(\d+)-(\d+))?$/);
  if (!m) return undefined;
  const [book, chapter, endBook, endChapter] = m.slice(1, 5).map(Number) as [number, number, number, number];
  if (!validRef(book, chapter) || !validRef(endBook, endChapter)) return undefined;
  if (m[5] === undefined) return { book, chapter, endBook, endChapter };
  const verses = { from: Number(m[5]), to: Number(m[6]) };
  if (endBook !== book || endChapter !== chapter || !validClip({ book, chapter, ...verses })) return undefined;
  return { book, chapter, endBook, endChapter, verses };
}

function validRef(book: number, chapter: number): boolean {
  const b = bookByNumber(book);
  return !!b && Number.isInteger(chapter) && chapter >= 1 && chapter <= b.chapters;
}

function order(book: number, chapter: number): number {
  return book * 1000 + chapter;
}

export function nextRef(book: number, chapter: number): { book: number; chapter: number } | undefined {
  const b = bookByNumber(book)!;
  if (chapter < b.chapters) return { book, chapter: chapter + 1 };
  if (book < BOOKS.length) return { book: book + 1, chapter: 1 };
  return undefined;
}

export function previousRef(book: number, chapter: number): { book: number; chapter: number } | undefined {
  if (chapter > 1) return { book, chapter: chapter - 1 };
  const prev = bookByNumber(book - 1);
  return prev ? { book: prev.num, chapter: prev.chapters } : undefined;
}

// ---- What a question back to the user still holds --------------------------

/**
 * The part of a request already heard when the skill asks for the rest
 * ("¿Qué capítulo de Revelación?"). Alexa sends it back on the answer, in the same session.
 */
export interface Pending {
  book: number;
  verse?: number;
  toVerse?: number;
  /** The question came from "desde el versículo …": play on from the verse. */
  from?: boolean;
}

function smallInt(v: unknown, max: number): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max ? v : undefined;
}

/** The pending request in the session attributes, if it is well formed. */
export function pendingFrom(env: AlexaRequestEnvelope): Pending | undefined {
  const raw = env.session?.attributes?.pending;
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  const book = smallInt(p.book, BOOKS.length);
  if (book === undefined || !bookByNumber(book)) return undefined;
  const verse = smallInt(p.verse, 200);
  const toVerse = verse === undefined ? undefined : smallInt(p.toVerse, 200);
  return {
    book,
    ...(verse !== undefined ? { verse } : {}),
    ...(toVerse !== undefined ? { toVerse } : {}),
    ...(verse !== undefined && p.from === true ? { from: true } : {}),
  };
}

// ---- Responses ------------------------------------------------------------

function speak(
  text: string,
  opts: { reprompt?: string; end?: boolean; pending?: Pending } = {},
): AlexaResponseEnvelope {
  return {
    version: "1.0",
    ...(opts.pending && opts.reprompt ? { sessionAttributes: { pending: opts.pending } } : {}),
    response: {
      outputSpeech: { type: "PlainText", text },
      ...(opts.reprompt ? { reprompt: { outputSpeech: { type: "PlainText", text: opts.reprompt } } } : {}),
      shouldEndSession: opts.end ?? !opts.reprompt,
    },
  };
}

function empty(): AlexaResponseEnvelope {
  return { version: "1.0", response: {} };
}

function stop(): AlexaResponseEnvelope {
  return { version: "1.0", response: { directives: [{ type: "AudioPlayer.Stop" }], shouldEndSession: true } };
}

/** The audio to play and its title: jw.org's file, or this server's clip of a verse range. */
interface Audio {
  url: string;
  title: string;
}

function playDirective(
  audio: Audio,
  pos: Position,
  offsetMs: number,
  behavior: "REPLACE_ALL" | "ENQUEUE",
  expectedPreviousToken?: string,
): unknown {
  return {
    type: "AudioPlayer.Play",
    playBehavior: behavior,
    audioItem: {
      stream: {
        url: audio.url,
        token: encodeToken(pos),
        offsetInMilliseconds: offsetMs,
        ...(expectedPreviousToken ? { expectedPreviousToken } : {}),
      },
      metadata: {
        title: audio.title,
        subtitle: "Traducción del Nuevo Mundo",
      },
    },
  };
}

const HELP =
  "Dime un libro y un capítulo de la Biblia, por ejemplo: Ezequiel capítulo seis. " +
  "También puedes pedir un versículo, como Ezequiel seis versículo tres, " +
  "varios versículos, como Ezequiel seis versículos del tres al seis, " +
  "o un libro completo, como el libro de Rut.";
const ASK = "¿Qué libro y capítulo quieres escuchar?";

// ---- Slots ----------------------------------------------------------------

function slotNumber(slot: Slot | undefined): number | undefined {
  // A custom number type (VERSE_NUMBER) resolves the spoken words to the number's id.
  for (const auth of slot?.resolutions?.resolutionsPerAuthority ?? []) {
    if (auth.status?.code !== "ER_SUCCESS_MATCH") continue;
    const id = Number(auth.values?.[0]?.value.id);
    if (Number.isInteger(id)) return id;
  }
  const n = Number(slot?.value);
  return slot?.value && Number.isInteger(n) ? n : undefined;
}

function slotBook(slot: Slot | undefined): Book | undefined {
  for (const auth of slot?.resolutions?.resolutionsPerAuthority ?? []) {
    if (auth.status?.code !== "ER_SUCCESS_MATCH") continue;
    const id = Number(auth.values?.[0]?.value.id);
    const book = bookByNumber(id);
    if (book) return book;
  }
  return findBook(slot?.value);
}

/**
 * Alexa often runs two spoken numbers together ("tres dieciséis" → 316). Splits such a
 * number into a chapter and a verse that both exist, trying the shortest chapter first.
 */
export async function splitReference(
  book: Book,
  n: number,
  load: (book: number, chapter: number) => Promise<{ verses: Record<number, number> }>,
): Promise<{ chapter: number; verse: number } | undefined> {
  const digits = String(n);
  // Only a number that can't be a mistaken chapter: "Ezequiel cuarenta y nueve" stays a
  // missing chapter, while 316 (or 15 in Rut) is two numbers run together.
  if (!/^\d+$/.test(digits) || (n < 100 && n <= 2 * book.chapters)) return undefined;
  // When two splits both exist (Romanos 121: 1:21 or 12:1) the shorter chapter wins.
  for (let i = 1; i < digits.length; i++) {
    if (digits[i] === "0") continue;
    const chapter = Number(digits.slice(0, i));
    const verse = Number(digits.slice(i));
    if (chapter < 1 || chapter > book.chapters) continue;
    try {
      const data = await load(book.num, chapter);
      if (data.verses[verse] !== undefined) return { chapter, verse };
    } catch {
      // jw.org failed for this chapter: try the next split.
    }
  }
  return undefined;
}

// ---- Handler --------------------------------------------------------------

export interface Deps {
  fetcher?: Fetcher;
  /** This server's public origin, e.g. https://alexa-biblia.victor-stein.dev, for verse-range clips. */
  baseUrl?: string;
}

export async function handle(env: AlexaRequestEnvelope, deps: Deps = {}): Promise<AlexaResponseEnvelope> {
  const req = env.request;
  const player = env.context?.AudioPlayer;
  const current = decodeToken(player?.token);
  const load = (book: number, chapter: number) => getChapter(book, chapter, deps.fetcher);

  const audioFor = async (pos: Position): Promise<Audio> => {
    const name = spokenName(bookByNumber(pos.book)!);
    if (pos.verses) {
      if (!deps.baseUrl) throw new Error("no public base URL for verse clips");
      const { from, to } = pos.verses;
      // The Echo asks for the clip right after this answer: have its bytes ready.
      void warmClip({ book: pos.book, chapter: pos.chapter, from, to }, deps.fetcher);
      return {
        url: `${deps.baseUrl}${clipPath({ book: pos.book, chapter: pos.chapter, from, to })}`,
        title: `${name} ${pos.chapter}:${from === to ? from : `${from}-${to}`}`,
      };
    }
    const chapter = await load(pos.book, pos.chapter);
    return { url: chapter.url, title: `${name} ${chapter.chapter}` };
  };

  // No spoken line before the audio: on an Echo it plays over the start of the reading.
  const playFrom = async (pos: Position, offsetMs: number): Promise<AlexaResponseEnvelope> => {
    const res: AlexaResponseEnvelope = {
      version: "1.0",
      response: {
        directives: [playDirective(await audioFor(pos), pos, offsetMs, "REPLACE_ALL")],
        shouldEndSession: true,
      },
    };
    return res;
  };

  // Hardware buttons and the screen's controls: no speech allowed in the answer.
  const silentPlay = async (pos: Position, offsetMs: number): Promise<AlexaResponseEnvelope> => {
    const res = await playFrom(pos, offsetMs);
    delete res.response.shouldEndSession;
    return res;
  };

  const step = (dir: "next" | "previous"): Position | undefined => {
    if (!current) return undefined;
    const ref = dir === "next" ? nextRef(current.book, current.chapter) : previousRef(current.book, current.chapter);
    if (!ref) return undefined;
    const stillInRange = order(ref.book, ref.chapter) <= order(current.endBook, current.endChapter);
    return {
      book: ref.book,
      chapter: ref.chapter,
      endBook: stillInRange ? current.endBook : ref.book,
      endChapter: stillInRange ? current.endChapter : ref.chapter,
    };
  };

  switch (req.type) {
    case "LaunchRequest":
      return speak(`Hola. ${ASK}`, { reprompt: ASK });

    case "SessionEndedRequest":
    case "System.ExceptionEncountered":
    case "AudioPlayer.PlaybackStarted":
    case "AudioPlayer.PlaybackStopped":
    case "AudioPlayer.PlaybackFinished":
      return empty();

    case "AudioPlayer.PlaybackFailed": {
      // The Echo couldn't play the link: if jw.org moved the file, the next request for
      // this chapter should ask jw.org again rather than reuse the cached link.
      const failed = decodeToken(req.token);
      if (failed) forgetChapter(failed.book, failed.chapter);
      return empty();
    }

    case "AudioPlayer.PlaybackNearlyFinished": {
      const pos = decodeToken(req.token);
      if (!pos || order(pos.book, pos.chapter) >= order(pos.endBook, pos.endChapter)) return empty();
      const ref = nextRef(pos.book, pos.chapter);
      if (!ref) return empty();
      const nextPos = { ...ref, endBook: pos.endBook, endChapter: pos.endChapter };
      return {
        version: "1.0",
        response: { directives: [playDirective(await audioFor(nextPos), nextPos, 0, "ENQUEUE", req.token)] },
      };
    }

    case "PlaybackController.PlayCommandIssued":
      return current ? silentPlay(current, resumeOffset(player)) : empty();
    case "PlaybackController.PauseCommandIssued":
      return { version: "1.0", response: { directives: [{ type: "AudioPlayer.Stop" }] } };
    case "PlaybackController.NextCommandIssued": {
      const pos = step("next");
      return pos ? silentPlay(pos, 0) : empty();
    }
    case "PlaybackController.PreviousCommandIssued": {
      const pos = step("previous");
      return pos ? silentPlay(pos, 0) : empty();
    }

    case "IntentRequest":
      break;

    default:
      return empty();
  }

  const intent = req.intent!;
  const pendingBook = (() => {
    const p = pendingFrom(env);
    return p ? bookByNumber(p.book) : undefined;
  })();
  switch (intent.name) {
    case "PlayBookIntent": {
      // "todo el libro" answers "¿Qué capítulo de …?" with the book still in the session.
      const book = intent.slots?.book?.value ? slotBook(intent.slots.book) : pendingBook;
      if (!book) {
        const heard = intent.slots?.book?.value;
        return speak(heard ? `No encontré el libro ${heard}. ${ASK}` : ASK, { reprompt: ASK });
      }
      return playFrom({ book: book.num, chapter: 1, endBook: book.num, endChapter: book.chapters }, 0);
    }

    case "PlayIntent":
    case "PlayVerseIntent":
    case "PlayFromVerseIntent": {
      const slots = intent.slots ?? {};
      // An answer to "¿Qué capítulo de …?" ("capítulo veintiuno") comes without a book:
      // take the book, and any verses, from the question.
      const pending = slots.book?.value ? undefined : pendingFrom(env);
      const book = slots.book?.value ? slotBook(slots.book) : pendingBook;
      if (!book) {
        const heard = slots.book?.value;
        return speak(heard ? `No encontré el libro ${heard}. ${ASK}` : ASK, { reprompt: ASK });
      }
      const name = spokenName(book);
      // A number Alexa heard but couldn't read ("?") means the request didn't come through whole.
      if (
        ["chapter", "verse", "toChapter", "toVerse"].some((k) => slots[k]?.value && slotNumber(slots[k]) === undefined)
      ) {
        const ask = `No te entendí bien. Dime el capítulo y los versículos de ${name}, por ejemplo: capítulo 1 versículos del 1 al 3.`;
        return speak(ask, { reprompt: ask, pending: { book: book.num } });
      }
      // spokenVerse (PlayVerseIntent) takes any words: ones that aren't a verse number, like a
      // trailing "por favor", are ignored rather than re-asked.
      let spokenVerse = slotNumber(slots.spokenVerse);
      let spokenChapter = slotNumber(slots.chapter);
      // Over a hundred Spanish has no "y": "Salmo ciento diecinueve" can come as chapter
      // "ciento" (100) and verse 19. In Salmos that reads as chapter 119.
      if (spokenVerse !== undefined && spokenChapter === 100 && 100 + spokenVerse <= book.chapters) {
        spokenChapter = 100 + spokenVerse;
        spokenVerse = undefined;
      }
      const ownVerse = slotNumber(slots.verse) ?? spokenVerse;
      const fromPending = ownVerse === undefined && pending?.verse !== undefined;
      let verse = ownVerse ?? pending?.verse;
      const toVerse = slotNumber(slots.toVerse) ?? (fromPending ? pending!.toVerse : undefined);
      const toChapter = slotNumber(slots.toChapter);
      // PlayVerseIntent is PlayIntent with the verse in its own slot type (see scripts/model.ts).
      const playIntent = fromPending
        ? pending!.from
          ? "PlayFromVerseIntent"
          : "PlayIntent"
        : intent.name === "PlayVerseIntent"
          ? "PlayIntent"
          : intent.name;
      // A one-chapter book (Abdías, Judas…) can be asked for by verse alone.
      let chapter = spokenChapter ?? (verse !== undefined && book.chapters === 1 ? 1 : undefined);

      // "Juan tres dieciséis" can reach us as chapter 316: split it into chapter and verse.
      if (chapter !== undefined && chapter > book.chapters && verse === undefined && toChapter === undefined) {
        const split = await splitReference(book, chapter, load);
        if (split) ({ chapter, verse } = split);
      }

      if (chapter === undefined && verse !== undefined) {
        // The book and verses wait in the session for the answer ("capítulo tres").
        const ask = `¿De qué capítulo de ${name}? Por ejemplo: capítulo 1.`;
        const from = playIntent === "PlayFromVerseIntent";
        return speak(ask, {
          reprompt: ask,
          pending: { book: book.num, verse, ...(toVerse !== undefined ? { toVerse } : {}), ...(from ? { from } : {}) },
        });
      }
      if (chapter === undefined) {
        if (book.chapters === 1) {
          return playFrom({ book: book.num, chapter: 1, endBook: book.num, endChapter: 1 }, 0);
        }
        // Never guess the whole book: that's PlayBookIntent ("el libro de …").
        const ask = `¿Qué capítulo de ${name}? Por ejemplo: capítulo 1. Para todo el libro, di: todo el libro.`;
        return speak(ask, { reprompt: ask, pending: { book: book.num } });
      }
      if (chapter < 1 || chapter > book.chapters) {
        const ask = `¿Qué capítulo de ${name}? Por ejemplo: capítulo 1.`;
        return speak(`${name} tiene ${book.chapters} ${book.chapters === 1 ? "capítulo" : "capítulos"}. ${ask}`, {
          reprompt: ask,
          pending: {
            book: book.num,
            ...(verse !== undefined ? { verse } : {}),
            ...(verse !== undefined && toVerse !== undefined ? { toVerse } : {}),
            ...(verse !== undefined && playIntent === "PlayFromVerseIntent" ? { from: true } : {}),
          },
        });
      }
      if (verse !== undefined && playIntent === "PlayIntent") {
        // One verse, or a verse range: a clip that stops at the end of the last verse.
        const asked = toVerse ?? verse;
        if (asked < verse) {
          return speak(`No puedo ir del versículo ${verse} al ${asked}. ${ASK}`, { reprompt: ASK });
        }
        const data = await load(book.num, chapter);
        if (data.verses[verse] === undefined) {
          return speak(`No encontré el versículo ${verse} en ${name} ${chapter}. ${ASK}`, { reprompt: ASK });
        }
        // A range past the chapter's last verse stops at that last verse.
        const lastVerse = Math.max(...Object.keys(data.verses).map(Number));
        let to = Math.min(asked, lastVerse);
        while (data.verses[to] === undefined) to--;
        const pos = { book: book.num, chapter, endBook: book.num, endChapter: chapter, verses: { from: verse, to } };
        return playFrom(pos, 0);
      }
      let end = chapter;
      if (verse === undefined && toChapter !== undefined) {
        if (toChapter < chapter || toChapter > book.chapters) {
          return speak(`No puedo ir del capítulo ${chapter} al ${toChapter} de ${name}. ${ASK}`, { reprompt: ASK });
        }
        end = toChapter;
      }
      const pos = { book: book.num, chapter, endBook: book.num, endChapter: end };
      if (verse === undefined) {
        return playFrom(pos, 0);
      }
      const data = await load(book.num, chapter);
      const offset = data.verses[verse];
      if (offset === undefined) {
        return speak(`No encontré el versículo ${verse} en ${name} ${chapter}. ${ASK}`, { reprompt: ASK });
      }
      return {
        version: "1.0",
        response: {
          directives: [playDirective({ url: data.url, title: `${name} ${chapter}` }, pos, offset, "REPLACE_ALL")],
          shouldEndSession: true,
        },
      };
    }

    case "AMAZON.PauseIntent":
    case "AMAZON.StopIntent":
    case "AMAZON.CancelIntent":
      return stop();

    case "AMAZON.ResumeIntent":
      return current
        ? playFrom(current, resumeOffset(player))
        : speak("No hay ninguna lectura que reanudar.", { end: true });

    case "AMAZON.StartOverIntent":
      return current ? playFrom(current, 0) : speak("No hay ninguna lectura que empezar de nuevo.", { end: true });

    case "AMAZON.NextIntent":
    case "AMAZON.PreviousIntent": {
      const pos = step(intent.name === "AMAZON.NextIntent" ? "next" : "previous");
      if (!pos) return speak("No hay otro capítulo en esa dirección.", { end: true });
      return playFrom(pos, 0);
    }

    // A misheard answer or "ayuda" keeps the book (and verses) the question was waiting on.
    case "AMAZON.HelpIntent": {
      const pending = pendingFrom(env);
      const again = pending ? `¿Qué capítulo de ${spokenName(bookByNumber(pending.book)!)}?` : ASK;
      return speak(`${HELP} ${pending ? again : ""}`.trim(), { reprompt: again, pending });
    }

    case "AMAZON.FallbackIntent": {
      const pending = pendingFrom(env);
      const again = pending
        ? `¿Qué capítulo de ${spokenName(bookByNumber(pending.book)!)}? Por ejemplo: capítulo 1.`
        : ASK;
      return speak(`No entendí. ${again}`, { reprompt: again, pending });
    }

    case "AMAZON.NavigateHomeIntent":
      return { version: "1.0", response: { shouldEndSession: true } };

    default:
      return speak("Eso no lo puedo hacer en esta lectura.", { end: true });
  }
}

/** Where to pick up: the saved offset, or the start once the chapter has finished. */
function resumeOffset(player: { offsetInMilliseconds?: number; playerActivity?: string } | undefined): number {
  return player?.playerActivity === "FINISHED" ? 0 : (player?.offsetInMilliseconds ?? 0);
}

/** The skill ID the request was sent to. */
export function applicationId(env: AlexaRequestEnvelope): string | undefined {
  return env.context?.System?.application?.applicationId ?? env.session?.application?.applicationId;
}
