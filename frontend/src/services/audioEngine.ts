/*
 * audioEngine.ts
 * Playback sinks for the web client. Primary sink is the official
 * YouTube IFrame Player: it runs YouTube's own player inside the listener's
 * browser, so streaming happens from a residential IP and datacenter-host
 * bot checks, PO-token gates and IP-locked signed URLs are all bypassed —
 * no cookies, no token server, no public mirrors.
 *
 * The original <audio> sink is kept as the fallback for URLs resolved
 * elsewhere (the Orca backend in local setups, the proxy relay, browser-side
 * public mirrors). On Android (Capacitor APK) a third sink — NATIVE — hands
 * the resolved direct stream URL to the Media3/ExoPlayer inside the
 * foreground MediaPlaybackService: WebView/iframe audio gets suspended by
 * Android when the screen locks, the native player does not. Native-first
 * with a short fuse: if a direct stream cannot start quickly, the IFrame
 * sink takes over instantly. This is the web translation of the Orca desktop player
 * plumbing:
 *
 *   - a switch watchdog so a source that never opens fails after
 *     SWITCH_TIMEOUT_MS instead of spinning forever,
 *   - stall recovery on the <audio> sink: a "waiting" stream that does not
 *     recover reloads the source at the preserved position,
 *   - volume applied through the normalize factor, mirroring PlaybackCore.
 *
 * Both sinks emit the same typed events and share one control surface; the
 * engine knows nothing about queues or stores, the player store decides.
 */
import {
  SEEK_MS_BACKSTEP,
  SWITCH_TIMEOUT_MS,
} from "../state/players";
import { api, isProductionBackend } from "./api";
import { resolveFromBrowser } from "./instances";
import {
  isNativeAudioAvailable,
  nativeAudioLoad,
  nativeAudioPause,
  nativeAudioPlay,
  nativeAudioSeek,
  nativeAudioRate,
  nativeAudioStop,
  nativeAudioVolume,
  onNativeAudioEvent,
  type NativeAudioEvent,
} from "./nativeAudio";

export const STALL_RECOVER_MS = 9000;
export const RESUME_POSITION_MS = 3000;
/* Seek-confirmation window: players apply seeks asynchronously, so progress
 * ticks emitted within this window that still report the pre-seek position
 * are suppressed instead of snapping the seek bar back. */
const SEEK_CONFIRM_MS = 1500;
const SEEK_TOLERANCE_MS = 600;
/* How long the native (ExoPlayer) sink may take to actually start sounding
 * before the IFrame sink takes over for the current track. A native stream
 * is the ONLY one that survives screen lock, but waiting too long is its own
 * failure: mirrors that answer inside the fuse keep playback native, dead
 * mirrors fall through fast. 7s bounds the whole resolve race. */
const NATIVE_FUSE_MS = 6000;

/*
 * iOS Safari frequently refuses to start (and to seek inside) media that
 * lives in an invisible / fully offscreen iframe. On iOS the YouTube player
 * is therefore parked as a 1px, near-transparent element that stays inside
 * the viewport; every other platform keeps the original offscreen park.
 */
const IS_IOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export type EngineEvent =
  | { type: "progress"; positionMs: number; durationMs: number }
  | { type: "playing" }
  | { type: "paused" }
  | { type: "opened" }
  | { type: "ended"; sourceId: string | null }
  | { type: "error"; sourceId: string | null; message: string; signedUrlDead: boolean; atMs: number }
  /* Native auto-advance / wake-up resync: ExoPlayer moved to another track
     of its preloaded queue (or kept playing while the WebView was frozen).
     The store adopts the videoId as the current track without re-loading. */
  | { type: "adopt"; videoId: string; title?: string; artist?: string };

const SIGNED_URL_403 = /403|forbidden|denied/i;
const SIGNED_URL_410 = /410|gone|expired/i;

function isSignedUrlDeath(message: string): boolean {
  return SIGNED_URL_403.test(message) || SIGNED_URL_410.test(message);
}

/* ---- minimal typings for the YouTube IFrame Player API (no npm dep) ---- */

interface YtPlayer {
  loadVideoById(videoId: string): void;
  playVideo(): void;
  pauseVideo(): void;
  stopVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  setVolume(volume: number): void;
  mute(): void;
  unMute(): void;
  setPlaybackRate(rate: number): void;
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  destroy(): void;
}

interface YtPlayerEvent {
  target: YtPlayer;
  data: number;
}

interface YtPlayerConfig {
  videoId?: string;
  playerVars?: Record<string, string | number>;
  events?: {
    onReady?: (event: YtPlayerEvent) => void;
    onStateChange?: (event: YtPlayerEvent) => void;
    onError?: (event: YtPlayerEvent) => void;
  };
}

interface YtNamespace {
  Player: new (element: HTMLElement | string, config: YtPlayerConfig) => YtPlayer;
  PlayerState: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

declare global {
  interface Window {
    YT?: YtNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_STATE_PLAYING = 1;
const YT_STATE_PAUSED = 2;
const YT_STATE_BUFFERING = 3;
const YT_STATE_ENDED = 0;

function ytErrorMessage(code: number): string {
  switch (code) {
    case 2:
      return "the track id was rejected by YouTube's player";
    case 5:
      return "YouTube's player could not play this track";
    case 100:
      return "YouTube reports this track as removed or private";
    case 101:
    case 150:
      return "the uploader disabled embedded playback for this track";
    default:
      return `YouTube's player failed (code ${code})`;
  }
}

let ytApiPromise: Promise<YtNamespace> | null = null;

function loadYouTubeIframeApi(): Promise<YtNamespace> {
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((resolve, reject) => {
    if (window.YT?.Player) {
      resolve(window.YT);
      return;
    }
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (previous) previous();
      if (window.YT?.Player) resolve(window.YT);
      else reject(new Error("YouTube player API loaded without Player"));
    };
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => reject(new Error("could not load the YouTube player API"));
    document.head.appendChild(script);
  });
  return ytApiPromise;
}

export class AudioEngine {
  private el: HTMLAudioElement;
  private listeners: ((event: EngineEvent) => void)[] = [];
  private watchdog: number | null = null;
  private stallTimer: number | null = null;
  private progressTimer: number | null = null;

  private sourceId: string | null = null;
  private sourceUrl: string | null = null;
  private savedPositionMs = 0;
  private generation = 0;
  private playingReported = false;

  private sink: "yt" | "audio" | "native" = "yt";
  /* Native sink state, mirrored from "orcaaudio" service events. */
  private nativePosMs = 0;
  private nativeDurMs = 0;
  private nativePlaying = false;
  /* Fuse for the native-first attempt: if no direct stream starts playing
     within NATIVE_FUSE_MS, the IFrame sink takes over for this track. */
  private nativeFuse: number | null = null;
  /* Delayed backend resolver timer for the native race (see loadTrack). */
  private nativeBackendTimer: number | null = null;
  /*
   * Stop/pause-during-load handling: a resolver that answers AFTER the user
   * paused or stopped must never start sound. A load issued while the user
   * has explicitly paused is parked here and only handed to ExoPlayer when
   * the user presses play again (playCurrent). Cleared by stop().
   */
  private pausedDuringLoad = false;
  private pendingNativeUrl: { url: string; resumeAtMs: number } | null = null;

  private yt: YtPlayer | null = null;
  private ytReady = false;
  private ytVolume = 100;
  private ytMuted = false;
  private ytRate = 1.0;
  private pitchShifted = false;
  private reverbOn = false;
  private audioCtx: AudioContext | null = null;
  private srcNode: MediaElementAudioSourceNode | null = null;
  private wetGain: GainNode | null = null;
  private ytOpened = false;
  private ytHost: HTMLElement | null = null;
  private ytPark: HTMLElement | null = null;
  private ytSurfaceMoved = false;
  private wantPlay = false;
  /* True while the user asked for playback — lets seek() nudge iOS back to
   * playing after a seek on a paused player instead of staying silent. */
  private userWantsPlayback = false;
  /* Resume position waiting to be re-issued on the first PLAYING tick (iOS
   * can silently drop a seekTo fired while the player is paused or still
   * loading). Null (not 0) means "nothing pending" so a seek to the very
   * start is re-issued too. */
  private pendingResumeMs: number | null = null;
  /* A seek issued moments ago (see SEEK_CONFIRM_MS): while it is being
   * applied, progress ticks reporting the old position are swallowed and the
   * UI keeps showing the seeked target. */
  private pendingSeekMs: number | null = null;
  private pendingSeekAt = 0;
  private primed = false;
  /* Last progress values emitted — lets the poll timer skip redundant
   * emissions (identical position/duration would only burn store writes,
   * session-save scheduling and MediaSession position updates). */
  private lastPosMs = -1;
  private lastDurMs = -1;
  /* Increments per loadTrack; async callbacks compare against the token they
   * captured so a slow player bootstrap for an abandoned load can never
   * clobber a newer one (rapid A→B→A switching). */
  private loadToken = 0;

  constructor() {
    this.el = new Audio();
    this.el.preload = "auto";
    this.wireAudio();
    this.wireNativeAudio();
  }

  /*
   * Map "orcaaudio" service events onto the shared EngineEvent surface.
   * Gated on sink === "native" (echo guard) so state from a stale native
   * stream can never leak while the IFrame or <audio> sink is live.
   */
  private wireNativeAudio(): void {
    onNativeAudioEvent((event: NativeAudioEvent) => {
      /* Service-survival adoption: a "sync" arriving while NO web-side load
         is active (sourceId === null) means the app was (re)started while
         the foreground service kept playing. Accept it even though the JS
         sink still holds its "yt" default — otherwise the echo guard drops
         EVERY native event and the UI freezes at 0:00 with a desynced
         play/pause icon while ExoPlayer sounds on in the background. */
      if (this.sink !== "native" && !(event.state === "sync" && this.sourceId === null)) return;
      this.nativePosMs = event.positionMs;
      this.nativeDurMs = event.durationMs;
      /* Native auto-advance (preloaded queue) or wake-up resync: ExoPlayer
         is on a different track than the web layer believes. Adopt it —
         reset per-track state and let the store move its cursor — instead
         of letting stale progress corrupt the UI. */
      const eventVideoId = event.videoId;
      if (
        (event.state === "track" || event.state === "sync") &&
        eventVideoId &&
        eventVideoId !== this.sourceId &&
        /* A sync arriving before any web-side load means the service survived
           an app restart still playing — adopt it too (it carries the real
           position/metadata). Plain "track" events require an active sink. */
        (event.state === "sync" || this.sourceId !== null)
      ) {
        if (this.sink !== "native") {
          /* Route all future native events through the normal echo guard and
             silence every web sink so nothing can double-play. */
          this.sink = "native";
          if (this.yt && this.ytReady) {
            try { this.yt.stopVideo(); } catch { /* stale iframe */ }
          }
          this.el.pause();
        }
        this.sourceId = eventVideoId;
        this.nativePlaying = event.playing ?? false;
        this.nativePosMs = event.positionMs;
        this.nativeDurMs = event.durationMs;
        this.lastPosMs = -1;
        this.lastDurMs = -1;
        this.pendingSeekMs = null;
        this.pendingResumeMs = null;
        this.emit({ type: "adopt", videoId: eventVideoId, title: event.title, artist: event.artist });
        if (event.state === "sync") {
          this.emit({ type: "progress", positionMs: event.positionMs, durationMs: event.durationMs });
          this.emit(event.playing ? { type: "playing" } : { type: "paused" });
        }
        return;
      }
      switch (event.state) {
        case "progress": {
          /* 500ms position ticks from the service's progressTick runnable —
             the only source of live position on the native sink. Gate them
             through the seek window so a just-issued seek is not reverted
             by a tick that still carries the pre-seek position. */
          if (!this.progressAllowed(event.positionMs)) break;
          if (event.positionMs === this.lastPosMs && event.durationMs === this.lastDurMs) break;
          this.lastPosMs = event.positionMs;
          this.lastDurMs = event.durationMs;
          this.emit({
            type: "progress",
            positionMs: event.positionMs,
            durationMs: event.durationMs,
          });
          break;
        }
        case "playing":
          this.nativePlaying = true;
          this.evictWatchdog();
          this.clearNativeFuse();
          if (!this.playingReported) {
            this.playingReported = true;
            this.userWantsPlayback = true;
          }
          this.emit({ type: "playing" });
          break;
        case "paused":
          this.nativePlaying = false;
          this.emit({ type: "paused" });
          break;
        case "ended": {
          this.nativePlaying = false;
          const sourceId = this.sourceId;
          this.evictSource();
          this.emit({ type: "ended", sourceId });
          break;
        }
        case "buffering":
          /* progress events carry the position — nothing else to do */
          break;
        case "error":
          this.nativePlaying = false;
          this.emit({
            type: "error",
            sourceId: this.sourceId,
            message: event.message || "the native audio stream failed",
            signedUrlDead: isSignedUrlDeath(event.message || ""),
            atMs: event.positionMs,
          });
          break;
      }
    });
  }

  private clearNativeFuse(): void {
    if (this.nativeFuse !== null) {
      window.clearTimeout(this.nativeFuse);
      this.nativeFuse = null;
    }
    if (this.nativeBackendTimer !== null) {
      window.clearTimeout(this.nativeBackendTimer);
      this.nativeBackendTimer = null;
    }
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private emit(event: EngineEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  /* Record a seek about to be committed and seed the dedupe keys with the
   * target so the confirmation tick (identical to what we emit right after)
   * stays quiet instead of double-writing the store. */
  private markSeek(targetMs: number, durationMs: number): void {
    this.pendingSeekMs = targetMs;
    this.pendingSeekAt = Date.now();
    this.lastPosMs = targetMs;
    this.lastDurMs = durationMs;
  }

  /* Gate for progress emissions: returns true when the tick may be emitted.
   * While a seek is still being applied, ticks reporting the old position
   * are suppressed; once the player lands within tolerance (or the confirm
   * window expires) the gate opens and live position flows again. */
  private progressAllowed(positionMs: number): boolean {
    if (this.pendingSeekMs === null) return true;
    const landed = Math.abs(positionMs - this.pendingSeekMs) <= SEEK_TOLERANCE_MS;
    if (landed || Date.now() - this.pendingSeekAt > SEEK_CONFIRM_MS) {
      this.pendingSeekMs = null;
      return true;
    }
    return false;
  }

  /* --------------------------------------------------- <audio> sink ---- */

  private wireAudio(): void {
    /*
     * Every listener below is gated on the active sink. The <audio> element
     * is also poked internally while the YouTube sink is live (stopping it
     * on track switches, the echo guard), and those DOM events must never
     * leak into the shared event stream — a leaked "paused" would flip the
     * UI and MediaSession to paused while YouTube keeps sounding, and a
     * leaked "playing"/"opened" would corrupt the switch guard.
     */
    const audioActive = () => this.sink === "audio";
    this.el.addEventListener("timeupdate", () => {
      if (!audioActive()) return;
      const positionMs = this.el.currentTime * 1000;
      if (!this.progressAllowed(positionMs)) return;
      this.emit({
        type: "progress",
        positionMs,
        durationMs: this.el.duration * 1000 || 0,
      });
    });
    this.el.addEventListener("durationchange", () => {
      if (!audioActive()) return;
      const positionMs = this.el.currentTime * 1000;
      if (!this.progressAllowed(positionMs)) return;
      this.emit({
        type: "progress",
        positionMs,
        durationMs: this.el.duration * 1000 || 0,
      });
    });
    this.el.addEventListener("play", () => {
      if (!audioActive()) return;
      /*
       * Echo guard: the two sinks must never sound at once. If the
       * <audio> sink starts while the YouTube player is audible, the
       * YouTube player is silenced immediately.
       */
      if (this.yt && this.ytReady && this.yt.getPlayerState() === YT_STATE_PLAYING) {
        this.yt.pauseVideo();
      }
      this.emit({ type: "playing" });
    });
    this.el.addEventListener("pause", () => {
      if (!audioActive()) return;
      this.emit({ type: "paused" });
    });
    this.el.addEventListener("ended", () => {
      if (!audioActive()) return;
      const sourceId = this.sourceId;
      this.evictSource();
      this.emit({ type: "ended", sourceId });
    });
    this.el.addEventListener("canplay", () => {
      if (!audioActive()) return;
      this.evictWatchdog();
      this.emit({ type: "opened" });
    });
    this.el.addEventListener("playing", () => {
      if (!audioActive()) return;
      this.playingReported = true;
      this.evictWatchdog();
      this.clearStallTimer();
    });
    this.el.addEventListener("waiting", () => {
      if (!audioActive()) return;
      this.armStallTimer();
    });
    this.el.addEventListener("suspend", () => this.clearStallTimer());
    this.el.addEventListener("error", () => {
      if (!audioActive()) return;
      this.reportAudioError();
    });
  }

  private reportAudioError(): void {
    if (!this.sourceUrl) return;
    const mediaErr = this.el.error;
    let message = "playback failed";
    if (mediaErr) {
      switch (mediaErr.code) {
        case MediaError.MEDIA_ERR_NETWORK:
          message = "network interrupted the stream";
          break;
        case MediaError.MEDIA_ERR_DECODE:
          message = "the stream could not be decoded";
          break;
        case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
          message = "stream format not supported";
          break;
        case MediaError.MEDIA_ERR_ABORTED:
          message = "playback aborted";
          break;
        default:
          message = "playback failed";
      }
    }
    const atMs = this.el.currentTime * 1000;
    const dead = isSignedUrlDeath(message) || (mediaErr?.code === MediaError.MEDIA_ERR_NETWORK && atMs > 0);
    this.emit({
      type: "error",
      sourceId: this.sourceId,
      message,
      signedUrlDead: dead,
      atMs,
    });
  }

  private armStallTimer(): void {
    if (this.stallTimer !== null) return;
    this.stallTimer = window.setTimeout(() => {
      this.stallTimer = null;
      if (this.sink !== "audio") return;
      if (this.el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      if (!this.playingReported || this.el.paused) return;
      const atMs = this.el.currentTime * 1000;
      if (atMs < SEEK_MS_BACKSTEP && this.savedPositionMs === 0) return;
      this.el.load();
      if (atMs > RESUME_POSITION_MS || this.savedPositionMs > RESUME_POSITION_MS) {
        this.el.currentTime = (this.savedPositionMs || atMs) / 1000;
      }
      void this.el.play().catch(() => undefined);
      this.armWatchdog();
    }, STALL_RECOVER_MS);
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) {
      window.clearTimeout(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private evictSource(): void {
    this.sourceId = null;
    this.sourceUrl = null;
    this.el.removeAttribute("src");
    this.el.load();
  }

  /* ------------------------------------------------ shared plumbing ---- */

  private armWatchdog(): void {
    this.evictWatchdog();
    this.watchdog = window.setTimeout(() => {
      this.evictWatchdog();
      this.emit({
        type: "error",
        sourceId: this.sourceId,
        message: "that track wouldn't open",
        signedUrlDead: false,
        atMs: 0,
      });
    }, SWITCH_TIMEOUT_MS);
  }

  private evictWatchdog(): void {
    if (this.watchdog !== null) {
      window.clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  private armProgressTimer(): void {
    this.evictProgressTimer();
    this.progressTimer = window.setInterval(() => {
      if (this.sink !== "yt" || !this.yt || !this.ytReady || this.sourceId === null) return;
      const positionMs = this.yt.getCurrentTime() * 1000;
      const durationMs = this.yt.getDuration() * 1000 || 0;
      /* Paused (or buffering at the same spot) → nothing changed → stay quiet. */
      if (positionMs === this.lastPosMs && durationMs === this.lastDurMs) return;
      /* A just-issued seek must not be reverted by a tick still reporting
         the pre-seek position (the player applies seeks asynchronously). */
      if (!this.progressAllowed(positionMs)) return;
      this.lastPosMs = positionMs;
      this.lastDurMs = durationMs;
      this.emit({ type: "progress", positionMs, durationMs });
    }, 500);
  }

  private evictProgressTimer(): void {
    if (this.progressTimer !== null) {
      window.clearInterval(this.progressTimer);
      this.progressTimer = null;
    }
  }

  get generationNow(): number {
    return this.generation;
  }

  setVolume(percent: number, muted: boolean, normalize: boolean): void {
    const factor = normalize ? 0.88 : 1.0;
    const effective = Math.max(0, Math.min(100, (muted ? 0 : percent) * factor));
    this.ytVolume = effective;
    this.ytMuted = muted;
    this.el.volume = Math.max(0, Math.min(1, effective / 100.0));
    if (this.sink === "native" || isNativeAudioAvailable()) {
      nativeAudioVolume(effective / 100.0);
    }
    if (this.yt && this.ytReady) {
      this.yt.setVolume(effective);
      if (muted) this.yt.mute();
      else this.yt.unMute();
    }
  }

  setRate(rate: number, pitchShifted = false): void {
    const bounded = Math.max(0.5, Math.min(2.5, rate));
    this.ytRate = bounded;
    this.pitchShifted = pitchShifted;
    this.el.playbackRate = bounded;
    /* preservesPitch=false gives the classic "sped-up / slowed" character on
       the <audio> sink; the IFrame player cannot change pitch. */
    try {
      (this.el as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = pitchShifted;
    } catch {
      /* older browsers: rate without pitch shift */
    }
    if (this.yt && this.ytReady) this.yt.setPlaybackRate(bounded);
    if (isNativeAudioAvailable()) nativeAudioRate(bounded, pitchShifted ? bounded : 1.0);
    this.applyAudioChain();
  }

  /* ------------------------------------------------ Slowed + Reverb ----- */

  /*
   * One-click "Slowed + Reverb". The rate half works on every sink; the
   * reverb half is a Web Audio chain (low-pass + generated-impulse
   * convolver) that can only be attached to the <audio> sink — and only for
   * same-origin streams (the Orca proxy path): a cross-origin stream routed
   * through Web Audio would be tainted and output silence, so the chain is
   * skipped there and only the slowed rate applies.
   */
  setReverb(on: boolean): void {
    this.reverbOn = on;
    this.applyAudioChain();
  }

  private ensureAudioGraph(): boolean {
    if (this.audioCtx) return true;
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return false;
    try {
      this.audioCtx = new Ctx();
      const ctx = this.audioCtx;
      this.srcNode = ctx.createMediaElementSource(this.el);
      const dryGain = ctx.createGain();
      this.wetGain = ctx.createGain();
      this.wetGain.gain.value = 0;
      const lowpass = ctx.createBiquadFilter();
      lowpass.type = "lowpass";
      lowpass.frequency.value = 7800;
      const convolver = ctx.createConvolver();
      convolver.buffer = this.makeImpulse(ctx, 1.9, 2.6);
      this.srcNode.connect(dryGain).connect(ctx.destination);
      this.srcNode.connect(lowpass).connect(convolver).connect(this.wetGain).connect(ctx.destination);
      return true;
    } catch {
      this.audioCtx = null;
      this.srcNode = null;
      return false;
    }
  }

  private makeImpulse(ctx: AudioContext, seconds: number, decay: number): AudioBuffer {
    const rate = ctx.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const impulse = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch += 1) {
      const data = impulse.getChannelData(ch);
      for (let i = 0; i < len; i += 1) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
      }
    }
    return impulse;
  }

  private applyAudioChain(): void {
    if (!this.reverbOn) {
      if (this.wetGain) this.wetGain.gain.value = 0;
      return;
    }
    /* Same-origin streams only (proxy/relay URLs) — cross-origin media
       routed through Web Audio would be silenced by the taint rules. */
    if (this.sink !== "audio" || !this.sourceUrl) return;
    if (!this.ensureAudioGraph() || !this.wetGain) return;
    void this.audioCtx?.resume().catch(() => undefined);
    this.wetGain.gain.value = 0.32;
  }

  /* ----------------------------------------------------- YT sink ------- */

  private ensureYtPlayer(): Promise<YtPlayer> {
    return loadYouTubeIframeApi().then(
      (YT) =>
        new Promise<YtPlayer>((resolve) => {
          if (this.yt && this.ytReady && !this.ytSurfaceMoved) {
            resolve(this.yt);
            return;
          }
          /*
           * A moved host (PiP window round-trip) invalidates the old player
           * object: its iframe belongs to another document now, so rebuild.
           */
          if (this.yt) {
            try {
              this.yt.destroy();
            } catch {
              /* iframe already gone */
            }
            this.yt = null;
            this.ytReady = false;
          }
          if (!this.ytPark) {
            const park = document.createElement("div");
            park.style.position = "fixed";
            if (IS_IOS) {
              /* In-viewport 1px park — iOS won't play fully hidden iframes. */
              park.style.bottom = "0";
              park.style.left = "0";
              park.style.width = "1px";
              park.style.height = "1px";
              park.style.opacity = "0.01";
              park.style.zIndex = "-1";
            } else {
              park.style.left = "-9999px";
              park.style.top = "0";
              park.style.width = "320px";
              park.style.height = "180px";
              park.style.opacity = "0";
            }
            park.style.pointerEvents = "none";
            document.body.appendChild(park);
            this.ytPark = park;
          }
          if (!this.ytHost) {
            const host = document.createElement("div");
            host.style.width = "100%";
            host.style.height = "100%";
            this.ytPark!.appendChild(host);
            this.ytHost = host;
          }
          this.ytHost.innerHTML = "";
          this.ytSurfaceMoved = false;
          const player = new YT.Player(this.ytHost, {
            playerVars: {
              autoplay: 1,
              controls: 0,
              disablekb: 1,
              playsinline: 1,
              rel: 0,
              fs: 0,
              iv_load_policy: 3,
              origin: window.location.origin,
            },
            events: {
              onReady: () => {
                this.yt = player;
                this.ytReady = true;
                player.setVolume(this.ytVolume);
                if (this.ytMuted) player.mute();
                else player.unMute();
                player.setPlaybackRate(this.ytRate);
                if (this.wantPlay) {
                  this.wantPlay = false;
                  player.playVideo();
                }
                resolve(player);
              },
              onStateChange: (event) => this.onYtState(event.data),
              onError: (event) => {
                if (this.sourceId === null) return;
                this.evictWatchdog();
                this.emit({
                  type: "error",
                  sourceId: this.sourceId,
                  message: ytErrorMessage(event.data),
                  signedUrlDead: false,
                  atMs: this.yt && this.ytReady ? this.yt.getCurrentTime() * 1000 : 0,
                });
              },
            },
          });
        }),
    );
  }

  private onYtState(state: number): void {
    if (this.sink !== "yt") return;
    if (state === YT_STATE_BUFFERING) {
      /*
       * Still working towards playback — re-arm the switch watchdog so a
       * slow but healthy buffer isn't killed mid-wait, while a genuinely
       * stuck player still fails after SWITCH_TIMEOUT_MS of silence.
       */
      this.armWatchdog();
      return;
    }
    if (state === YT_STATE_PLAYING) {
      /* Echo guard, other direction: YouTube audible → mute the fallback. */
      if (!this.el.paused) this.el.pause();
      this.wantPlay = false;
      /*
       * iOS (and some Android WebView builds) silently drop a seekTo issued
       * while the player is still loading — re-issue the saved resume
       * position on the first PLAYING tick if we did not land there.
       */
      if (this.pendingResumeMs !== null && this.yt) {
        const target = this.pendingResumeMs;
        this.pendingResumeMs = null;
        const atMs = this.yt.getCurrentTime() * 1000;
        if (Math.abs(atMs - target) > 1500) {
          this.yt.seekTo(target / 1000, true);
          /* Gate the next ticks so the re-issued seek is not reverted by a
             progress tick still reporting the dropped seek's old spot. */
          this.markSeek(target, this.yt.getDuration() * 1000 || 0);
        }
      }
      this.playingReported = true;
      this.evictWatchdog();
      if (!this.ytOpened) {
        this.ytOpened = true;
        this.emit({ type: "opened" });
      }
      this.emit({ type: "playing" });
      return;
    }
    if (state === YT_STATE_PAUSED) {
      this.emit({ type: "paused" });
      return;
    }
    if (state === YT_STATE_ENDED) {
      const sourceId = this.sourceId;
      this.sourceId = null;
      this.emit({ type: "ended", sourceId });
    }
  }

  /*
   * Activate the IFrame sink for the current load and start the progress
   * poll. Shared by every path that lands on the yt sink (plain web load and
   * the native-first fallbacks on the APK) — the fallback paths previously
   * forgot armProgressTimer(), leaving the APK without live position updates
   * whenever the IFrame sink took over from ExoPlayer.
   */
  private activateYtSink(token: number, sourceId: string, videoId: string, resumeAtMs: number): void {
    this.sink = "yt";
    this.armProgressTimer();
    this.ensureYtPlayer()
      .then((player) => {
        if (token !== this.loadToken || this.sink !== "yt" || this.sourceId !== sourceId) return;
        player.loadVideoById(videoId);
        if (resumeAtMs > RESUME_POSITION_MS) player.seekTo(resumeAtMs / 1000, true);
      })
      .catch(() => {
        if (token !== this.loadToken || this.sourceId !== sourceId) return;
        this.evictWatchdog();
        this.emit({
          type: "error",
          sourceId: this.sourceId,
          message: "the YouTube player could not be loaded in this browser",
          signedUrlDead: false,
          atMs: 0,
        });
      });
  }

  loadTrack(videoId: string, sourceId: string, resumeAtMs: number): void {
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    this.clearStallTimer();
    this.evictWatchdog();
    this.generation += 1;
    this.loadToken += 1;
    const token = this.loadToken;
    this.playingReported = false;
    this.ytOpened = false;
    this.lastPosMs = -1;
    this.lastDurMs = -1;
    this.sourceId = sourceId;
    this.sourceUrl = null;
    this.savedPositionMs = resumeAtMs;
    this.pendingResumeMs = resumeAtMs > RESUME_POSITION_MS ? resumeAtMs : null;
    this.pendingSeekMs = null;
    this.armWatchdog();
    /*
     * NATIVE SINK (Android APK): resolve a direct stream URL and play it in
     * the foreground service's ExoPlayer — the only path that survives
     * screen lock with 100% reliability. Resolution is mirrors-first:
     *   - public mirrors fetched from the device itself (resolveFromBrowser):
     *     on the APK the request leaves the phone's own residential IP, which
     *     YouTube's datacenter bot-checks never flag, and the URLs come back
     *     through instance proxies playable from ANY client;
     *   - the Orca backend as backup (immediate for locally run instances,
     *     delayed 2.5s behind mirrors on production — see below).
     * A fuse bounds the whole wait and falls back to the IFrame sink so a
     * slow resolve never delays playback.
     */
    if (isNativeAudioAvailable()) {
      this.sink = "native";
      this.nativePosMs = 0;
      this.nativeDurMs = 0;
      this.nativePlaying = false;
      this.pausedDuringLoad = false;
      this.pendingNativeUrl = null;
      if (this.yt && this.ytReady) this.yt.stopVideo();
      this.clearNativeFuse();
      this.clearStallTimer();
      let settled = false;
      const fallToIframe = (): void => {
        if (settled) return;
        settled = true;
        this.clearNativeFuse();
        this.activateYtSink(token, sourceId, videoId, resumeAtMs);
      };
      const playNative = (url: string): void => {
        if (settled) return;
        settled = true;
        this.clearNativeFuse();
        /* The user paused/stopped while resolution was in flight — park the
           stream instead of blasting sound out against their intent. */
        if (this.pausedDuringLoad) {
          this.pendingNativeUrl = { url, resumeAtMs };
          return;
        }
        nativeAudioLoad(url, resumeAtMs, videoId);
        /* Re-apply the persisted speed/pitch — ExoPlayer may reset playback
           parameters when a new media item is prepared. */
        nativeAudioRate(this.ytRate, this.pitchShifted ? this.ytRate : 1.0);
      };
      this.nativeFuse = window.setTimeout(() => {
        this.nativeFuse = null;
        if (this.sink !== "native" || this.nativePlaying || this.sourceId !== sourceId) return;
        if (token !== this.loadToken) return;
        /* Fuse expired — instant IFrame fallback for this track. */
        fallToIframe();
      }, NATIVE_FUSE_MS);
      let pendingResolvers = 2;
      const resolverFailed = (): void => {
        pendingResolvers -= 1;
        if (pendingResolvers === 0) fallToIframe();
      };
      /* Mirrors first: their URLs are validated from the device's own
         connection and are never locked to the server's IP. */
      void resolveFromBrowser(videoId)
        .then((remote) => {
          if (token !== this.loadToken || this.sink !== "native" || this.sourceId !== sourceId) return;
          if (!remote) {
            resolverFailed();
            return;
          }
          playNative(remote.url);
        })
        .catch(() => {
          if (this.sink !== "native" || token !== this.loadToken) return;
          resolverFailed();
        });
      /* Backend as backup only when its URLs cannot be IP-locked against us
         (locally run instances). The production serverless backend mints
         URLs locked to ITS OWN IP — when that URL won the race, ExoPlayer on
         the device got 403 and the app went silent — so on production the
         backend resolver only fires if mirrors have not answered in 2.5s. */
      const backendResolve = (): void => {
        this.nativeBackendTimer = null;
        if (token !== this.loadToken || this.sink !== "native" || this.sourceId !== sourceId) return;
        void api
          .resolveStream(videoId)
          .then((res) => {
            if (token !== this.loadToken || this.sink !== "native" || this.sourceId !== sourceId) return;
            if (res.error || !res.url) {
              resolverFailed();
              return;
            }
            playNative(res.url);
          })
          .catch(() => {
            if (this.sink !== "native" || token !== this.loadToken) return;
            resolverFailed();
          });
      };
      if (isProductionBackend()) {
        this.nativeBackendTimer = window.setTimeout(backendResolve, 1200);
      } else {
        backendResolve();
      }
      return;
    }
    this.activateYtSink(token, sourceId, videoId, resumeAtMs);
  }

  /*
   * Last-resort IFrame playback on the APK: after the native sink has failed
   * through every stream source, hand the track to the WebView's YouTube
   * IFrame player instead of failing the track. The IFrame sink works inside
   * the APK WebView (it pauses when the screen locks, which the foreground
   * service + resumeTimers keep-alive mitigates) — audible playback beats
   * silence, and background continuity is best-effort on this path.
   */
  playViaIframe(videoId: string, sourceId: string, resumeAtMs: number): void {
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    this.clearStallTimer();
    /* Cancels the fuse AND any pending delayed backend resolver. */
    this.clearNativeFuse();
    this.generation += 1;
    this.loadToken += 1;
    const token = this.loadToken;
    this.playingReported = false;
    this.ytOpened = false;
    this.lastPosMs = -1;
    this.lastDurMs = -1;
    this.sourceId = sourceId;
    this.sourceUrl = null;
    this.savedPositionMs = resumeAtMs;
    this.pendingResumeMs = resumeAtMs > RESUME_POSITION_MS ? resumeAtMs : null;
    this.pendingSeekMs = null;
    this.nativePlaying = false;
    this.nativePosMs = 0;
    this.nativeDurMs = 0;
    this.sink = "yt";
    this.activateYtSink(token, sourceId, videoId, resumeAtMs);
  }

  /*
   * Play an already-resolved stream URL on the best available sink. Inside
   * the APK that is ALWAYS the native ExoPlayer — a resolved URL must never
   * fall back to the WebView <audio> element, which Android suspends when
   * the screen locks or the app is backgrounded. Elsewhere (desktop web)
   * it is the plain <audio> fallback with resume-at-position handling.
   */
  loadUrl(url: string, sourceId: string, resumeAtMs: number): void {
    if (isNativeAudioAvailable()) {
      this.sink = "native";
      this.nativePosMs = 0;
      this.nativeDurMs = 0;
      this.nativePlaying = false;
      /* An explicit URL load is always a play intent — never park it. */
      this.pausedDuringLoad = false;
      this.pendingNativeUrl = null;
      this.playingReported = false;
      this.ytOpened = false;
      this.lastPosMs = -1;
      this.lastDurMs = -1;
      this.sourceId = sourceId;
      this.sourceUrl = url;
      this.savedPositionMs = resumeAtMs;
      this.pendingResumeMs = null;
      this.pendingSeekMs = null;
      this.generation += 1;
      if (this.yt && this.ytReady) this.yt.stopVideo();
      this.armWatchdog();
      nativeAudioLoad(url, resumeAtMs, sourceId);
      nativeAudioRate(this.ytRate, this.pitchShifted ? this.ytRate : 1.0);
      return;
    }
    this.resumeAt(url, sourceId, resumeAtMs);
  }

  /* ---------------------------------------------- URL (audio) sink ----- */

  load(url: string, sourceId: string, resumeAtMs: number): void {
    this.sink = "audio";
    this.ytOpened = false;
    this.sourceId = sourceId;
    this.sourceUrl = url;
    this.savedPositionMs = resumeAtMs;
    this.pendingResumeMs = null;
    this.pendingSeekMs = null;
    this.generation += 1;
    this.playingReported = false;
    this.evictWatchdog();
    this.clearStallTimer();
    if (this.yt && this.ytReady) this.yt.stopVideo();
    this.el.src = url;
    this.applyAudioChain(); /* re-arm Slowed+Reverb wet path if enabled */
    this.el.load();
    this.armWatchdog();
    void this.el.play().catch(() => undefined);
  }

  resumeAt(url: string, sourceId: string, resumeAtMs: number): void {
    this.load(url, sourceId, resumeAtMs);
    if (resumeAtMs <= RESUME_POSITION_MS) return;
    /*
     * Setting currentTime before the metadata is ready throws (or is
     * silently ignored) on iOS — wait for loadedmetadata when needed.
     */
    const apply = (): void => {
      if (this.sink !== "audio" || this.sourceId !== sourceId) return;
      try {
        this.el.currentTime = resumeAtMs / 1000;
      } catch {
        /* stream not seekable (yet) — start from the top */
      }
    };
    if (this.el.readyState >= 1) apply();
    else this.el.addEventListener("loadedmetadata", apply, { once: true });
  }

  /* ---------------------------------------------- shared controls ------ */

  /*
   * iOS only allows play() calls that can be traced back to a user gesture.
   * Pre-create the YouTube player on the first tap anywhere so the first real
   * play request runs against an already-ready player inside the gesture's
   * call stack instead of after an async API bootstrap.
   */
  primeOnGesture(): void {
    if (this.primed) return;
    this.primed = true;
    const unlock = (): void => {
      void this.ensureYtPlayer().catch(() => undefined);
    };
    window.addEventListener("pointerdown", unlock, { once: true });
    window.addEventListener("touchstart", unlock, { once: true, passive: true });
  }

  /*
   * Web-UI pause DURING a hanging load: react instantly AND park whatever
   * the in-flight resolver eventually returns, so the user's pause intent is
   * honoured even when the stream answers late. Only this explicit path
   * parks — never the lock-screen/notification pause (see pause()).
   */
  pauseWhileLoading(): void {
    this.pausedDuringLoad = true;
    this.pause();
  }

  playCurrent(): void {
    this.userWantsPlayback = true;
    this.pausedDuringLoad = false;
    if (this.sink === "native") {
      /* A stream resolved while the user had paused is parked — load it on
         this explicit play press instead of remaining silent forever. */
      const parked = this.pendingNativeUrl;
      if (parked && this.sourceId !== null) {
        this.pendingNativeUrl = null;
        nativeAudioLoad(parked.url, parked.resumeAtMs, this.sourceId);
        nativeAudioRate(this.ytRate, this.pitchShifted ? this.ytRate : 1.0);
        return;
      }
      nativeAudioPlay();
      return;
    }
    if (this.sink === "yt") {
      if (this.yt && this.ytReady) {
        this.yt.playVideo();
      } else {
        /* Player still loading — remember the intent so onReady resumes. */
        this.wantPlay = true;
      }
      return;
    }
    void this.el.play().catch(() => undefined);
  }

  /*
   * Move the YouTube player element between containers (PiP window ↔
   * hidden park) without tearing down the playback session. The iframe
   * reloads on document moves, so callers should re-issue loadTrack with
   * the preserved position.
   */
  attachSurface(container: HTMLElement | null): HTMLElement | null {
    if (!this.ytHost) return null;
    const target = container ?? this.ytPark;
    if (target && this.ytHost.parentElement !== target) {
      target.appendChild(this.ytHost);
      this.ytSurfaceMoved = true;
    }
    return this.ytHost;
  }

  pause(): void {
    this.userWantsPlayback = false;
    /*
     * Deliberately NOT setting pausedDuringLoad here: pause must never park
     * an in-flight stream — lock-screen/notification play-pause round-trips
     * through the SERVICE directly (no JS), and a stream parked in JS would
     * leave the native play command with nothing to play (background
     * silence). Parking is only for the explicit web-UI case below.
     */
    /*
     * Also cancel a still-pending play intent: the user asked for playback
     * while the player was loading, then changed their mind before the
     * player became ready — onReady must not start it afterwards.
     */
    this.wantPlay = false;
    if (this.sink === "native") {
      nativeAudioPause();
      return;
    }
    if (this.sink === "yt") {
      if (this.yt && this.ytReady) this.yt.pauseVideo();
      return;
    }
    this.el.pause();
  }

  /*
   * HARD stop — the user wants silence NOW. Bumping loadToken/generation
   * FIRST invalidates every in-flight async callback (YouTube bootstrap,
   * native resolver race, backend resolve): a slow request that answers
   * after stop() is dropped on the spot instead of loading and sounding
   * anyway. All timers are evicted, all sinks silenced, all parked state
   * cleared. Stop never waits for anything.
   */
  stop(): void {
    this.loadToken += 1;
    this.generation += 1;
    this.evictWatchdog();
    this.clearStallTimer();
    this.evictProgressTimer();
    this.clearNativeFuse();
    this.userWantsPlayback = false;
    this.wantPlay = false;
    this.pausedDuringLoad = false;
    this.pendingNativeUrl = null;
    this.pendingResumeMs = null;
    this.pendingSeekMs = null;
    this.nativePlaying = false;
    this.nativePosMs = 0;
    this.nativeDurMs = 0;
    this.playingReported = false;
    this.ytOpened = false;
    if (this.sink === "native") nativeAudioStop();
    if (this.yt && this.ytReady) this.yt.stopVideo();
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    this.sourceId = null;
    this.sourceUrl = null;
  }

  seek(positionMs: number): void {
    if (this.sink === "native") {
      const duration = this.nativeDurMs;
      const target = Math.max(0, duration ? Math.min(positionMs, duration - 250) : positionMs);
      nativeAudioSeek(target);
      this.nativePosMs = target;
      this.markSeek(target, duration);
      this.emit({ type: "progress", positionMs: target, durationMs: duration });
      return;
    }
    if (this.sink === "yt") {
      if (!this.yt || !this.ytReady) return;
      const duration = this.yt.getDuration() * 1000 || 0;
      const target = Math.max(0, duration ? Math.min(positionMs, duration - 250) : positionMs);
      this.yt.seekTo(target / 1000, true);
      /*
       * iOS (and some Android WebView builds) silently drop seeks issued
       * while the player is paused or still loading — remember the target so
       * the next PLAYING tick re-issues it. Null (not 0) means "nothing
       * pending" so a seek back to the very start is re-issued too.
       */
      if (this.yt.getPlayerState() !== YT_STATE_PLAYING) {
        this.pendingResumeMs = target;
      } else {
        this.pendingResumeMs = null;
      }
      /*
       * iOS ignores seeks on a paused player — if the user asked for
       * playback, nudge the player back to playing after the seek.
       */
      if (this.userWantsPlayback && this.yt.getPlayerState() !== YT_STATE_PLAYING) {
        this.yt.playVideo();
      }
      this.markSeek(target, duration);
      this.emit({ type: "progress", positionMs: target, durationMs: duration });
      return;
    }
    const duration = this.el.duration * 1000 || 0;
    const target = Math.max(0, duration ? Math.min(positionMs, duration - 250) : positionMs);
    this.el.currentTime = target / 1000;
    this.markSeek(target, duration);
    this.emit({ type: "progress", positionMs: target, durationMs: duration });
  }

  positionMs(): number {
    if (this.sink === "native") return this.nativePosMs;
    if (this.sink === "yt") {
      if (!this.yt || !this.ytReady) return 0;
      return this.yt.getCurrentTime() * 1000;
    }
    return this.el.currentTime * 1000;
  }

  isPlaying(): boolean {
    if (this.sink === "native") return this.nativePlaying;
    if (this.sink === "yt") {
      if (!this.yt || !this.ytReady) return false;
      return this.yt.getPlayerState() === YT_STATE_PLAYING;
    }
    return !this.el.paused;
  }
}

export const audioEngine = new AudioEngine();

/*
 * Warm the playback path at app boot: kick off the YouTube IFrame API script
 * download immediately (App.tsx calls this on mount) so the first play press
 * races an already-loaded API instead of the network. Harmless if called
 * repeatedly — the promise is shared — and silent on failure.
 */
export function prewarmYouTubeApi(): void {
  void loadYouTubeIframeApi().catch(() => undefined);
}
