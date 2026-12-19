// A small in-process cache: entries expire after a fixed time, and the least recently
// used entry goes first once the cache is full, so its memory has a hard ceiling.
// Concurrent misses for one key share a single lookup.
//
// jw.org's audio and verse markers don't change for months, so the callers keep entries
// for 60 days. The process runs as one Swarm task pinned to stein-cloud, so there is no
// second replica to share a cache with; a restart starts cold, and the Cloudflare edge
// keeps the clips themselves in the meantime (see the clip route's cache-control).

export const DAY_MS = 24 * 3600 * 1000;
export const CACHE_TTL_MS = 60 * DAY_MS;

export interface CacheStats {
  size: number;
  hits: number;
  misses: number;
}

export class TtlCache<V> {
  readonly #entries = new Map<string, { at: number; value: V }>();
  readonly #inflight = new Map<string, Promise<V>>();
  #hits = 0;
  #misses = 0;

  readonly max: number;
  readonly ttlMs: number;

  // No parameter properties: Node runs this file with type stripping, which can't erase them.
  constructor(max: number, ttlMs: number = CACHE_TTL_MS) {
    this.max = max;
    this.ttlMs = ttlMs;
  }

  /** The value if it is still fresh; marks it recently used. */
  get(key: string, now: number = Date.now()): V | undefined {
    const e = this.#entries.get(key);
    if (!e) return undefined;
    if (now - e.at >= this.ttlMs || now < e.at) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, e);
    return e.value;
  }

  set(key: string, value: V, now: number = Date.now()): V {
    this.#entries.delete(key);
    this.#entries.set(key, { at: now, value });
    while (this.#entries.size > this.max) this.#entries.delete(this.#entries.keys().next().value as string);
    return value;
  }

  /** Drops an entry, and any load for it still running so its result isn't kept. */
  delete(key: string): void {
    this.#entries.delete(key);
    this.#inflight.delete(key);
  }

  /** How long ago a fresh entry was stored, or undefined if there is none. Doesn't touch recency. */
  ageOf(key: string, now: number = Date.now()): number | undefined {
    const e = this.#entries.get(key);
    if (!e || now - e.at >= this.ttlMs || now < e.at) return undefined;
    return now - e.at;
  }

  /** Drops every entry whose key passes the test. */
  deleteWhere(test: (key: string) => boolean): void {
    for (const key of [...this.#entries.keys()]) if (test(key)) this.#entries.delete(key);
    for (const key of [...this.#inflight.keys()]) if (test(key)) this.#inflight.delete(key);
  }

  clear(): void {
    this.#entries.clear();
    this.#inflight.clear();
    this.#hits = 0;
    this.#misses = 0;
  }

  /**
   * The cached value, or the result of `load`, which is then cached. A failed load is
   * not cached. Callers that miss at the same time wait on the same load.
   */
  async getOrLoad(key: string, load: () => Promise<V>, now: number = Date.now()): Promise<V> {
    const hit = this.get(key, now);
    if (hit !== undefined) {
      this.#hits++;
      return hit;
    }
    const running = this.#inflight.get(key);
    if (running) return running;
    this.#misses++;
    const p = load().then(
      (value) => {
        if (this.#inflight.get(key) === p) {
          this.#inflight.delete(key);
          this.set(key, value, now);
        }
        return value;
      },
      (err: unknown) => {
        if (this.#inflight.get(key) === p) this.#inflight.delete(key);
        throw err;
      },
    );
    this.#inflight.set(key, p);
    return p;
  }

  stats(): CacheStats {
    return { size: this.#entries.size, hits: this.#hits, misses: this.#misses };
  }
}
