// Fixtures: a throwaway test root and leaf (CN/SAN echo-api.amazon.com, valid
// 2026-12-17 to 2036-12-14) made with openssl; only the signature over body.json
// is committed, never a private key.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { pemToDers, rawTbs, validCertUrl, verifyAlexaRequest, VerificationError } from "../src/verify.ts";
import { TRUSTED_ROOTS_PEM } from "../src/roots.ts";

const fx = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const body = new TextEncoder().encode(fx("body.json"));
const now = new Date("2027-01-01T00:00:00Z");
const URL_OK = "https://s3.amazonaws.com/echo.api/echo-api-cert.pem";

const base = {
  certUrl: URL_OK,
  signature: fx("signature.b64").trim(),
  body,
  now,
  fetchChain: async () => fx("chain.pem"),
  rootsPem: [fx("root.pem")],
};

describe("validCertUrl", () => {
  it.each([
    "https://s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/echo.api/../echo.api/echo-api-cert.pem",
    "HTTPS://s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://S3.AMAZONAWS.COM/echo.api/echo-api-cert.pem",
  ])("accepts %s", (u) => expect(validCertUrl(u)).toBe(true));

  it.each([
    "http://s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://notamazon.com/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem",
    "https://s3.amazonaws.com/invalid.path/echo-api-cert.pem",
    "https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/echo.api/../evil/cert.pem",
    "https://user@s3.amazonaws.com/echo.api/cert.pem",
    "https://s3.amazonaws.com/echo.api/echo-api-cert-12.pem?x=1",
    "https://s3.amazonaws.com/echo.api/echo-api-cert-12.pem#x",
    "https://s3.amazonaws.com/echo.api/%65cho-api-cert-12.pem",
    "not a url",
  ])("rejects %s", (u) => expect(validCertUrl(u)).toBe(false));
});

describe("verifyAlexaRequest", () => {
  it("accepts a correctly signed body", async () => {
    await expect(verifyAlexaRequest(base)).resolves.toBeUndefined();
  });

  it("rejects a changed body", async () => {
    const changed = new TextEncoder().encode(fx("body.json").replace("LaunchRequest", "IntentRequest"));
    await expect(verifyAlexaRequest({ ...base, body: changed })).rejects.toThrow(VerificationError);
  });

  it("rejects a chain that ends in an untrusted root", async () => {
    await expect(verifyAlexaRequest({ ...base, rootsPem: [fx("other-root.pem")] })).rejects.toThrow(/not trusted/);
  });

  it("rejects the real Amazon roots for the test chain", async () => {
    await expect(verifyAlexaRequest({ ...base, rootsPem: TRUSTED_ROOTS_PEM })).rejects.toThrow(/not trusted/);
  });

  it("rejects a leaf that is not echo-api.amazon.com", async () => {
    await expect(
      verifyAlexaRequest({
        ...base,
        fetchChain: async () => fx("bad-chain.pem"),
        signature: fx("bad-signature.b64").trim(),
      }),
    ).rejects.toThrow(/not for Alexa/);
  });

  it("rejects an expired certificate", async () => {
    await expect(verifyAlexaRequest({ ...base, now: new Date("2040-01-01T00:00:00Z") })).rejects.toThrow(/expired/);
  });

  it("rejects a missing signature or bad URL before downloading anything", async () => {
    const fetchChain = async () => {
      throw new Error("should not download");
    };
    await expect(verifyAlexaRequest({ ...base, fetchChain, signature: null })).rejects.toThrow(/missing signature/);
    await expect(
      verifyAlexaRequest({ ...base, fetchChain, certUrl: "https://example.com/echo.api/x.pem" }),
    ).rejects.toThrow(/bad certificate URL/);
  });
});

describe("certificate parsing", () => {
  it("reads both embedded roots and their TBS bytes", () => {
    const ders = TRUSTED_ROOTS_PEM.flatMap(pemToDers);
    expect(ders).toHaveLength(2);
    for (const d of ders) expect(rawTbs(d).length).toBeGreaterThan(100);
  });
});

// Amazon's real chain as served (leaf, Amazon RSA 2048 M01, Amazon Root CA 1
// cross-signed by Starfield Services G2, Starfield Services G2 cross-signed by
// Starfield Class 2, which isn't trusted here). The walk must stop at Amazon Root
// CA 1 and get as far as the body signature.
describe("Amazon's real certificate chain", () => {
  const amazon = {
    certUrl: "https://s3.amazonaws.com/echo.api/echo-api-cert-12.pem",
    signature: btoa("not a real signature"),
    body: new TextEncoder().encode("{}"),
    fetchChain: async () => fx("amazon-echo-api-cert-12.pem"),
  };

  it("is trusted while the leaf is valid", async () => {
    await expect(verifyAlexaRequest({ ...amazon, now: new Date("2023-06-01T00:00:00Z") })).rejects.toThrow(
      /signature does not match/,
    );
  });

  it("is refused once the leaf has expired", async () => {
    await expect(verifyAlexaRequest({ ...amazon, now: new Date("2024-06-01T00:00:00Z") })).rejects.toThrow(/expired/);
  });

  it("is refused when an intermediate is dropped", async () => {
    const [leaf, , ...rest] = fx("amazon-echo-api-cert-12.pem").split(/(?<=-----END CERTIFICATE-----)\s*/);
    const broken = [leaf, ...rest].join("\n");
    await expect(
      verifyAlexaRequest({ ...amazon, fetchChain: async () => broken, now: new Date("2023-06-01T00:00:00Z") }),
    ).rejects.toThrow(/broken certificate chain/);
  });
});
