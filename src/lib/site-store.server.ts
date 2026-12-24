import { timingSafeEqual } from "node:crypto";
import { BlobReadError, createPublicReader, publicScope } from "./public-reader.server";
import { herbs } from "./herbs";
import { builtinSlugs, type ManagedEntry, normalizeEntry, parseStoredEntry, slugify } from "./entries";

export type SiteEdits = {
  copy: Record<string, string>;
  images: Record<string, string>;
  herbs: Record<string, unknown>;
  entries: ManagedEntry[];
};

const DOC = "zielarka/content.json";
const DOCS = "zielarka/docs/";

function empty(): SiteEdits {
  return { copy: {}, images: {}, herbs: {}, entries: [] };
}

function published(doc: SiteEdits): SiteEdits {
  const entries = doc.entries.filter((entry) => entry.status === "published")
    .map((entry) => ({ ...entry, history: entry.history.filter((item) => item.status === "published") }));
  const drafts = doc.entries.filter((entry) => entry.status !== "published");
  const draftKeys = new Set(drafts.map((entry) => "img.herb." + entry.slug));
  const privateImages = new Set(drafts.map((entry) => entry.image).filter(Boolean));
  for (const entry of entries) privateImages.delete(entry.image);
  const images = Object.fromEntries(Object.entries(doc.images).filter(
    ([id, url]) => !draftKeys.has(id) && !privateImages.has(url),
  ));
  return { copy: doc.copy, images, herbs: doc.herbs, entries };
}

const publicReader = createPublicReader<SiteEdits>(5000, () => publicScope("live-v1", token()), published);

function token() {
  return process.env.BLOB_READ_WRITE_TOKEN?.trim() || "";
}

export function passwordOk(given: string) {
  const expected = process.env.EDITOR_PASSWORD?.trim() || "";
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const BLOB_API = "11";

async function blobPut(pathname: string, body: BodyInit, contentType: string) {
  const key = token();
  if (!key) throw new Error("Brak magazynu zdjęć.");
  const url = `https://vercel.com/api/blob/?${new URLSearchParams({ pathname })}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${key}`,
      "x-api-version": BLOB_API,
      "x-content-type": contentType,
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-cache-control-max-age": "86400",
    },
    body,
  });
  if (!res.ok) {
    throw new Error(`Zapis nie powiódł się (${res.status}).`);
  }
  return (await res.json()) as { url: string };
}

async function blobHead(pathname: string) {
  const key = token();
  if (!key) throw new Error("Brak magazynu treści.");
  const url = `https://vercel.com/api/blob/?${new URLSearchParams({ url: pathname })}`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${key}`, "x-api-version": BLOB_API },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new BlobReadError(res.status);
  return (await res.json()) as { url?: string };
}

type BlobMeta = { url?: string; pathname?: string; uploadedAt?: string | number };

async function blobList(prefix: string) {
  const key = token();
  if (!key) throw new Error("Brak magazynu treści.");
  const url = `https://vercel.com/api/blob/?${new URLSearchParams({ prefix, limit: "100" })}`;
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${key}`, "x-api-version": BLOB_API },
  });
  if (!res.ok) throw new BlobReadError(res.status);
  const data = (await res.json()) as { blobs?: BlobMeta[] };
  return data.blobs ?? [];
}

async function blobDelete(urls: string[]) {
  const key = token();
  const clean = urls.filter((url) => url.includes("vercel-storage.com"));
  if (!key || clean.length === 0) return;
  await fetch("https://vercel.com/api/blob/delete", {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "x-api-version": BLOB_API,
      "content-type": "application/json",
    },
    body: JSON.stringify({ urls: clean }),
  });
}

function blobStamp(blob: BlobMeta) {
  const value = typeof blob.uploadedAt === "number" ? blob.uploadedAt : Date.parse(String(blob.uploadedAt ?? ""));
  return Number.isFinite(value) ? value : 0;
}

function parseDoc(data: Partial<SiteEdits>): SiteEdits {
  return {
    copy: data.copy && typeof data.copy === "object" ? data.copy : {},
    images: data.images && typeof data.images === "object" ? data.images : {},
    herbs: data.herbs && typeof data.herbs === "object" ? data.herbs : {},
    entries: Array.isArray(data.entries)
      ? data.entries.flatMap((item) => {
          const entry = parseStoredEntry(item);
          return entry ? [entry] : [];
        })
      : [],
  };
}

async function fetchDoc(url: string) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new BlobReadError(res.status);
  return parseDoc((await res.json()) as Partial<SiteEdits>);
}

async function loadDoc(): Promise<SiteEdits> {
  const docs = await blobList(DOCS);
  const latest = docs
    .filter((blob) => blob.url)
    .sort((a, b) => blobStamp(b) - blobStamp(a) || String(b.pathname).localeCompare(String(a.pathname)))[0];
  const legacy = latest ? null : await blobHead(DOC);
  const url = latest?.url || legacy?.url;
  return url ? fetchDoc(url) : empty();
}

export async function readEdits(): Promise<SiteEdits> {
  if (!token()) return empty();
  try {
    return await loadDoc();
  } catch {
    console.error("Nie udało się odczytać treści strony.");
    return empty();
  }
}

async function readForWrite(): Promise<SiteEdits> {
  const doc = await loadDoc();
  return {
    copy: { ...doc.copy },
    images: { ...doc.images },
    herbs: { ...doc.herbs },
    entries: doc.entries.map((entry) => ({ ...entry })),
  };
}

export async function readPublicEdits(): Promise<SiteEdits> {
  if (!token()) return empty();
  try {
    return await publicReader.read(() => publicReader.legacy(loadDoc));
  } catch {
    // Keep serving the same built-in pages during an outage, without caching an empty CMS.
    return empty();
  }
}

async function writeEdits(doc: SiteEdits) {
  const pathname = `${DOCS}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  await blobPut(pathname, JSON.stringify(doc), "application/json");
  await publicReader.invalidate(published(doc));
  try {
    const docs = await blobList(DOCS);
    if (!docs.some((blob) => blob.pathname === pathname)) return;
    const stale = docs.filter((blob) => blob.pathname !== pathname).map((blob) => blob.url || "");
    const legacy = await blobHead(DOC);
    if (legacy?.url) stale.push(legacy.url);
    await blobDelete(stale);
  } catch {
    // Następny zapis sprzątnie starsze kopie. Bieżąca jest już zapisana.
  }
}

export async function saveCopy(id: string, value: string) {
  const doc = await readForWrite();
  doc.copy[id] = value;
  await writeEdits(doc);
}

export async function saveHerb(slug: string, copy: unknown) {
  const doc = await readForWrite();
  if (copy == null) delete doc.herbs[slug];
  else doc.herbs[slug] = copy;
  await writeEdits(doc);
}

export async function saveImage(id: string, dataUrl: string) {
  const match = /^data:image\/(?:jpeg|png|webp);base64,([a-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) throw new Error("To nie jest zdjęcie.");
  const bytes = Buffer.from(match[1].replace(/\s/g, ""), "base64");
  if (bytes.length < 32 || bytes.length > 2_500_000) throw new Error("Zdjęcie jest za duże.");
  const kind = imageKind(bytes);
  if (!kind) throw new Error("To nie jest zdjęcie.");
  const safe = id.replace(/[^a-z0-9_-]/gi, "").slice(0, 80) || "obraz";
  const ext = kind === "image/png" ? "png" : kind === "image/webp" ? "webp" : "jpg";
  const blob = await blobPut(`zielarka/images/${safe}-${Date.now()}.${ext}`, bytes, kind);
  const doc = await readForWrite();
  const previous = doc.images[id];
  doc.images[id] = blob.url;
  await writeEdits(doc);
  if (previous && previous !== blob.url) await blobDelete([previous]);
  return blob.url;
}

function imageKind(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return "";
}

function takenSlugs(doc: SiteEdits, except?: string) {
  const taken = builtinSlugs();
  for (const entry of doc.entries) {
    if (entry.slug !== except) taken.add(entry.slug);
  }
  return taken;
}

export async function saveEntry(input: unknown, previousSlug?: string) {
  if (previousSlug && builtinSlugs().has(previousSlug)) {
    throw new Error("Tej rośliny nie da się podmienić. Jest częścią zielnika.");
  }
  const preview = await readForWrite();
  const current = previousSlug ? preview.entries.find((entry) => entry.slug === previousSlug) : undefined;
  const raw = input && typeof input === "object" ? (input as { slug?: unknown }) : {};
  const wanted = slugify(String(raw.slug ?? ""));
  if (wanted && takenSlugs(preview, previousSlug).has(wanted) && wanted !== previousSlug) {
    throw new Error("Ten adres jest już zajęty. Wybierz inny.");
  }
  const next = normalizeEntry(input, takenSlugs(preview, previousSlug), previousSlug);
  if (!next) throw new Error("Podaj nazwę rośliny — co najmniej dwie litery.");
  const publishedBefore =
    current?.status === "published" || current?.history.some((item) => item.status === "published");
  if (publishedBefore && current) next.slug = current.slug;
  if (next.image.startsWith("data:")) {
    next.image = await saveImage(`img.herb.${next.slug}`, next.image);
  } else if (!next.image && current) {
    next.image = current.image;
  }
  const doc = await readForWrite();
  next.history = current
    ? [
        ...current.history,
        {
          at: current.updatedAt,
          name: current.name,
          lead: current.lead.slice(0, 200),
          status: current.status,
        },
      ].slice(-8)
    : [];
  doc.entries = [
    ...doc.entries.filter((entry) => entry.slug !== previousSlug && entry.slug !== next.slug),
    next,
  ];
  await writeEdits(doc);
  return next;
}

export async function deleteEntry(slug: string) {
  if (builtinSlugs().has(slug)) throw new Error("Tej rośliny nie da się usunąć.");
  const doc = await readForWrite();
  const found = doc.entries.some((entry) => entry.slug === slug);
  if (!found) throw new Error("Nie ma takiej karty.");
  doc.entries = doc.entries.filter((entry) => entry.slug !== slug);
  await writeEdits(doc);
}

export function publishedHerbs(doc: SiteEdits) {
  return doc.entries.filter((entry) => entry.status === "published");
}

export { herbs };
