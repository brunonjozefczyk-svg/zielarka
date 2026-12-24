import { getCache } from "@vercel/functions";

// Cache entries must contain only the public projection. Editor reads bypass both layers.
type Region = Pick<ReturnType<typeof getCache>, "get" | "set" | "expireTag">;
const LEGACY_SECONDS = 2 * 60 * 60;
const RETRY_SECONDS = 60;
const DENIED_SECONDS = 60 * 60;
const STALE_MS = 120_000;

// A cache outage must never turn a completed editor write into a failed save.
async function bestEffort(operation: () => Promise<void>) {
  try {
    await operation();
  } catch {
    // Blob is the source of truth.
  }
}

export class BlobReadError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Odczyt nie powiódł się (${status}).`);
    this.status = status;
  }
}

// On Hobby the cache is shared by projects. Never use a credential or a private URL as a key.
export function publicScope(version: string, token: string) {
  const store = /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(token)?.[1];
  return store ? `zielarka:${version}:${store.toLowerCase()}` : "";
}

export function createPublicReader<T extends object>(
  freshMs: number,
  scope: () => string,
  project: (doc: T) => T,
  region: () => Region | null = () => (process.env.VERCEL === "1" ? getCache() : null),
) {
  let last: T | undefined;
  let nextCheck = 0;
  let staleUntil = 0;
  let previousKey: string | undefined;
  let failure: unknown;
  let pending: Promise<T> | undefined;
  let generation = 0;

  function reset(value?: T) {
    generation++;
    pending = undefined;
    failure = undefined;
    last = value;
    nextCheck = value ? Date.now() + freshMs : 0;
    staleUntil = nextCheck + STALE_MS;
    previousKey = undefined;
  }

  async function invalidate(value?: T) {
    reset(value);
    await bestEffort(async () => {
      const tag = scope();
      const cache = region();
      if (!cache || !tag) return;
      // A late response from a different instance must not repopulate the new key.
      await Promise.all([
        bestEffort(() => cache.expireTag(tag)),
        bestEffort(() =>
          cache.set(tag + ":epoch", crypto.randomUUID(), { ttl: LEGACY_SECONDS * 2 }),
        ),
      ]);
    });
  }

  // Only for reads which would otherwise enumerate Blob. Never cache an error as an empty document.
  async function legacy(load: () => Promise<T>): Promise<T> {
    const loadProjected = async () => project(await load());
    const started = generation;
    let key: string;
    let cache: Region | null;
    let tag: string;
    try {
      tag = scope();
      cache = region();
      if (!tag || !cache) return loadProjected();
      const epoch = await cache.get(tag + ":epoch");
      key = tag + ":" + (typeof epoch === "string" ? epoch : "initial");
      if (started === generation) {
        if (previousKey && previousKey !== key) last = undefined;
        previousKey = key;
      }
      const hit = await cache.get(key);
      if (hit && typeof hit === "object") {
        if ("denied" in hit && (hit.denied === 402 || hit.denied === 403 || hit.denied === 429))
          throw new BlobReadError(hit.denied);
        if ("data" in hit && hit.data && typeof hit.data === "object")
          return project(hit.data as T);
      }
    } catch (error) {
      if (error instanceof BlobReadError) throw error;
      return loadProjected();
    }
    const remember = async (value: object, ttl: number) => {
      if (generation !== started) return;
      await bestEffort(() => cache.set(key, value, { ttl, tags: [tag], name: "zielarka-public" }));
    };
    try {
      const data = await loadProjected();
      await remember({ data }, LEGACY_SECONDS);
      return data;
    } catch (error) {
      if (error instanceof BlobReadError && [402, 403, 429].includes(error.status)) {
        await remember({ denied: error.status }, DENIED_SECONDS);
      }
      throw error;
    }
  }

  async function read(load: () => Promise<T>): Promise<T> {
    if (Date.now() < nextCheck) {
      if (last && Date.now() < staleUntil) return last;
      throw failure;
    }
    if (pending) return pending;
    const started = generation;
    pending = load()
      .then((data) => {
        if (started !== generation) return last ?? data;
        last = data;
        failure = undefined;
        nextCheck = Date.now() + freshMs;
        staleUntil = nextCheck + STALE_MS;
        return data;
      })
      .catch((error) => {
        if (started === generation) {
          failure = error;
          if (Date.now() >= staleUntil) last = undefined;
          nextCheck = Date.now() + RETRY_SECONDS * 1000;
        }
        if (last) return last;
        throw error;
      })
      .finally(() => {
        if (started === generation) pending = undefined;
      });
    return pending;
  }

  return { read, legacy, reset, invalidate };
}
