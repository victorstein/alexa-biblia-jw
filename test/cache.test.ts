import { describe, expect, it } from "bun:test";
import { TtlCache } from "../src/cache.ts";

describe("TtlCache", () => {
  it("forgets an entry once it is older than the TTL", () => {
    const c = new TtlCache<number>(10, 1000);
    c.set("a", 1, 0);
    expect(c.get("a", 999)).toBe(1);
    expect(c.get("a", 1000)).toBeUndefined();
    expect(c.stats().size).toBe(0);
  });

  it("drops the least recently used entry when full", () => {
    const c = new TtlCache<number>(2, 1000);
    c.set("a", 1, 0);
    c.set("b", 2, 0);
    c.get("a", 1); // a is now the most recent
    c.set("c", 3, 2);
    expect(c.get("a", 3)).toBe(1);
    expect(c.get("b", 3)).toBeUndefined();
    expect(c.get("c", 3)).toBe(3);
    expect(c.stats().size).toBe(2);
  });

  it("shares one load between concurrent misses and caches it", async () => {
    const c = new TtlCache<number>(10, 1000);
    let loads = 0;
    const load = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 5));
      return 7;
    };
    expect(await Promise.all([c.getOrLoad("k", load, 0), c.getOrLoad("k", load, 0)])).toEqual([7, 7]);
    expect(await c.getOrLoad("k", load, 10)).toBe(7);
    expect(loads).toBe(1);
    expect(c.stats()).toEqual({ size: 1, hits: 1, misses: 1 });
  });

  it("doesn't cache a failed load", async () => {
    const c = new TtlCache<number>(10, 1000);
    let loads = 0;
    const fail = async (): Promise<number> => {
      loads++;
      throw new Error("no");
    };
    await expect(c.getOrLoad("k", fail, 0)).rejects.toThrow("no");
    await expect(c.getOrLoad("k", fail, 0)).rejects.toThrow("no");
    expect(loads).toBe(2);
    expect(c.stats().size).toBe(0);
  });

  it("doesn't keep a load that finishes after the key was dropped", async () => {
    const c = new TtlCache<number>(10, 1000);
    let release!: (v: number) => void;
    const p = c.getOrLoad("url#1", () => new Promise<number>((r) => (release = r)), 0);
    c.deleteWhere((k) => k.startsWith("url#"));
    release(5);
    expect(await p).toBe(5);
    expect(c.get("url#1", 1)).toBeUndefined();
  });

  it("doesn't keep a load that finishes after delete()", async () => {
    const c = new TtlCache<number>(10, 1000);
    let release!: (v: number) => void;
    const p = c.getOrLoad("k", () => new Promise<number>((r) => (release = r)), 0);
    c.delete("k");
    release(5);
    expect(await p).toBe(5);
    expect(c.get("k", 1)).toBeUndefined();
    expect(c.ageOf("k", 1)).toBeUndefined();
  });

  it("reports an entry's age without changing it", () => {
    const c = new TtlCache<number>(10, 1000);
    c.set("a", 1, 100);
    expect(c.ageOf("a", 350)).toBe(250);
    expect(c.ageOf("a", 1100)).toBeUndefined();
  });

  it("treats an entry from the future as stale", () => {
    const c = new TtlCache<number>(10, 1000);
    c.set("a", 1, 500);
    expect(c.get("a", 100)).toBeUndefined();
  });
});
