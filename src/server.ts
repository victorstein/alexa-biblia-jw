// The container's entry point: a plain node:http server in front of handleFetch.
// Built ahead of time with `bun compile` into one native executable (see the Dockerfile); `bun src/server.ts` runs it from source.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { handleFetch, type Env } from "./index.ts";

const MAX_BODY = 256 * 1024; // Alexa requests are a few KB.

export async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  if (req.method !== "GET" && req.method !== "HEAD") {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY) throw new TooLarge();
      chunks.push(chunk);
    }
  }
  // handleFetch reads the path, and the Host header for the clip links it hands Alexa.
  return new Request(new URL(req.url ?? "/", "http://localhost").href, {
    method: req.method,
    headers,
    body: chunks.length ? (Buffer.concat(chunks) as Uint8Array<ArrayBuffer>) : undefined,
  });
}

export class TooLarge extends Error {}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((v, k) => res.setHeader(k, v));
  if (!response.body) {
    res.end();
    return;
  }
  // Streamed, so a verse clip from jw.org isn't held in memory.
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
}

export function makeServer(env: Env) {
  return createServer(async (req, res) => {
    try {
      await send(res, await handleFetch(await toRequest(req), env));
    } catch (err) {
      if (err instanceof TooLarge) {
        res.statusCode = 413;
        res.end("Payload too large\n");
        return;
      }
      if (res.headersSent) {
        // The audio had started: a listener who stops or skips closes the socket, which is normal.
        if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
          console.error(`stream: ${(err as Error).message}`);
        }
        res.destroy();
        return;
      }
      console.error(`unhandled: ${(err as Error).message}`);
      res.statusCode = 500;
      res.end("Internal error\n");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  const env: Env = { ALEXA_SKILL_IDS: process.env.ALEXA_SKILL_IDS, PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL };
  const server = makeServer(env);
  server.listen(port, () => {
    const ids = env.ALEXA_SKILL_IDS?.split(",").filter((s) => s.trim()).length ?? 0;
    console.log(`alexa-biblia-jw listening on :${port} (${ids} skill id(s) allowed)`);
  });
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => server.close(() => process.exit(0)));
}
