/*
 * offlineStore.ts — zustand state over the IndexedDB offline cache.
 *
 * Exposes the downloaded set for UI indicators, the download/remove actions
 * (with per-track busy + progress state), and cache usage for Settings.
 */
import { create } from "zustand";
import { Capacitor } from "@capacitor/core";
import { api } from "../services/api";
import { resolveFromBrowser } from "../services/instances";
import { getLyrics, putLyrics } from "./lyricsCache";
import {
  cachedTotalBytes,
  clearOfflineCache,
  hasAudio,
  indexOfflineCache,
  materializeArtwork,
  removeCachedAudio,
  saveCachedTrack,
} from "../services/offlineCache";
import type { SongDto } from "../types";

const MAX_CONCURRENT_FETCH_MS = 45_000;

interface OfflineState {
  downloaded: Set<string>;
  busy: Set<string>;
  progress: { videoId: string; pct: number } | null;
  bytes: number;
  init: () => Promise<void>;
  isDownloaded: (videoId: string) => boolean;
  download: (song: SongDto) => Promise<void>;
  remove: (videoId: string) => Promise<void>;
  clear: () => Promise<void>;
}

async function resolveDownloadUrl(videoId: string): Promise<string | null> {
  try {
    const res = await api.resolveStream(videoId);
    if (res.url && !res.error) return res.url;
  } catch {
    /* fall through to browser mirrors */
  }
  const remote = await resolveFromBrowser(videoId);
  return remote?.url ?? null;
}

export const useOfflineStore = create<OfflineState>((set, get) => ({
  downloaded: new Set(),
  busy: new Set(),
  progress: null,
  bytes: 0,

  init: async () => {
    const ids = await indexOfflineCache();
    set({ downloaded: ids, bytes: await cachedTotalBytes() });
  },

  isDownloaded: (videoId) => hasAudio(videoId),

  download: async (song) => {
    const { busy, downloaded } = get();
    if (busy.has(song.videoId) || downloaded.has(song.videoId)) return;
    if (Capacitor.isNativePlatform()) {
      throw new Error(
        "Downloads play in the Orca browser app \u2014 the Android app streams directly with its native player",
      );
    }
    set({ busy: new Set(busy).add(song.videoId), progress: { videoId: song.videoId, pct: 5 } });
    try {
      const url = await resolveDownloadUrl(song.videoId);
      if (!url) throw new Error("could not resolve a stream to download");
      set({ progress: { videoId: song.videoId, pct: 20 } });
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), MAX_CONCURRENT_FETCH_MS);
      let blob: Blob;
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) throw new Error(`stream fetch failed (${res.status})`);
        blob = await res.blob();
      } finally {
        window.clearTimeout(timer);
      }
      set({ progress: { videoId: song.videoId, pct: 70 } });
      const artwork = await materializeArtwork(song.artworkUrl);
      const mime =
        blob.type && /audio|video|octet/.test(blob.type) ? blob.type : "audio/mpeg";
      await saveCachedTrack(
        song.videoId,
        {
          title: song.title,
          artist: song.artist,
          duration: song.duration,
          artworkUrl: artwork,
        },
        blob,
        mime,
      );
      /* Warm the lyrics so offline playback still has its words. */
      try {
        if (!getLyrics(song.videoId)) {
          const res = await api.lyrics(song);
          if (res.parsed.length > 0 || res.plain) {
            putLyrics(song.videoId, {
              parsed: res.parsed,
              plain: res.plain,
              synced: res.synced,
              status: res.parsed.length > 0 ? "ready" : "empty",
            });
          }
        }
      } catch {
        /* lyrics are optional for offline playback */
      }
      const next = new Set(get().downloaded);
      next.add(song.videoId);
      set({
        downloaded: next,
        bytes: await cachedTotalBytes(),
        progress: null,
      });
    } finally {
      const nextBusy = new Set(get().busy);
      nextBusy.delete(song.videoId);
      set({ busy: nextBusy });
    }
  },

  remove: async (videoId) => {
    await removeCachedAudio(videoId);
    const next = new Set(get().downloaded);
    next.delete(videoId);
    set({ downloaded: next, bytes: await cachedTotalBytes() });
  },

  clear: async () => {
    await clearOfflineCache();
    set({ downloaded: new Set(), bytes: 0, progress: null });
  },
}));
