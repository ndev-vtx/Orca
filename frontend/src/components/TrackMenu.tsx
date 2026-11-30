import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { usePlayerStore } from "../state/player";
import { useLibraryStore } from "../state/libraryStore";
import { useUiStore } from "../state/uiStore";
import { resolveArtist } from "../utils/artist";
import { shareSongCard } from "../utils/shareCard";
import { formatTime } from "../state/player";
import { useOfflineStore } from "../state/offlineStore";

/**
 * Three-dot context menu for tracks — Spotify-style actions. Rendered in a
 * portal with fixed positioning at the click point; closes on outside click,
 * Escape or scroll.
 */
export default function TrackMenu() {
  const menu = useUiStore((s) => s.menu);
  const closeMenu = useUiStore((s) => s.closeMenu);
  const openPicker = useUiStore((s) => s.openPicker);
  const navigate = useNavigate();
  const toggleSaved = useLibraryStore((s) => s.toggleSaved);
  const savedIds = useLibraryStore((s) => s.savedIds);
  const playSong = usePlayerStore((s) => s.playSong);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const removeFromPlaylistApi = useLibraryStore((s) => s.removeFromPlaylist);
  const notify = usePlayerStore((s) => s.notify);
  const currentId = usePlayerStore((s) => s.current?.videoId ?? null);
  const positionMs = usePlayerStore((s) => s.positionMs);
  const smartShuffle = usePlayerStore((s) => s.smartShuffle);
  const playbackRate = usePlayerStore((s) => s.playbackRate);
  const slowedReverb = usePlayerStore((s) => s.slowedReverb);
  const sleepTimer = usePlayerStore((s) => s.sleepTimer);
  const setPlaybackRate = usePlayerStore((s) => s.setPlaybackRate);
  const setSlowedReverb = usePlayerStore((s) => s.setSlowedReverb);
  const setSleepTimer = usePlayerStore((s) => s.setSleepTimer);
  const downloaded = useOfflineStore((s) => s.downloaded);
  const downloadBusy = useOfflineStore((s) => s.busy);
  const downloadTrack = useOfflineStore((s) => s.download);
  const removeDownload = useOfflineStore((s) => s.remove);
  const ref = useRef<HTMLDivElement | null>(null);
  /* Compact menu: secondary actions collapse behind Show more / Show less
     (Xem thêm / Ẩn bớt) so the menu never overflows the viewport. */
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!menu) return;
    setExpanded(false);
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeMenu();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu, closeMenu]);

  if (!menu) return null;
  const { song, anchor } = menu;
  const { playlistId, albumId } = menu.options ?? {};
  const saved = savedIds.has(song.videoId);
  const isDownloaded = downloaded.has(song.videoId);
  const isDownloading = downloadBusy.has(song.videoId);

  const clampLeft = (value: number, size: number) =>
    Math.min(Math.max(8, value), window.innerWidth - size - 8);
  const clampTop = (value: number, height: number) =>
    Math.min(Math.max(8, value), Math.max(8, window.innerHeight - height - 8));

  const act = (fn: () => void) => () => {
    closeMenu();
    fn();
  };

  const share = async () => {
    const url = `${window.location.origin}/track/${encodeURIComponent(song.videoId)}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: `${song.title} · ${resolveArtist(song) || song.title}`, url });
      } else {
        await navigator.clipboard.writeText(url);
        notify("Link copied to clipboard");
      }
    } catch {
      /* user dismissed the share sheet */
    }
  };

  /* Timestamped link — the recipient's player opens this track at this spot. */
  const shareTimestamped = async () => {
    const seconds = Math.max(0, Math.floor(positionMs / 1000));
    const url = `${window.location.origin}/track/${encodeURIComponent(song.videoId)}?t=${seconds}`;
    try {
      await navigator.clipboard.writeText(url);
      notify(`Link copied at ${formatTime(positionMs)}`);
    } catch {
      notify("Could not copy the link");
    }
  };

  const shareCard = async () => {
    const result = await shareSongCard(song);
    if (result === "shared") {
      notify("Song card shared");
    } else if (result === "downloaded") {
      notify("Song card saved as a PNG");
    } else if (result === "failed") {
      notify("Could not render the card — sharing the link instead");
      void share();
    }
  };

  const goSearch = (q: string) => navigate(`/search?q=${encodeURIComponent(q)}`);
  const openTrack = () => navigate(`/track/${encodeURIComponent(song.videoId)}`);

  type MenuItem = { label: string; hint?: string; danger?: boolean; run: () => void };
  const primary: MenuItem[] = [
    { label: "Add to playlist", run: () => openPicker(song) },
    {
      label: saved ? "Remove from Liked Songs" : "Add to Liked Songs",
      run: () => void toggleSaved(song).then(() => notify(saved ? "Removed from Liked Songs" : "Added to Liked Songs")),
    },
    { label: "Add to queue", run: () => addToQueue(song) },
    /* v1.6.0: offline download (browser app) with a clear busy/ready state. */
    isDownloading
      ? { label: "Downloading…", hint: "hold on", run: () => undefined }
      : isDownloaded
        ? {
            label: "Remove download",
            run: () =>
              void removeDownload(song.videoId).then(() => notify("Download removed")),
          }
        : {
            label: "Download for offline",
            hint: "plays without a connection",
            run: () =>
              void downloadTrack(song).then(
                () => notify("Downloaded for offline"),
                (err: unknown) =>
                  notify(err instanceof Error ? err.message : "Download failed"),
              ),
          },
    { label: "Share", run: () => void share() },
  ];
  const secondary: MenuItem[] = [
    {
      label: "Smart Shuffle",
      hint: "suggestions from this track",
      run: () => void smartShuffle(),
    },
    {
      label: "Go to song radio",
      run: () => {
        playSong(song, "radio");
        notify("Radio — playing tracks like this one");
      },
    },
    /*
     * No artist browse id travels with most track payloads, so the honest
     * action is an artist search (a real /artist/:id hop happens wherever a
     * browse id IS known — artist cards in Search results).
     */
    { label: "Search artist", hint: resolveArtist(song) || undefined, run: act(() => goSearch(resolveArtist(song) || song.title)) },
    ...(albumId
      ? [{ label: "Go to album", run: act(() => navigate(`/album/${encodeURIComponent(albumId)}`)) }]
      : []),
    { label: "Open track page", run: act(openTrack) },
    { label: "Share song card…", run: () => void shareCard() },
    ...(currentId === song.videoId
      ? [{ label: `Copy link at ${formatTime(positionMs)}`, run: () => void shareTimestamped() }]
      : []),
  ];

  if (playlistId !== undefined) {
    primary.unshift({
      label: "Remove from this playlist",
      danger: true,
      run: () =>
        void removeFromPlaylistApi(playlistId, song.videoId)
          .then(() => notify("Removed from playlist"))
          .catch(() => notify("Could not remove the track")),
    });
  }

  // Estimate the rendered height so a menu opened near the bottom edge stays
  // inside the viewport instead of clipping off-screen. Only the primary
  // items + toggle render collapsed; the rest scrolls inside the max-height.
  const visibleCount = primary.length + (expanded ? secondary.length : 0) + 1;
  const estimatedHeight = 205 + visibleCount * 38;

  return createPortal(
    <div
      className="ctxmenu"
      ref={ref}
      role="menu"
      style={{
        left: clampLeft(anchor.x, 236),
        top: clampTop(anchor.y, estimatedHeight),
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <p className="ctxmenu__title" title={song.title}>
        {song.title}
      </p>
      {primary.map((item) => (
        <button
          key={item.label}
          role="menuitem"
          className={`ctxmenu__item${item.danger ? " ctxmenu__item--danger" : ""}`}
          onClick={() => {
            closeMenu();
            item.run();
          }}
        >
          {item.label}
          {item.hint && <span className="ctxmenu__hint">{item.hint}</span>}
        </button>
      ))}

      {expanded &&
        secondary.map((item) => (
          <button
            key={item.label}
            role="menuitem"
            className="ctxmenu__item"
            onClick={() => {
              closeMenu();
              item.run();
            }}
          >
            {item.label}
            {item.hint && <span className="ctxmenu__hint">{item.hint}</span>}
          </button>
        ))}

      <button className="ctxmenu__toggle" onClick={() => setExpanded((v) => !v)}>
        {expanded ? "Show less · Ẩn bớt" : "Show more · Xem thêm"}
      </button>

      {expanded && (
        <>
      {/* Playback speed — applies instantly; the menu stays open so presets
          can be compared by ear. Slowed + Reverb keeps pitch down on sinks
          that support it (audio/native); the IFrame sink gets the 0.85x rate. */}
      <div className="ctxmenu__group">
        <p className="ctxmenu__grouplabel">Playback speed</p>
        <div className="ctxmenu__pills">
          {[0.75, 1, 1.25].map((rate) => (
            <button
              key={rate}
              className={`ctxmenu__pill${!slowedReverb && Math.abs(playbackRate - rate) < 0.001 ? " ctxmenu__pill--on" : ""}`}
              onClick={() => setPlaybackRate(rate)}
            >
              {rate}×
            </button>
          ))}
          <button
            className={`ctxmenu__pill${slowedReverb ? " ctxmenu__pill--on" : ""}`}
            onClick={() => setSlowedReverb(!slowedReverb)}
          >
            Slowed + Reverb
          </button>
        </div>
      </div>

      {/* Sleep timer — pauses playback after the chosen delay or at the end
          of the current track. */}
      <div className="ctxmenu__group">
        <p className="ctxmenu__grouplabel">
          Sleep timer
          {sleepTimer?.mode === "time" && sleepTimer.endsAt
            ? ` · ${Math.max(1, Math.ceil((sleepTimer.endsAt - Date.now()) / 60000))} min left`
            : sleepTimer?.mode === "track"
              ? " · after this track"
              : ""}
        </p>
        <div className="ctxmenu__pills">
          {(["15", "30", "60"] as const).map((minutes) => (
            <button
              key={minutes}
              className={`ctxmenu__pill${sleepTimer?.mode === "time" && sleepTimer.endsAt && Math.ceil((sleepTimer.endsAt - Date.now()) / 60000) === Number(minutes) ? " ctxmenu__pill--on" : ""}`}
              onClick={act(() => setSleepTimer(minutes))}
            >
              {minutes} min
            </button>
          ))}
          <button
            className={`ctxmenu__pill${sleepTimer?.mode === "track" ? " ctxmenu__pill--on" : ""}`}
            onClick={act(() => setSleepTimer("track"))}
          >
            End of track
          </button>
          {sleepTimer && (
            <button className="ctxmenu__pill ctxmenu__pill--danger" onClick={act(() => setSleepTimer(null))}>
              Turn off
            </button>
          )}
        </div>
      </div>
        </>
      )}
    </div>,
    document.body,
  );
}
