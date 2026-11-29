/*
 * offlineCache.ts — Orca's download-for-offline layer (v1.6.0).
 *
 * Audio streams are stored as Blobs in IndexedDB so a downloaded track can
 * play with zero network. Artwork is materialized to a data URL on the same
 * record; lyrics ride the existing lyricsCache (localStorage) and the
 * service worker already caches cover thumbnails + lyrics responses.
 *
 * Platform note (honest limitation): object/blob URLs only feed the
 * browser <audio> sink. Inside the Android APK the native ExoPlayer sink
 * streams directly from the network and cannot read blob: URLs, so
 * downloads are a web/browser feature — the store refuses them on native
 * instead of pretending they work.
 */

export interface CachedTrack {
  videoId: string;
  title: string;
  artist: string;
  duration: string;
  artworkUrl: string; // data URL (offline-proof) or original http(s) URL
  mime: string;
  blob: Blob;
  size: number;
  cachedAt: number;
}

const DB_NAME = "orca-offline";
const DB_VERSION = 1;
const STORE = "audio";

/** ~500 MB total budget for downloaded tracks. */
export const OFFLINE_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
/** Refuse absurd single-track fetches (an hour+ flac). */
export const OFFLINE_MAX_TRACK_BYTES = 80 * 1024 * 1024;
const MIN_VALID_BYTES = 64 * 1024; // shorter than this is a bot page, not audio

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    try {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "videoId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    } catch (err) {
      reject(err instanceof Error ? err : new Error("IndexedDB unavailable"));
    }
  });
  return dbPromise;
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T | null> {
  try {
    const db = await openDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      let result: T | null = null;
      const req = fn(store);
      if (req) {
        req.onsuccess = () => {
          result = req.result;
        };
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ index */

/** Module-level index so `hasAudio()` can be answered synchronously. */
const knownIds = new Set<string>();
let indexed = false;

/** Populate the sync index; called at app boot from the offline store. */
export async function indexOfflineCache(): Promise<Set<string>> {
  if (indexed) return new Set(knownIds);
  const rows = await withStore<IDBValidKey[]>("readonly", (store) => store.getAllKeys());
  if (rows) {
    knownIds.clear();
    for (const key of rows) knownIds.add(String(key));
    indexed = true;
  }
  return new Set(knownIds);
}

export function hasAudio(videoId: string): boolean {
  return knownIds.has(videoId);
}

/* -------------------------------------------------------------- record io */

export async function getCachedTrack(videoId: string): Promise<CachedTrack | null> {
  const row = await withStore<CachedTrack>("readonly", (store) =>
    store.get(videoId) as IDBRequest<CachedTrack>,
  );
  return row ?? null;
}

async function totalBytes(): Promise<number> {
  const rows = await withStore<CachedTrack[]>("readonly", (store) =>
    store.getAll() as IDBRequest<CachedTrack[]>,
  );
  if (!rows) return 0;
  return rows.reduce((sum, r) => sum + (r.size || 0), 0);
}

async function evictOldest(needBytes: number): Promise<void> {
  const rows = await withStore<CachedTrack[]>("readonly", (store) =>
    store.getAll() as IDBRequest<CachedTrack[]>,
  );
  if (!rows) return;
  const oldest = rows.sort((a, b) => a.cachedAt - b.cachedAt);
  let freed = 0;
  for (const row of oldest) {
    if (freed >= needBytes) break;
    await removeCachedAudio(row.videoId);
    freed += row.size || 0;
  }
}

export async function saveCachedTrack(
  videoId: string,
  meta: { title: string; artist: string; duration: string; artworkUrl: string },
  blob: Blob,
  mime: string,
): Promise<void> {
  if (blob.size < MIN_VALID_BYTES) throw new Error("downloaded stream looks empty");
  if (blob.size > OFFLINE_MAX_TRACK_BYTES) throw new Error("track is too large to download");
  const used = await totalBytes();
  if (used + blob.size > OFFLINE_MAX_TOTAL_BYTES) {
    await evictOldest(blob.size);
  }
  const record: CachedTrack = {
    videoId,
    title: meta.title,
    artist: meta.artist,
    duration: meta.duration,
    artworkUrl: meta.artworkUrl,
    mime,
    blob,
    size: blob.size,
    cachedAt: Date.now(),
  };
  const ok = await withStore("readwrite", (store) => {
    store.put(record);
  });
  if (ok === null) throw new Error("could not write the offline cache");
  knownIds.add(videoId);
}

export async function removeCachedAudio(videoId: string): Promise<void> {
  await withStore("readwrite", (store) => {
    store.delete(videoId);
  });
  knownIds.delete(videoId);
  releaseOfflineObjectUrl(videoId);
}

export async function cachedTrackCount(): Promise<number> {
  const count = await withStore<number>("readonly", (store) => store.count());
  return count ?? 0;
}

export async function cachedTotalBytes(): Promise<number> {
  return totalBytes();
}

export async function clearOfflineCache(): Promise<void> {
  await withStore("readwrite", (store) => {
    store.clear();
  });
  knownIds.clear();
  for (const id of [...activeUrls.keys()]) releaseOfflineObjectUrl(id);
}

/* ------------------------------------------------------------- object urls */

/**
 * Blob URLs handed to the <audio> element must stay alive for as long as
 * the track plays; the engine swaps sources internally, so revoking on a
 * timer would cut playback. We keep one URL per cached track for the
 * session (a few MB of string overhead at most) and revoke on removal.
 */
const activeUrls = new Map<string, string>();

export async function acquireOfflineObjectUrl(videoId: string): Promise<string | null> {
  const existing = activeUrls.get(videoId);
  if (existing) return existing;
  const record = await getCachedTrack(videoId);
  if (!record) return null;
  try {
    const url = URL.createObjectURL(record.blob);
    activeUrls.set(videoId, url);
    return url;
  } catch {
    return null;
  }
}

export function releaseOfflineObjectUrl(videoId: string): void {
  const url = activeUrls.get(videoId);
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* already revoked */
    }
    activeUrls.delete(videoId);
  }
}

/* ---------------------------------------------------------------- artwork */

/** Best-effort artwork materialization — falls back to the original URL. */
export async function materializeArtwork(artworkUrl: string): Promise<string> {
  if (!artworkUrl || artworkUrl.startsWith("data:")) return artworkUrl;
  try {
    const res = await fetch(artworkUrl, { mode: "cors" });
    if (!res.ok) return artworkUrl;
    const blob = await res.blob();
    if (blob.size > 2 * 1024 * 1024) return artworkUrl;
    return await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : artworkUrl);
      reader.onerror = () => resolve(artworkUrl);
      reader.readAsDataURL(blob);
    });
  } catch {
    return artworkUrl;
  }
}
