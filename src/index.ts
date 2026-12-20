import { parseClipPath, serveClip } from "./clip.ts";
import { applicationId, handle, pendingFrom, type AlexaRequestEnvelope } from "./skill.ts";
import { VerificationError, verifyAlexaRequest } from "./verify.ts";

export interface Env {
  /** Comma-separated skill IDs (amzn1.ask.skill.…) this endpoint answers. Empty answers none. */
  ALEXA_SKILL_IDS?: string;
  /** This server's public origin for verse-range clips. Default: https://<Host of the request>. */
  PUBLIC_BASE_URL?: string;
}

const MAX_AGE_MS = 150_000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json;charset=UTF-8" },
  });
}

export function allowedIds(env: Env): Set<string> {
  return new Set(
    (env.ALEXA_SKILL_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export interface Hooks {
  verify?: typeof verifyAlexaRequest;
  now?: () => number;
  deps?: Parameters<typeof handle>[1];
}

/**
 * One log line per Alexa request: its type, the intent and each slot as Alexa heard it
 * (raw value, and the book it resolved to). No user, device or session ids.
 */
export function describeRequest(envelope: AlexaRequestEnvelope): string {
  const req = envelope.request;
  const parts = [`alexa ${req.type}`];
  if (req.locale) parts.push(req.locale);
  if (req.intent) {
    parts.push(req.intent.name);
    for (const slot of Object.values(req.intent.slots ?? {})) {
      if (slot.value === undefined) continue;
      const match = slot.resolutions?.resolutionsPerAuthority?.find((a) => a.status?.code === "ER_SUCCESS_MATCH");
      const resolved = match?.values?.[0]?.value?.name;
      parts.push(`${slot.name}=${JSON.stringify(slot.value)}${resolved ? `→${JSON.stringify(resolved)}` : ""}`);
    }
  }
  // The book (and verses) waiting for the answer to a question, never ids.
  const pending = pendingFrom(envelope);
  if (pending) parts.push(`pending=${JSON.stringify(pending)}`);
  if ("error" in req && req.error) parts.push(`error=${JSON.stringify(req.error)}`);
  return parts.join(" ");
}

export async function handleFetch(request: Request, env: Env, hooks: Hooks = {}): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") return new Response("ok\n");
  if (url.pathname.startsWith("/clip/") && (request.method === "GET" || request.method === "HEAD")) {
    // No query strings: they would only let a caller bypass the edge cache.
    const clip = url.search ? undefined : parseClipPath(url.pathname);
    if (!clip) return new Response("Not found\n", { status: 404 });
    try {
      return await serveClip(request, clip, hooks.deps?.fetcher);
    } catch (err) {
      console.error(`clip ${url.pathname} failed: ${(err as Error).message}`);
      return new Response("Bad gateway\n", { status: 502 });
    }
  }
  if (url.pathname !== "/" || request.method !== "POST") return new Response("Not found\n", { status: 404 });

  const body = new Uint8Array(await request.arrayBuffer());
  try {
    await (hooks.verify ?? verifyAlexaRequest)({
      certUrl: request.headers.get("SignatureCertChainUrl"),
      signature: request.headers.get("Signature-256"),
      body,
    });
  } catch (err) {
    if (err instanceof VerificationError) {
      console.warn(`rejected request: ${err.message}`);
      return json({ error: "invalid signature" }, 400);
    }
    throw err;
  }

  let envelope: AlexaRequestEnvelope;
  try {
    envelope = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }

  const now = hooks.now?.() ?? Date.now();
  const sent = Date.parse(envelope?.request?.timestamp ?? "");
  if (!Number.isFinite(sent) || Math.abs(now - sent) > MAX_AGE_MS) {
    console.warn("rejected request: stale or missing timestamp");
    return json({ error: "stale request" }, 400);
  }

  const appId = applicationId(envelope);
  if (!appId || !allowedIds(env).has(appId)) {
    console.warn(`rejected request for skill ${appId ?? "(none)"}`);
    return json({ error: "unknown skill" }, 403);
  }

  try {
    console.log(describeRequest(envelope));
    const baseUrl = (env.PUBLIC_BASE_URL || `https://${request.headers.get("host") ?? url.host}`).replace(/\/+$/, "");
    return json(await handle(envelope, { baseUrl, ...hooks.deps }));
  } catch (err) {
    console.error(`request ${envelope.request.type} failed: ${(err as Error).message}`);
    return json({
      version: "1.0",
      response:
        envelope.request.type.startsWith("AudioPlayer.") || envelope.request.type.startsWith("PlaybackController.")
          ? {}
          : {
              outputSpeech: {
                type: "PlainText",
                text: "No pude obtener el audio de jw.org en este momento. Intenta de nuevo más tarde.",
              },
              shouldEndSession: true,
            },
    });
  }
}
