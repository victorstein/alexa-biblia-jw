// Checks that a request really comes from Alexa, as Amazon requires of any skill
// endpoint that is not an AWS Lambda function:
// https://developer.amazon.com/en-US/docs/alexa/custom-skills/host-a-custom-skill-as-a-web-service.html
//
// 1. SignatureCertChainUrl is https://s3.amazonaws.com(:443)/echo.api/...
// 2. The chain's first certificate is valid now and names echo-api.amazon.com.
// 3. Every certificate is signed by the next one, and the chain ends in a trusted root.
// 4. Signature-256 is the leaf's RSA-SHA256 signature over the raw request body.
// The timestamp check (150 s) is in the request handler.
import type { webcrypto } from "node:crypto";
import { AsnConvert } from "@peculiar/asn1-schema";
import { Certificate, GeneralNames, id_ce_subjectAltName } from "@peculiar/asn1-x509";
import { TRUSTED_ROOTS_PEM } from "./roots.ts";

export class VerificationError extends Error {}

const SIG_ALGS: Record<string, string> = {
  "1.2.840.113549.1.1.11": "SHA-256",
  "1.2.840.113549.1.1.12": "SHA-384",
  "1.2.840.113549.1.1.13": "SHA-512",
};

const RSA_PKCS1 = "1.2.840.113549.1.1.1";

export function validCertUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "s3.amazonaws.com" &&
    (url.port === "" || url.port === "443") &&
    url.username === "" &&
    url.password === "" &&
    url.pathname.startsWith("/echo.api/")
  );
}

export function pemToDers(pem: string): Uint8Array[] {
  const out: Uint8Array[] = [];
  const re = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;
  for (let m = re.exec(pem); m; m = re.exec(pem)) {
    const b64 = m[1]!.replace(/\s+/g, "");
    const bin = atob(b64);
    const der = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) der[i] = bin.charCodeAt(i);
    out.push(der);
  }
  return out;
}

/** Returns [offset of contents, length of contents] of the DER element at `pos`. */
function derElement(der: Uint8Array, pos: number): { start: number; end: number; headerStart: number } {
  let p = pos + 1; // tag (certificates only use single-byte tags here)
  let len = der[p++]!;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new VerificationError("bad DER length");
    len = 0;
    for (let i = 0; i < n; i++) len = (len << 8) | der[p++]!;
  }
  if (p + len > der.length) throw new VerificationError("truncated DER");
  return { headerStart: pos, start: p, end: p + len };
}

/** The exact bytes of tbsCertificate, as they were signed. */
export function rawTbs(der: Uint8Array): Uint8Array {
  const outer = derElement(der, 0);
  const tbs = derElement(der, outer.start);
  return der.subarray(tbs.headerStart, tbs.end);
}

interface ParsedCert {
  der: Uint8Array;
  cert: Certificate;
}

function parse(der: Uint8Array): ParsedCert {
  try {
    return { der, cert: AsnConvert.parse(der, Certificate) };
  } catch {
    throw new VerificationError("unparseable certificate");
  }
}

async function publicKey(c: ParsedCert, hash: string): Promise<webcrypto.CryptoKey> {
  const spki = c.cert.tbsCertificate.subjectPublicKeyInfo;
  if (spki.algorithm.algorithm !== RSA_PKCS1) throw new VerificationError("only RSA keys are supported");
  return crypto.subtle.importKey(
    "spki",
    AsnConvert.serialize(spki),
    { name: "RSASSA-PKCS1-v1_5", hash },
    false,
    ["verify"],
  );
}

async function signedBy(child: ParsedCert, issuer: ParsedCert): Promise<boolean> {
  const hash = SIG_ALGS[child.cert.signatureAlgorithm.algorithm];
  if (!hash) return false;
  const key = await publicKey(issuer, hash);
  return crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    new Uint8Array(child.cert.signatureValue),
    rawTbs(child.der),
  );
}

function validAt(c: ParsedCert, now: Date): boolean {
  const v = c.cert.tbsCertificate.validity;
  return v.notBefore.getTime().getTime() <= now.getTime() && now.getTime() <= v.notAfter.getTime().getTime();
}

function dnsNames(c: ParsedCert): string[] {
  const ext = c.cert.tbsCertificate.extensions?.find((e) => e.extnID === id_ce_subjectAltName);
  if (!ext) return [];
  const names = AsnConvert.parse(ext.extnValue.buffer, GeneralNames);
  return names.map((n) => n.dNSName).filter((n): n is string => typeof n === "string");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface VerifyOptions {
  certUrl: string | null;
  signature: string | null;
  body: Uint8Array;
  now?: Date;
  fetchChain?: (url: string) => Promise<string>;
  rootsPem?: readonly string[];
  expectedName?: string;
}

const chainCache = new Map<string, { pem: string; until: number }>();

async function defaultFetchChain(url: string): Promise<string> {
  const hit = chainCache.get(url);
  if (hit && hit.until > Date.now()) return hit.pem;
  const res = await fetch(url);
  if (!res.ok) throw new VerificationError(`certificate download failed: ${res.status}`);
  const pem = await res.text();
  chainCache.set(url, { pem, until: Date.now() + 3600_000 });
  return pem;
}

export async function verifyAlexaRequest(opts: VerifyOptions): Promise<void> {
  const now = opts.now ?? new Date();
  const expectedName = opts.expectedName ?? "echo-api.amazon.com";
  if (!opts.certUrl || !validCertUrl(opts.certUrl)) throw new VerificationError("bad certificate URL");
  if (!opts.signature) throw new VerificationError("missing signature");

  const pem = await (opts.fetchChain ?? defaultFetchChain)(opts.certUrl);
  const chain = pemToDers(pem).map(parse);
  if (chain.length === 0) throw new VerificationError("empty certificate chain");
  const roots = (opts.rootsPem ?? TRUSTED_ROOTS_PEM).flatMap(pemToDers).map(parse);

  const leaf = chain[0]!;
  if (!dnsNames(leaf).includes(expectedName)) throw new VerificationError("certificate is not for Alexa");
  for (const c of chain) if (!validAt(c, now)) throw new VerificationError("certificate expired or not yet valid");

  for (let i = 0; i + 1 < chain.length; i++) {
    if (!(await signedBy(chain[i]!, chain[i + 1]!))) throw new VerificationError("broken certificate chain");
  }
  const top = chain[chain.length - 1]!;
  let anchored = roots.some((r) => sameBytes(r.der, top.der));
  for (const r of roots) {
    if (anchored) break;
    try {
      anchored = await signedBy(top, r);
    } catch {
      anchored = false;
    }
  }
  if (!anchored) throw new VerificationError("certificate chain is not trusted");

  let sig: Uint8Array;
  try {
    sig = Uint8Array.from(atob(opts.signature), (ch) => ch.charCodeAt(0));
  } catch {
    throw new VerificationError("bad signature encoding");
  }
  const key = await publicKey(leaf, "SHA-256");
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sig, opts.body);
  if (!ok) throw new VerificationError("signature does not match the body");
}
