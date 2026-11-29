import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import TopBar from "../components/TopBar";
import { useLibraryStore } from "../state/libraryStore";
import { MusicTile } from "../components/Shared";
import PlaylistModal from "../components/PlaylistModal";
import FolderPickerModal from "../components/FolderPickerModal";
import { api } from "../services/api";
import type { SongDto } from "../types";
import { usePlayerStore } from "../state/player";
import { TrackRow } from "./TrackPage";
import {
  HeartIcon,
  PlusIcon,
  QueueIcon,
  ImportIcon,
  HistoryIcon,
  PinIcon,
  FolderIcon,
  SparklesIcon,
} from "../components/Icons";

export default function LibraryPage() {
  const navigate = useNavigate();
  const playlists = useLibraryStore((s) => s.playlists);
  const savedTracks = useLibraryStore((s) => s.savedTracks);
  const setPlaylistPinned = useLibraryStore((s) => s.setPlaylistPinned);
  const play = usePlayerStore((s) => s.play);
  const notify = usePlayerStore((s) => s.notify);

  const [history, setHistory] = useState<SongDto[]>([]);
  const [modal, setModal] = useState<null | "create" | "import">(null);
  const [folderTarget, setFolderTarget] = useState<number | null>(null);
  const playlistsRef = useRef<HTMLDivElement | null>(null);
  const savedRef = useRef<HTMLDivElement | null>(null);
  const historyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let live = true;
    api
      .history(30)
      .then((res) => {
        if (live) setHistory(res.history);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  const pinned = useMemo(() => playlists.filter((p) => p.pinned).slice(0, 4), [playlists]);

  const folders = useMemo(() => {
    const map = new Map<string, typeof playlists>();
    const loose: typeof playlists = [];
    for (const p of playlists) {
      if (p.pinned) continue; // pinned playlists surface in their own row
      if (p.folder) {
        const list = map.get(p.folder) ?? [];
        list.push(p);
        map.set(p.folder, list);
      } else {
        loose.push(p);
      }
    }
    return { map, loose };
  }, [playlists]);

  const togglePin = async (id: number, next: boolean) => {
    try {
      await setPlaylistPinned(id, next);
      notify(next ? "Pinned" : "Unpinned");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not update the pin");
    }
  };

  const tiles = [
    {
      label: "Favorites",
      hint: `${savedTracks.length} saved`,
      icon: HeartIcon,
      onClick: () => savedRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    },
    {
      label: "Playlists",
      hint: `${playlists.length} lists`,
      icon: QueueIcon,
      onClick: () => playlistsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    },
    {
      label: "Orca Recap",
      hint: "top tracks & artists",
      icon: SparklesIcon,
      onClick: () => navigate("/recap"),
    },
    {
      label: "Recently played",
      hint: history.length > 0 ? "jump back in" : "nothing yet",
      icon: HistoryIcon,
      onClick: () => historyRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    },
    {
      label: "New playlist",
      hint: "create",
      icon: PlusIcon,
      onClick: () => setModal("create"),
    },
    {
      label: "Import",
      hint: "from a link",
      icon: ImportIcon,
      onClick: () => setModal("import"),
    },
  ];

  const playlistCard = (p: (typeof playlists)[number]) => (
    <div
      key={p.id}
      className="card card--playlist"
      role="button"
      tabIndex={0}
      onClick={() => navigate(`/playlist/${p.id}`)}
      onKeyDown={(e) => {
        if (e.key === "Enter") navigate(`/playlist/${p.id}`);
      }}
    >
      <div className="card__art">
        <MusicTile seed={p.name} size={160} />
        {p.pinned && (
          <span className="card__pinbadge" title="Pinned">
            <PinIcon size={12} />
          </span>
        )}
        <span className="card__tools" onClick={(e) => e.stopPropagation()}>
          <button
            className={`card__tool${p.pinned ? " card__tool--on" : ""}`}
            title={p.pinned ? "Unpin (max 4 pinned)" : "Pin to top (max 4)"}
            aria-label={p.pinned ? "Unpin playlist" : "Pin playlist"}
            onClick={() => void togglePin(p.id, !p.pinned)}
          >
            <PinIcon size={14} />
          </button>
          <button
            className="card__tool"
            title={p.folder ? `In folder: ${p.folder}` : "Move to folder"}
            aria-label="Move to folder"
            onClick={() => setFolderTarget(p.id)}
          >
            <FolderIcon size={14} />
          </button>
        </span>
      </div>
      <div className="card__meta">
        <span className="card__title">{p.name}</span>
        <span className="card__sub">
          {p.folder ? `${p.folder} · ` : ""}
          {p.trackCount} {p.trackCount === 1 ? "track" : "tracks"}
        </span>
      </div>
    </div>
  );

  return (
    <div className="page">
      <TopBar title="Your Library" />
      <div className="page__hero" />
      <div className="page__body">
        <h1 className="page__greeting">Your Library</h1>

        <div className="libtiles">
          {tiles.map(({ label, hint, icon: Icon, onClick }) => (
            <button key={label} className="libtile" onClick={onClick}>
              <span className="libtile__icon">
                <Icon size={18} />
              </span>
              <span className="libtile__text">
                <span className="libtile__label">{label}</span>
                <span className="libtile__hint">{hint}</span>
              </span>
            </button>
          ))}
        </div>

        {pinned.length > 0 && (
          <>
            <h2 className="section__title">Pinned</h2>
            <div className="page__grid">
              {pinned.map((p) => playlistCard(p))}
            </div>
          </>
        )}

        <h2 className="section__title" ref={playlistsRef}>
          Playlists
        </h2>
        {playlists.length === 0 ? (
          <p className="page__note">No playlists yet — create one from the tiles above.</p>
        ) : (
          <>
            {folders.loose.length > 0 && (
              <div className="page__grid">{folders.loose.map((p) => playlistCard(p))}</div>
            )}
            {[...folders.map.entries()].map(([folder, lists]) => (
              <div key={folder} className="foldergroup">
                <h3 className="foldergroup__title">
                  <FolderIcon size={15} />
                  <span>{folder}</span>
                  <span className="foldergroup__count">
                    {lists.length} {lists.length === 1 ? "playlist" : "playlists"}
                  </span>
                </h3>
                <div className="page__grid">{lists.map((p) => playlistCard(p))}</div>
              </div>
            ))}
          </>
        )}

        <h2 className="section__title" ref={savedRef}>
          Saved tracks
        </h2>
        {savedTracks.length === 0 ? (
          <p className="page__note">Nothing saved yet.</p>
        ) : (
          <div className="tracktable">
            {savedTracks.map((t, i) => (
              <TrackRow
                key={`${t.videoId}-${i}`}
                track={t}
                index={i}
                onPlay={() => play(savedTracks, i, "library:saved")}
              />
            ))}
          </div>
        )}

        <h2 className="section__title" ref={historyRef}>
          Recently played
        </h2>
        {history.length === 0 ? (
          <p className="page__note">Nothing played yet — your history will surface here.</p>
        ) : (
          <div className="tracktable">
            {history.map((t, i) => (
              <TrackRow
                key={`${t.videoId}-${i}`}
                track={t}
                index={i}
                onPlay={() => play(history, i, "library:history")}
              />
            ))}
          </div>
        )}
      </div>
      {modal !== null && <PlaylistModal mode={modal} onClose={() => setModal(null)} />}
      {folderTarget !== null && (
        <FolderPickerModal playlistId={folderTarget} onClose={() => setFolderTarget(null)} />
      )}
    </div>
  );
}
