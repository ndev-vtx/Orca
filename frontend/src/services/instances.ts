/*
 * instances.ts
 * Client-side extraction fallback: when the Orca backend cannot resolve a
 * stream (datacenter IP refused by YouTube), the browser asks the same
 * public Piped / Invidious instances directly. The request comes from the
 * listener's own connection, which YouTube never bot-checks, and the
 * instances hand out playback URLs through their own proxies so any client
 * can play them.
 */

export interface RemoteStream {
  url: string;
  via: string;
}

const PIPED_APIS = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
  "https://pipedapi.ducks.party",
  "https://pipedapi.reallyaweso.me",
  "https://pipedapi.nosebs.ru",
  "https://pipedapi.phoenixthrush.com",
];

const INVIDIOUS = [
  "https://inv.nadeko.net",
  "https://invidious.nerdvpn.de",
  "https://yt.chocolatemoo53.com",
  "https://invidious.tiekoetter.com",
  "https://yewtu.be",
];

function host(base: string): string {
  try {
    return new URL(base).hostname;
  } catch {
    return base;
  }
}

async function withTimeout(ms: number): Promise<AbortSignal> {
  return AbortSignal.timeout(ms);
}

/*
 * Audio elements are not bound by CORS, but our validation fetch is. A
 * failed validation fetch from a live instance is therefore inconclusive
 * (usually CORS, sometimes a dead proxy), so a healthy API response makes
 * the URL worth trying — the player's error path stays as the last judge.
 */
async function streamFetchable(url: string, instanceAlive: boolean): Promise<boolean> {
  try {
    const res = await fetch(url, {
      headers: { Range: "bytes=0-1023" },
      signal: await withTimeout(3000),
    });
    return res.ok || res.status === 206;
  } catch {
    return instanceAlive;
  }
}

function pickPipedAudio(streams: unknown[]): { url: string; mime: string } | null {
  const valid = streams.filter(
    (s): s is { url: string; mimeType?: string; bitrate?: number } =>
      typeof s === "object" && s !== null && typeof (s as { url?: unknown }).url === "string" &&
      (s as { url: string }).url !== "",
  );
  if (!valid.length) return null;
  const q = getStreamQuality();
  const rank = (s: { mimeType?: string; bitrate?: number }): { quality: number; bitrate: number } => {
    const mime = (s.mimeType ?? "").split(";")[0].trim().toLowerCase();
    const bitrate = s.bitrate ?? 0;
    /* low: smallest usable stream first (Data Saver); high: fatten the pipe;
       normal: best mp4 as before. */
    if (q === "low") {
      const usable = bitrate >= 48000 ? 0 : 1;
      return { quality: usable, bitrate: bitrate };
    }
    if (q === "high") {
      const quality = mime === "audio/mp4" ? 0 : mime === "audio/webm" ? 2 : 1;
      return { quality, bitrate: bitrate };
    }
    const quality = mime === "audio/mp4" ? 0 : mime === "audio/webm" ? 2 : 1;
    return { quality, bitrate: -bitrate };
  };
  valid.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra.quality - rb.quality || ra.bitrate - rb.bitrate;
  });
  const best = valid[0];
  return { url: best.url, mime: (best.mimeType ?? "").split(";")[0].trim().toLowerCase() };
}

/*
 * Stream-URL memory cache: mirror proxy URLs are reusable for a long while
 * (they are instance-proxy links, not IP-locked googlevideo signatures), so
 * a resolved videoId can be replayed instantly on retry, back-navigation and
 * next-track prefetch. TTL 30 min, cleared on failure by the caller.
 */
const STREAM_CACHE_TTL_MS = 30 * 60 * 1000;
const streamCache = new Map<string, { url: string; via: string; at: number }>();

export function peekCachedStream(videoId: string): RemoteStream | null {
  const hit = streamCache.get(videoId);
  if (!hit) return null;
  if (Date.now() - hit.at > STREAM_CACHE_TTL_MS) {
    streamCache.delete(videoId);
    return null;
  }
  return { url: hit.url, via: hit.via };
}

export function dropCachedStream(videoId: string): void {
  streamCache.delete(videoId);
}

/*
 * Stream quality preference (Settings): low / normal / high, plus an
 * automatic Data Saver on metered/mobile networks. Low ranks the SMALLEST
 * usable audio stream first; high prefers the largest bitrate mp4.
 */
export type StreamQuality = "low" | "normal" | "high";
const QUALITY_KEY = "orca.streamQuality";

export function getStreamQuality(): StreamQuality {
  try {
    const saved = localStorage.getItem(QUALITY_KEY) as StreamQuality | null;
    if (saved === "low" || saved === "high") return saved;
  } catch {
    /* storage unavailable */
  }
  /* Automatic Data Saver: respect the OS-level save-data hint and slow
     connections so users on mobile networks are not asked to dig in Settings. */
  try {
    const conn = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (conn?.saveData) return "low";
    const et = conn?.effectiveType ?? "";
    if (et === "slow-2g" || et === "2g" || et === "3g") return "low";
  } catch {
    /* connection info unavailable */
  }
  return "normal";
}

export function setStreamQuality(q: StreamQuality): void {
  try {
    if (q === "normal") localStorage.removeItem(QUALITY_KEY);
    else localStorage.setItem(QUALITY_KEY, q);
  } catch {
    /* storage unavailable */
  }
}

/*
 * In-flight dedupe: hover-warm, next-track prefetch and the real click-load
 * all call resolveFromBrowser. Without sharing, the same videoId could run
 * several mirror races in parallel — each opening ~10 fetches, starving the
 * browser's 6-connections-per-host pool and slowing the REAL load down.
 * One shared promise per videoId: everyone awaits the same race.
 */
const inFlight = new Map<string, Promise<RemoteStream | null>>();

export function resolveFromBrowser(videoId: string): Promise<RemoteStream | null> {
  const cached = peekCachedStream(videoId);
  if (cached) return Promise.resolve(cached);
  const running = inFlight.get(videoId);
  if (running) return running;
  const p = doResolveFromBrowser(videoId).finally(() => inFlight.delete(videoId));
  inFlight.set(videoId, p);
  return p;
}

async function doResolveFromBrowser(videoId: string): Promise<RemoteStream | null> {

  /* ONE combined race: every Piped AND Invidious instance is asked at the
     same time (100ms stagger to avoid a burst), each with a short per-request
     timeout — the first healthy answer wins outright. The previous two-wave
     design waited for ALL Piped instances to fail (up to 4.5s) before even
     starting Invidious, which is exactly the "track takes forever to start"
     testers kept hitting. */
  const raced = await Promise.any([
    ...PIPED_APIS.map(async (base, i) => {
      await new Promise((r) => setTimeout(r, i * 60));
      const res = await fetch(`${base}/streams/${videoId}`, { signal: await withTimeout(3000) });
      if (!res.ok) throw new Error("bad status");
      const data = (await res.json()) as { audioStreams?: unknown[] };
      const best = pickPipedAudio(data.audioStreams ?? []);
      if (!best) throw new Error("no audio");
      return { url: best.url, via: `piped (${host(base)})` };
    }),
    ...INVIDIOUS.map(async (base, i) => {
      await new Promise((r) => setTimeout(r, 60 + i * 60));
      const url = `${base}/latest_version?id=${videoId}&itag=140&local=true`;
      if (!(await streamFetchable(url, true))) throw new Error("unfetchable");
      return { url, via: `invidious (${host(base)})` };
    }),
  ]).catch(() => null);

  if (raced) {
    /* Prune: the cache is only consulted on access otherwise, so a long
       session would grow it (and stale proxy URLs cause retry churn). */
    if (streamCache.size > 200) {
      const oldest = [...streamCache.entries()].sort((a, b) => a[1].at - b[1].at);
      for (const [k] of oldest.slice(0, 50)) streamCache.delete(k);
    }
    streamCache.set(videoId, { ...raced, at: Date.now() });
  }
  return raced;
}

/*
 * Fire-and-forget stream warm-up for a videoId the user is ABOUT to play
 * (row hover / pre-pick). Cache-checked, never throws, never races with an
 * in-flight resolve for the same id. "Latest wins" debounce: sweeping the
 * mouse across a 30-row list fires ONE warm (the last hovered row), not 30
 * mirror races that would starve the real click-load. Turns
 * "click → resolve → buffer" into "click → buffer" on desktop.
 */
let warmTimer: number | null = null;
let warmTarget = "";
export function warmStream(videoId: string): void {
  if (!videoId || peekCachedStream(videoId)) return;
  warmTarget = videoId;
  if (warmTimer !== null) return;
  warmTimer = window.setTimeout(() => {
    warmTimer = null;
    const id = warmTarget;
    if (!id || peekCachedStream(id)) return;
    void resolveFromBrowser(id).catch(() => undefined);
  }, 200);
}
