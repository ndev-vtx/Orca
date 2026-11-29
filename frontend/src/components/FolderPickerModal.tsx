/*
 * FolderPickerModal — move a playlist into a folder (v1.6.0).
 * Lists existing folders (plus "No folder"), and can create a new one.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useLibraryStore } from "../state/libraryStore";
import { usePlayerStore } from "../state/player";
import { FolderIcon, PlusIcon } from "./Icons";

export default function FolderPickerModal({
  playlistId,
  onClose,
}: {
  playlistId: number;
  onClose: () => void;
}) {
  const playlists = useLibraryStore((s) => s.playlists);
  const setPlaylistFolder = useLibraryStore((s) => s.setPlaylistFolder);
  const notify = usePlayerStore((s) => s.notify);
  const target = playlists.find((p) => p.id === playlistId);
  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const p of playlists) {
      if (p.folder) set.add(p.folder);
    }
    if (target?.folder) set.add(target.folder);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [playlists, target]);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    if (creating) inputRef.current?.focus();
  }, [creating]);

  if (!target) return null;

  const pick = async (folder: string) => {
    try {
      await setPlaylistFolder(playlistId, folder);
      notify(folder ? `Moved to "${folder}"` : "Removed from folders");
      onClose();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not move the playlist");
    }
  };

  const createNew = async () => {
    const clean = name.trim();
    if (!clean) return;
    await pick(clean.slice(0, 60));
  };

  return (
    <div className="modal" role="dialog" aria-modal="true" onMouseDown={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}>
      <div className="modal__card modal__card--picker">
        <h2 className="modal__title">Move to folder</h2>
        <p className="modal__sub">{target.name}</p>
        <div className="folderlist">
          <button className="folderlist__row" onClick={() => void pick("")}>
            <span className="folderlist__icon">
              <FolderIcon size={16} />
            </span>
            <span className="folderlist__name">No folder</span>
            {!target.folder && <span className="folderlist__current">current</span>}
          </button>
          {folders.map((folder) => (
            <button key={folder} className="folderlist__row" onClick={() => void pick(folder)}>
              <span className="folderlist__icon">
                <FolderIcon size={16} />
              </span>
              <span className="folderlist__name">{folder}</span>
              {target.folder === folder && <span className="folderlist__current">current</span>}
            </button>
          ))}
          {creating ? (
            <div className="folderlist__create">
              <input
                ref={inputRef}
                value={name}
                placeholder="New folder name"
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createNew();
                }}
              />
              <button className="btn btn--primary" onClick={() => void createNew()}>
                Create
              </button>
            </div>
          ) : (
            <button className="folderlist__row folderlist__row--new" onClick={() => setCreating(true)}>
              <span className="folderlist__icon">
                <PlusIcon size={16} />
              </span>
              <span className="folderlist__name">New folder…</span>
            </button>
          )}
        </div>
        <button className="modal__close" onClick={onClose} aria-label="Close">
          Cancel
        </button>
      </div>
    </div>
  );
}
