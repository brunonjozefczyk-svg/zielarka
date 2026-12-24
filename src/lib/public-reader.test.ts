import assert from "node:assert/strict";
import test from "node:test";
import { BlobReadError, createPublicReader, publicScope } from "./public-reader.server.ts";

type Page = { title: string; draft?: string };
const project = ({ title }: Page) => ({ title });
const scope = () => publicScope("test", "vercel_blob_rw_local_example");

function simulatedRegion() {
  const values = new Map<string, { value: unknown; end: number; tags: string[] }>();
  return {
    values,
    async get(key: string) {
      const row = values.get(key);
      return row && row.end > Date.now() ? row.value : null;
    },
    async set(key: string, value: unknown, options?: { ttl?: number; tags?: string[] }) {
      values.set(key, {
        value: structuredClone(value),
        end: Date.now() + (options?.ttl ?? 0) * 1000,
        tags: options?.tags ?? [],
      });
    },
    async expireTag(tag: string | string[]) {
      for (const [k, item] of values)
        if (item.tags.some((v) => [tag].flat().includes(v))) values.delete(k);
    },
  };
}

test("100 odczytów, zimne instancje i stały termin odświeżenia starszego formatu", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const cache = simulatedRegion();
  const instance = () => createPublicReader<Page>(5000, scope, project, () => cache);
  const reader = instance();
  let calls = 0;
  const source = async () => ({ title: "wersja " + ++calls });
  const batch = await Promise.all(
    Array.from({ length: 100 }, () => reader.read(() => reader.legacy(source))),
  );
  assert.ok(batch.every((page) => page.title === "wersja 1"));
  for (let i = 0; i < 100; i++) {
    t.mock.timers.tick(60_000);
    assert.equal((await instance().legacy(source)).title, "wersja 1");
  }
  assert.equal(calls, 1);
  t.mock.timers.tick(20 * 60_000);
  assert.equal((await instance().legacy(source)).title, "wersja 2");
  assert.doesNotMatch(JSON.stringify([...cache.values]), /example/);
});

test("odmowa nie staje się poprawną pustą stroną, po przerwie odczyt wraca", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const cache = simulatedRegion();
  const instance = () => createPublicReader<Page>(5000, scope, project, () => cache);
  let attempts = 0;
  const denied = async () => {
    attempts++;
    throw new BlobReadError(403);
  };
  for (let i = 0; i < 100; i++) await assert.rejects(instance().legacy(denied), /403/);
  assert.equal(attempts, 1);
  t.mock.timers.tick(3_600_000);
  assert.equal((await instance().legacy(async () => ({ title: "powrót" }))).title, "powrót");
});

test("awaria cache nie blokuje źródła, krótka awaria źródła nie wypiera dobrego odczytu", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const cache = simulatedRegion();
  cache.get = async () => {
    throw new Error("offline");
  };
  const reader = createPublicReader<Page>(5000, scope, project, () => cache);
  const ok = await reader.read(() => reader.legacy(async () => ({ title: "treść" })));
  t.mock.timers.tick(5000);
  let calls = 0;
  const error = async () => {
    calls++;
    throw new Error("503");
  };
  for (let i = 0; i < 100; i++) assert.equal(await reader.read(error), ok);
  assert.equal(calls, 1);
  t.mock.timers.tick(60_000);
  assert.equal((await reader.read(async () => ({ title: "nowa" }))).title, "nowa");
});

test("zapis wyprzedza opóźniony odczyt w tej samej i drugiej instancji", async () => {
  const cache = simulatedRegion();
  const instance = () => createPublicReader<Page>(5000, scope, project, () => cache);
  const reader = instance();
  let finish!: (value: Page) => void;
  let start!: () => void;
  const ready = new Promise<void>((resolve) => {
    start = resolve;
  });
  const slow = () =>
    new Promise<Page>((resolve) => {
      finish = resolve;
      start();
    });
  const pending = reader.read(() => reader.legacy(slow));
  await ready;
  await reader.invalidate({ title: "zapis" });
  finish({ title: "stare" });
  assert.equal((await pending).title, "zapis");
  const remote = instance().legacy(slow);
  await new Promise((resolve) => setImmediate(resolve));
  await reader.invalidate({ title: "kolejny" });
  finish({ title: "stare" });
  await remote;
  assert.equal((await instance().legacy(async () => ({ title: "kolejny" }))).title, "kolejny");
});

test("brak cache lub wyjątek synchroniczny nie ujawnia szkiców i nie psuje zapisu", async () => {
  const cache = simulatedRegion();
  const fail = () => {
    throw new Error("offline");
  };
  const page = { title: "jawna", draft: "nie udostępniaj" };
  for (const region of [
    () => null,
    fail,
    () => ({ ...cache, expireTag: fail, set: fail }),
    () => ({ ...cache, get: fail }),
  ]) {
    const reader = createPublicReader<Page>(5000, scope, project, region);
    assert.deepEqual(await reader.legacy(async () => page), { title: "jawna" });
    await reader.invalidate({ title: "zapisana" });
    assert.equal((await reader.read(fail)).title, "zapisana");
    assert.doesNotMatch(JSON.stringify([...cache.values]), /nie udostępniaj/);
  }
});

test("po zapisie w innej instancji błąd nie przywraca wycofanej zawartości", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const cache = simulatedRegion();
  const instance = () => createPublicReader<Page>(5000, scope, project, () => cache);
  const old = instance();
  await old.read(() => old.legacy(async () => ({ title: "stara" })));
  await instance().invalidate({ title: "zapisana" });
  t.mock.timers.tick(5000);
  await assert.rejects(
    old.read(() =>
      old.legacy(async () => {
        throw new BlobReadError(403);
      }),
    ),
    /403/,
  );
});
