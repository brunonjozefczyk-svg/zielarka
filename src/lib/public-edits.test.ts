import assert from "node:assert/strict";
import test from "node:test";
import { readEdits, readPublicEdits, saveCopy } from "./site-store.server.ts";

test("widok strony współdzieli odczyt, a zapis używa świeżej pełnej wersji", async (t) => {
  const env = process.env;
  process.env = {
    ...env,
    BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_local_testonly",
    VERCEL: "1",
    RUNTIME_CACHE_DISABLE_BUILD_CACHE: "true",
  };
  t.after(() => {
    process.env = env;
  });
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  let lists = 0;
  let denied = true;
  let file = "zielarka/docs/1.json";
  const origin = "https://local.public.blob.vercel-storage.com/";
  let stored = {
    copy: { title: "test", other: "treść" },
    images: { "img.herb.testowy-szkic": "https://local.invalid/private.png" },
    herbs: {},
    entries: [
      {
        slug: "testowy-szkic",
        status: "draft",
        name: "Roboczy",
        image: "https://local.invalid/private.png",
      },
    ],
  };
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.href === origin + file) return Response.json(stored);
    assert.equal(url.host, "vercel.com");
    if (init?.method === "PUT") {
      file = url.searchParams.get("pathname")!;
      stored = JSON.parse(String(init.body));
      return Response.json({ url: origin + file });
    }
    if (url.searchParams.has("url")) return new Response(null, { status: 404 });
    assert.equal(url.searchParams.get("prefix"), "zielarka/docs/");
    lists++;
    if (denied) return new Response(null, { status: 403 });
    return Response.json({ blobs: [{ url: origin + file, pathname: file }] });
  });
  for (let i = 0; i < 100; i++) {
    assert.deepEqual((await readPublicEdits()).copy, {});
    t.mock.timers.tick(6000);
  }
  assert.equal(lists, 1);
  await assert.rejects(saveCopy("title", "nie zapisuj"), /403/);
  assert.equal(stored.copy.title, "test");
  denied = false;
  t.mock.timers.tick(3_600_000);
  lists = 0;
  const pages = await Promise.all(Array.from({ length: 100 }, () => readPublicEdits()));
  assert.equal(lists, 1);
  assert.ok(pages.every((page) => page.copy.title === "test" && !page.entries.length));
  assert.equal(JSON.stringify(pages).includes("private.png"), false);
  for (let i = 0; i < 100; i++) {
    t.mock.timers.tick(6000);
    assert.equal((await readPublicEdits()).copy.title, "test");
  }
  assert.equal(lists, 1);
  stored.copy.other = "z innego urządzenia";
  await saveCopy("title", "po zmianie");
  assert.equal(stored.copy.other, "z innego urządzenia");
  assert.equal(stored.entries.length, 1);
  assert.equal((await readEdits()).entries.length, 1);
  assert.equal((await readPublicEdits()).copy.title, "po zmianie");
  t.mock.timers.tick(6000);
  assert.equal((await readPublicEdits()).copy.title, "po zmianie");
  assert.equal((await readPublicEdits()).entries.length, 0);
});
