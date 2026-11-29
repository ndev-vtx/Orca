/*
 * CarPage — Android Car Mode (v1.6.0).
 * Oversized, high-contrast controls sized for glances and gloved taps;
 * swipe left / right anywhere to skip. Reached from Settings (or a shortcut);
 * playback state comes straight from the shared player store.
 */
import { useRef } from "react";
import { useNavigate } from "react-router-dom";
import { usePlayerStore, formatTime } from "../state/player";
import { resolveArtist } from "../utils/artist";
import { CarIcon, NextIcon, PauseIcon, PlayIcon, PrevIcon, CloseIcon } from "../components/Icons";

const SWIPE_MS = 80;

export default function CarPage() {
  const navigate = useNavigate();
  const current = usePlayerStore((s) => s.current);
  const playing = usePlayerStore((s) => s.playing);
  const positionMs = usePlayerStore((s) => s.positionMs);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const toggle = usePlayerStore((s) => s.toggle);
  const next = usePlayerStore((s) => s.next);
  const previous = usePlayerStore((s) => s.previous);
  const touchX = useRef<number | null>(null);

  const onTouchStart = (e: React.TouchEvent) => {
    touchX.current = e.touches[0]?.clientX ?? null;
  };
  const onTouchEnd = (e: React.TouchEvent) => {
    if (touchX.current === null) return;
    const dx = (e.changedTouches[0]?.clientX ?? 0) - touchX.current;
    touchX.current = null;
    if (Math.abs(dx) < SWIPE_MS) return;
    if (dx < 0) next(true);
    else previous();
  };

  const progress =
    durationMs > 0 ? Math.min(100, Math.max(0, (positionMs / durationMs) * 100)) : 0;

  return (
    <div className="car" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
      <header className="car__head">
        <span className="car__brand">
          <CarIcon size={18} /> Car mode
        </span>
        <button
          className="car__exit"
          onClick={() => navigate(-1)}
          aria-label="Exit car mode"
          title="Exit car mode"
        >
          <CloseIcon size={22} />
        </button>
      </header>

      <div className="car__art">
        {current?.artworkUrl ? (
          <img src={current.artworkUrl} alt="" />
        ) : (
          <span className="car__art-fallback">{(current?.title ?? "O").charAt(0).toUpperCase()}</span>
        )}
      </div>

      <div className="car__meta">
        <span className="car__title">{current?.title ?? "Nothing playing"}</span>
        <span className="car__artist">
          {current ? resolveArtist(current) || "unknown artist" : "Pick a track, then come back here"}
        </span>
      </div>

      <div className="car__progress">
        <div className="car__progress-track">
          <div className="car__progress-fill" style={{ width: `${progress}%` }} />
        </div>
        <div className="car__times">
          <span>{formatTime(positionMs)}</span>
          <span>{formatTime(durationMs)}</span>
        </div>
      </div>

      <div className="car__controls">
        <button className="car__btn car__btn--skip" onClick={() => previous()} aria-label="Previous track">
          <PrevIcon size={44} />
        </button>
        <button
          className="car__btn car__btn--play"
          onClick={() => toggle()}
          aria-label={playing ? "Pause" : "Play"}
        >
          {playing ? <PauseIcon size={64} /> : <PlayIcon size={64} />}
        </button>
        <button className="car__btn car__btn--skip" onClick={() => next(true)} aria-label="Next track">
          <NextIcon size={44} />
        </button>
      </div>
      <p className="car__tip">Swipe left or right anywhere to skip</p>
    </div>
  );
}
