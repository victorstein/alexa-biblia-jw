// Turns Alexa requests into speech and AudioPlayer directives.
import { BOOKS, bookByNumber, findBook, spokenName, type Book } from "./books.ts";
import { getChapter, type Chapter, type Fetcher } from "./jw.ts";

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
  session?: { application?: { applicationId?: string } };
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
  response: {
    outputSpeech?: { type: "PlainText"; text: string };
    reprompt?: { outputSpeech: { type: "PlainText"; text: string } };
    directives?: unknown[];
    shouldEndSession?: boolean;
  };
}

// ---- Playback position, carried in the AudioPlayer token ------------------

/** What is playing: the current chapter and the last chapter of the reading. */
export interface Position {
  book: number;
  chapter: number;
  endBook: number;
  endChapter: number;
}

export function encodeToken(p: Position): string {
  return `nwt:${p.book}:${p.chapter}:${p.endBook}:${p.endChapter}`;
}

export function decodeToken(token: string | undefined): Position | undefined {
  const m = token?.match(/^nwt:(\d+):(\d+):(\d+):(\d+)$/);
  if (!m) return undefined;
  const [book, chapter, endBook, endChapter] = m.slice(1).map(Number) as [number, number, number, number];
  if (!validRef(book, chapter) || !validRef(endBook, endChapter)) return undefined;
  return { book, chapter, endBook, endChapter };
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

// ---- Responses ------------------------------------------------------------

function speak(text: string, opts: { reprompt?: string; end?: boolean } = {}): AlexaResponseEnvelope {
  return {
    version: "1.0",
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

function playDirective(
  chapter: Chapter,
  pos: Position,
  offsetMs: number,
  behavior: "REPLACE_ALL" | "ENQUEUE",
  expectedPreviousToken?: string,
): unknown {
  const book = bookByNumber(chapter.book)!;
  return {
    type: "AudioPlayer.Play",
    playBehavior: behavior,
    audioItem: {
      stream: {
        url: chapter.url,
        token: encodeToken(pos),
        offsetInMilliseconds: offsetMs,
        ...(expectedPreviousToken ? { expectedPreviousToken } : {}),
      },
      metadata: {
        title: `${spokenName(book)} ${chapter.chapter}`,
        subtitle: "Traducción del Nuevo Mundo",
      },
    },
  };
}

const HELP =
  "Dime un libro y un capítulo de la Biblia, por ejemplo: Ezequiel capítulo seis, " +
  "o Salmos veintitrés versículo cuatro. También puedes pedir un libro completo.";
const ASK = "¿Qué libro y capítulo quieres escuchar?";

// ---- Slots ----------------------------------------------------------------

function slotNumber(slot: Slot | undefined): number | undefined {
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

// ---- Handler --------------------------------------------------------------

export interface Deps {
  fetcher?: Fetcher;
}

export async function handle(env: AlexaRequestEnvelope, deps: Deps = {}): Promise<AlexaResponseEnvelope> {
  const req = env.request;
  const player = env.context?.AudioPlayer;
  const current = decodeToken(player?.token);
  const load = (book: number, chapter: number) => getChapter(book, chapter, deps.fetcher);

  const playFrom = async (pos: Position, offsetMs: number, intro?: string): Promise<AlexaResponseEnvelope> => {
    const chapter = await load(pos.book, pos.chapter);
    const res: AlexaResponseEnvelope = {
      version: "1.0",
      response: { directives: [playDirective(chapter, pos, offsetMs, "REPLACE_ALL")], shouldEndSession: true },
    };
    if (intro) res.response.outputSpeech = { type: "PlainText", text: intro };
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
      ...ref,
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
    case "AudioPlayer.PlaybackFailed":
      return empty();

    case "AudioPlayer.PlaybackNearlyFinished": {
      const pos = decodeToken(req.token);
      if (!pos || order(pos.book, pos.chapter) >= order(pos.endBook, pos.endChapter)) return empty();
      const ref = nextRef(pos.book, pos.chapter);
      if (!ref) return empty();
      const nextPos = { ...ref, endBook: pos.endBook, endChapter: pos.endChapter };
      const chapter = await load(ref.book, ref.chapter);
      return { version: "1.0", response: { directives: [playDirective(chapter, nextPos, 0, "ENQUEUE", req.token)] } };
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
  switch (intent.name) {
    case "PlayIntent": {
      const slots = intent.slots ?? {};
      const book = slotBook(slots.book);
      if (!book) {
        const heard = slots.book?.value;
        return speak(heard ? `No encontré el libro ${heard}. ${ASK}` : ASK, { reprompt: ASK });
      }
      const name = spokenName(book);
      const chapter = slotNumber(slots.chapter);
      const toChapter = slotNumber(slots.toChapter);
      const verse = slotNumber(slots.verse);

      if (chapter === undefined) {
        return playFrom({ book: book.num, chapter: 1, endBook: book.num, endChapter: book.chapters }, 0, `${name}, el libro completo.`);
      }
      if (chapter < 1 || chapter > book.chapters) {
        return speak(`${name} tiene ${book.chapters} ${book.chapters === 1 ? "capítulo" : "capítulos"}. ${ASK}`, { reprompt: ASK });
      }
      let end = chapter;
      if (toChapter !== undefined) {
        if (toChapter < chapter || toChapter > book.chapters) {
          return speak(`No puedo ir del capítulo ${chapter} al ${toChapter} de ${name}. ${ASK}`, { reprompt: ASK });
        }
        end = toChapter;
      }
      const pos = { book: book.num, chapter, endBook: book.num, endChapter: end };
      if (verse === undefined) {
        const intro = end === chapter ? `${name}, capítulo ${chapter}.` : `${name}, capítulos ${chapter} al ${end}.`;
        return playFrom(pos, 0, intro);
      }
      const data = await load(book.num, chapter);
      const offset = data.verses[verse];
      if (offset === undefined) {
        return speak(`No encontré el versículo ${verse} en ${name} ${chapter}. ${ASK}`, { reprompt: ASK });
      }
      return {
        version: "1.0",
        response: {
          outputSpeech: { type: "PlainText", text: `${name} ${chapter}, desde el versículo ${verse}.` },
          directives: [playDirective(data, pos, offset, "REPLACE_ALL")],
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
      return playFrom(pos, 0, `${spokenName(bookByNumber(pos.book)!)}, capítulo ${pos.chapter}.`);
    }

    case "AMAZON.HelpIntent":
      return speak(HELP, { reprompt: ASK });

    case "AMAZON.FallbackIntent":
      return speak(`No entendí. ${ASK}`, { reprompt: ASK });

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
