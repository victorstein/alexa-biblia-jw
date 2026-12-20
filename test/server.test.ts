import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { makeServer } from "../src/server.ts";

const server = makeServer({ ALEXA_SKILL_IDS: "amzn1.ask.skill.test" });
let base = "";

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("node server", () => {
  it("answers /health", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok\n");
  });

  it("rejects an unsigned Alexa request", async () => {
    const res = await fetch(base, { method: "POST", body: JSON.stringify({ request: {} }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid signature" });
  });

  it("refuses a body over 256 KB", async () => {
    const res = await fetch(base, { method: "POST", body: "x".repeat(300 * 1024) });
    expect(res.status).toBe(413);
  });

  it("404s anything else", async () => {
    expect((await fetch(`${base}/admin`)).status).toBe(404);
  });
});
