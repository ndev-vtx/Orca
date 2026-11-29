"""
storage.py
SQLite-backed persistent storage for local favorites and playback history.

Zero external dependencies (uses Python standard library sqlite3). Atomic,
concurrently safe for desktop reads/writes, and scales effortlessly.
"""

from __future__ import annotations

import logging
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Generator, List, Optional

from .models import Song

log = logging.getLogger(__name__)

DB_FILENAME = "orca.db"

TOKEN_TTL_S = 60 * 60 * 24 * 30  # bearer token lifetime: 30 days


class OrcaStorage:
    """Manages SQLite database for user favorites, history, playlists and accounts."""

    def __init__(self, db_path: Path | str) -> None:
        self.db_path = Path(db_path)
        self._ensure_tables()

    @contextmanager
    def _connection(self) -> Generator[sqlite3.Connection, None, None]:
        """Context manager guaranteeing connection closure, rollback, and proper locking."""
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
        except Exception:
            try:
                conn.rollback()
            except Exception:
                pass
            raise
        finally:
            conn.close()

    def close(self) -> None:
        """Explicit cleanup hook for application shutdown."""
        pass

    def _ensure_tables(self) -> None:
        """Initialize database tables and indexes."""
        try:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            with self._connection() as conn:
                conn.execute("PRAGMA journal_mode=WAL;")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS favorites (
                        owner TEXT NOT NULL DEFAULT 'anon',
                        video_id TEXT NOT NULL,
                        title TEXT NOT NULL,
                        artist TEXT NOT NULL,
                        duration TEXT,
                        artwork_url TEXT,
                        added_at REAL NOT NULL,
                        PRIMARY KEY (owner, video_id)
                    );
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        video_id TEXT NOT NULL,
                        title TEXT NOT NULL,
                        artist TEXT NOT NULL,
                        duration TEXT,
                        artwork_url TEXT,
                        played_at REAL NOT NULL
                    );
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_history_played ON history(played_at DESC);"
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS playlists (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        source_type TEXT DEFAULT 'custom',
                        source_url TEXT DEFAULT '',
                        created_at REAL NOT NULL
                    );
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS playlist_tracks (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        playlist_id INTEGER NOT NULL,
                        video_id TEXT NOT NULL,
                        title TEXT NOT NULL,
                        artist TEXT NOT NULL,
                        duration TEXT,
                        artwork_url TEXT,
                        position INTEGER NOT NULL,
                        FOREIGN KEY(playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
                    );
                    """
                )
                conn.execute(
                    "CREATE INDEX IF NOT EXISTS idx_playlist_tracks ON playlist_tracks(playlist_id, position);"
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS users (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        name TEXT NOT NULL,
                        email TEXT NOT NULL UNIQUE,
                        password_hash TEXT,
                        provider TEXT NOT NULL DEFAULT 'password',
                        avatar TEXT DEFAULT '',
                        created_at REAL NOT NULL
                    );
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS auth_tokens (
                        token TEXT PRIMARY KEY,
                        user_id INTEGER NOT NULL,
                        created_at REAL NOT NULL,
                        FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
                    );
                    """
                )
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS revoked_tokens (
                        token TEXT PRIMARY KEY,
                        revoked_at REAL NOT NULL
                    );
                    """
                )

                # Schema migrations for existing databases
                pl_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(playlists);").fetchall()
                }
                if "source_type" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN source_type TEXT DEFAULT 'custom';")
                if "source_url" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN source_url TEXT DEFAULT '';")

                track_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(playlist_tracks);").fetchall()
                }
                if "position" not in track_cols and track_cols:
                    conn.execute("ALTER TABLE playlist_tracks ADD COLUMN position INTEGER DEFAULT 0;")
                if "album" not in track_cols:
                    conn.execute("ALTER TABLE playlist_tracks ADD COLUMN album TEXT DEFAULT '';")
                if "added_at" not in track_cols:
                    conn.execute("ALTER TABLE playlist_tracks ADD COLUMN added_at REAL;")
                    # Stamp pre-existing rows so "date added" never renders blank.
                    conn.execute(
                        "UPDATE playlist_tracks SET added_at = CAST(strftime('%s','now') AS REAL) WHERE added_at IS NULL;"
                    )

                # Owner scoping: rows are either 'anon' (guest library) or
                # 'user:<id>' (signed-in). Existing DBs migrate to 'anon'.
                pl_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(playlists);").fetchall()
                }
                if "owner" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN owner TEXT NOT NULL DEFAULT 'anon';")

                # v1.6.0: playlist folders + pinning (up to 4 pinned per scope).
                pl_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(playlists);").fetchall()
                }
                if "folder" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN folder TEXT NOT NULL DEFAULT '';")
                if "pinned" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;")
                if "pinned_at" not in pl_cols:
                    conn.execute("ALTER TABLE playlists ADD COLUMN pinned_at REAL NOT NULL DEFAULT 0;")

                hist_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(history);").fetchall()
                }
                if "owner" not in hist_cols:
                    conn.execute("ALTER TABLE history ADD COLUMN owner TEXT NOT NULL DEFAULT 'anon';")

                fav_cols = {
                    row["name"]
                    for row in conn.execute("PRAGMA table_info(favorites);").fetchall()
                }
                if "owner" not in fav_cols:
                    # Rebuild: the legacy table's PK is video_id alone, which
                    # would collide across accounts. Copy legacy rows to the
                    # anon scope, then swap the tables.
                    conn.execute("DROP TABLE IF EXISTS favorites_migration;")
                    conn.execute(
                        """
                        CREATE TABLE favorites_migration (
                            owner TEXT NOT NULL DEFAULT 'anon',
                            video_id TEXT NOT NULL,
                            title TEXT NOT NULL,
                            artist TEXT NOT NULL,
                            duration TEXT,
                            artwork_url TEXT,
                            added_at REAL NOT NULL,
                            PRIMARY KEY (owner, video_id)
                        );
                        """
                    )
                    # Legacy tables predate added_at; stamp those rows with now.
                    added_expr = (
                        "added_at" if "added_at" in fav_cols else "CAST(strftime('%s','now') AS REAL)"
                    )
                    conn.execute(
                        f"""
                        INSERT OR IGNORE INTO favorites_migration (owner, video_id, title, artist, duration, artwork_url, added_at)
                        SELECT 'anon', video_id, title, artist, duration, artwork_url, {added_expr} FROM favorites;
                        """
                    )
                    conn.execute("DROP TABLE favorites;")
                    conn.execute("ALTER TABLE favorites_migration RENAME TO favorites;")

                conn.commit()
            log.info("Orca storage initialized at %s", self.db_path)
        except Exception as exc:
            log.error("Failed to initialize Orca storage at %s: %s", self.db_path, exc)

    # ---------------------------------------------------------------- favorites
    def add_favorite(self, song: Song, scope: str = "anon") -> None:
        """Add or update a track in the favorites collection for this scope."""
        if not song or not song.video_id:
            return
        try:
            with self._connection() as conn:
                conn.execute(
                    """
                    INSERT INTO favorites (owner, video_id, title, artist, duration, artwork_url, added_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(owner, video_id) DO UPDATE SET
                        title = excluded.title,
                        artist = excluded.artist,
                        duration = excluded.duration,
                        artwork_url = excluded.artwork_url,
                        added_at = excluded.added_at;
                    """,
                    (
                        scope,
                        song.video_id,
                        song.title,
                        song.artist,
                        song.duration,
                        song.artwork_url,
                        time.time(),
                    ),
                )
                conn.commit()
            log.info("Favorited: %s (%s)", song.title, song.video_id)
        except Exception as exc:
            log.error("Failed to add favorite %s: %s", song.video_id, exc)

    def remove_favorite(self, video_id: str, scope: str = "anon") -> None:
        """Remove a track from the scope's favorites."""
        if not video_id:
            return
        try:
            with self._connection() as conn:
                conn.execute("DELETE FROM favorites WHERE owner = ? AND video_id = ?;", (scope, video_id))
                conn.commit()
            log.info("Removed favorite: %s", video_id)
        except Exception as exc:
            log.error("Failed to remove favorite %s: %s", video_id, exc)

    def is_favorite(self, video_id: str, scope: str = "anon") -> bool:
        """Check if a given video_id is favorited within this scope."""
        if not video_id:
            return False
        try:
            with self._connection() as conn:
                cursor = conn.execute(
                    "SELECT 1 FROM favorites WHERE owner = ? AND video_id = ? LIMIT 1;", (scope, video_id)
                )
                return cursor.fetchone() is not None
        except Exception as exc:
            log.error("Failed to check favorite status for %s: %s", video_id, exc)
            return False

    def get_favorites(self, scope: str = "anon") -> List[Song]:
        """Fetch the scope's favorited songs ordered by addition time (newest first)."""
        songs: List[Song] = []
        try:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    SELECT video_id, title, artist, duration, artwork_url
                    FROM favorites
                    WHERE owner = ?
                    ORDER BY added_at DESC;
                    """,
                    (scope,),
                )
                for row in cursor.fetchall():
                    songs.append(
                        Song(
                            video_id=row["video_id"],
                            title=row["title"],
                            artist=row["artist"],
                            duration=row["duration"] or "",
                            artwork_url=row["artwork_url"] or "",
                        )
                    )
        except Exception as exc:
            log.error("Failed to load favorites: %s", exc)
        return songs

    # ------------------------------------------------------------------ history
    def record_history(self, song: Song, scope: str = "anon") -> None:
        """Record a played track into the scope's history, pruning past 300 items."""
        if not song or not song.video_id:
            return
        try:
            with self._connection() as conn:
                conn.execute(
                    """
                    INSERT INTO history (owner, video_id, title, artist, duration, artwork_url, played_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?);
                    """,
                    (
                        scope,
                        song.video_id,
                        song.title,
                        song.artist,
                        song.duration,
                        song.artwork_url,
                        time.time(),
                    ),
                )
                # Keep max 300 history rows per scope to keep database lean
                conn.execute(
                    """
                    DELETE FROM history WHERE owner = ? AND id NOT IN (
                        SELECT id FROM history WHERE owner = ? ORDER BY played_at DESC LIMIT 300
                    );
                    """,
                    (scope, scope),
                )
                conn.commit()
            log.debug("Recorded playback history for %s", song.video_id)
        except Exception as exc:
            log.error("Failed to record history for %s: %s", song.video_id, exc)

    def get_history(self, limit: int = 50, scope: str = "anon") -> List[Song]:
        """Fetch the scope's recently played tracks (newest first, unique)."""
        songs: List[Song] = []
        try:
            with self._connection() as conn:
                cursor = conn.execute(
                    """
                    SELECT video_id, title, artist, duration, artwork_url, MAX(played_at) AS last_played
                    FROM history
                    WHERE owner = ?
                    GROUP BY video_id
                    ORDER BY last_played DESC
                    LIMIT ?;
                    """,
                    (scope, limit),
                )
                for row in cursor.fetchall():
                    songs.append(
                        Song(
                            video_id=row["video_id"],
                            title=row["title"],
                            artist=row["artist"],
                            duration=row["duration"] or "",
                            artwork_url=row["artwork_url"] or "",
                        )
                    )
        except Exception as exc:
            log.error("Failed to fetch playback history: %s", exc)
        return songs

    def clear_history(self, scope: str = "anon") -> None:
        """Clear the scope's playback history."""
        try:
            with self._connection() as conn:
                conn.execute("DELETE FROM history WHERE owner = ?;", (scope,))
                conn.commit()
            log.info("Playback history cleared")
        except Exception as exc:
            log.error("Failed to clear history: %s", exc)

    # ---------------------------------------------------------------- playlists
    def create_playlist(
        self,
        name: str,
        scope: str = "anon",
        source_type: str = "custom",
        source_url: str = "",
    ) -> int:
        """Create a new playlist owned by this scope and return its ID."""
        clean_name = (name or "").strip() or "Untitled Playlist"
        with self._connection() as conn:
            cursor = conn.execute(
                """
                INSERT INTO playlists (name, owner, source_type, source_url, created_at)
                VALUES (?, ?, ?, ?, ?);
                """,
                (clean_name, scope, source_type, source_url, time.time()),
            )
            conn.commit()
            return int(cursor.lastrowid)

    def delete_playlist(self, playlist_id: int, scope: str = "anon") -> bool:
        """Delete a scope-owned playlist and all its contained tracks."""
        with self._connection() as conn:
            conn.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ?;",
                (playlist_id,),
            )
            cursor = conn.execute(
                "DELETE FROM playlists WHERE id = ? AND owner = ?;",
                (playlist_id, scope),
            )
            conn.commit()
            return cursor.rowcount > 0

    def rename_playlist(self, playlist_id: int, new_name: str, scope: str = "anon") -> bool:
        """Rename a scope-owned playlist."""
        clean_name = (new_name or "").strip() or "Untitled Playlist"
        with self._connection() as conn:
            cursor = conn.execute(
                "UPDATE playlists SET name = ? WHERE id = ? AND owner = ?;",
                (clean_name, playlist_id, scope),
            )
            conn.commit()
            return cursor.rowcount > 0

    def get_playlists(self, scope: str = "anon") -> List[Dict[str, Any]]:
        """Return the scope's playlists with track counts, pinned first."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT p.id, p.name, p.source_type, p.source_url, p.created_at,
                       p.folder, p.pinned, p.pinned_at,
                       COUNT(t.rowid) as track_count
                FROM playlists p
                LEFT JOIN playlist_tracks t ON p.id = t.playlist_id
                WHERE p.owner = ?
                GROUP BY p.id
                ORDER BY p.pinned DESC, p.pinned_at DESC, p.created_at DESC;
                """,
                (scope,),
            ).fetchall()
            return [dict(r) for r in rows]

    def get_playlist(self, playlist_id: int, scope: str = "anon") -> Optional[Dict[str, Any]]:
        """Return a single scope-owned playlist with metadata, or None if not found."""
        with self._connection() as conn:
            row = conn.execute(
                """
                SELECT p.id, p.name, p.source_type, p.source_url, p.created_at,
                       p.folder, p.pinned, p.pinned_at,
                       COUNT(t.rowid) as track_count
                FROM playlists p
                LEFT JOIN playlist_tracks t ON p.id = t.playlist_id
                WHERE p.id = ? AND p.owner = ?
                GROUP BY p.id;
                """,
                (playlist_id, scope),
            ).fetchone()
            return dict(row) if row else None

    # ------------------------------------------------------ folders & pinning
    MAX_PINNED_PLAYLISTS = 4

    def set_playlist_folder(self, playlist_id: int, folder: str, scope: str = "anon") -> bool:
        """Assign a scope-owned playlist to a folder ('' removes it from any folder)."""
        with self._connection() as conn:
            cursor = conn.execute(
                "UPDATE playlists SET folder = ? WHERE id = ? AND owner = ?;",
                ((folder or "").strip(), playlist_id, scope),
            )
            conn.commit()
            return cursor.rowcount > 0

    def set_playlist_pinned(self, playlist_id: int, pinned: bool, scope: str = "anon") -> str:
        """
        Pin / unpin a scope-owned playlist.

        Returns "ok", "missing" when the playlist does not belong to the
        scope, or "limit" when pinning would exceed MAX_PINNED_PLAYLISTS.
        """
        with self._connection() as conn:
            owned = conn.execute(
                "SELECT pinned FROM playlists WHERE id = ? AND owner = ?;",
                (playlist_id, scope),
            ).fetchone()
            if owned is None:
                return "missing"
            if pinned and not owned["pinned"]:
                pinned_row = conn.execute(
                    "SELECT COUNT(*) AS c FROM playlists WHERE owner = ? AND pinned = 1;",
                    (scope,),
                ).fetchone()
                if int(pinned_row["c"]) >= self.MAX_PINNED_PLAYLISTS:
                    return "limit"
            conn.execute(
                "UPDATE playlists SET pinned = ?, pinned_at = ? WHERE id = ? AND owner = ?;",
                (1 if pinned else 0, time.time() if pinned else 0, playlist_id, scope),
            )
            conn.commit()
            return "ok"

    # ------------------------------------------------------------------- stats
    def get_top_tracks(self, scope: str = "anon", limit: int = 10) -> List[Dict[str, Any]]:
        """Most-played tracks for a scope, derived from play history counts."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT video_id, title, artist, duration, artwork_url,
                       COUNT(*) AS plays, MAX(played_at) AS last_played
                FROM history
                WHERE owner = ?
                GROUP BY video_id
                ORDER BY plays DESC, last_played DESC
                LIMIT ?;
                """,
                (scope, limit),
            ).fetchall()
            return [dict(r) for r in rows]

    def get_top_artists(self, scope: str = "anon", limit: int = 10) -> List[Dict[str, Any]]:
        """Most-played artists for a scope, with one representative artwork."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT artist, COUNT(*) AS plays,
                       MIN(NULLIF(artwork_url, '')) AS artwork_url,
                       MAX(played_at) AS last_played
                FROM history
                WHERE owner = ?
                GROUP BY artist
                ORDER BY plays DESC, last_played DESC
                LIMIT ?;
                """,
                (scope, limit),
            ).fetchall()
            return [dict(r) for r in rows]

    def get_stats(self, scope: str = "anon", limit: int = 10) -> Dict[str, Any]:
        """Recap bundle: top tracks + top artists + total play count."""
        with self._connection() as conn:
            total_row = conn.execute(
                "SELECT COUNT(*) AS c FROM history WHERE owner = ?;",
                (scope,),
            ).fetchone()
        return {
            "top_tracks": self.get_top_tracks(scope=scope, limit=limit),
            "top_artists": self.get_top_artists(scope=scope, limit=limit),
            "total_plays": int(total_row["c"]) if total_row else 0,
        }

    def get_playlist_tracks(self, playlist_id: int, scope: str = "anon") -> List[Song]:
        """Return all songs in a scope-owned playlist ordered by playlist position."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT t.video_id, t.title, t.artist, t.duration, t.artwork_url, t.album
                FROM playlist_tracks t
                JOIN playlists p ON p.id = t.playlist_id
                WHERE t.playlist_id = ? AND p.owner = ?
                ORDER BY t.position ASC;
                """,
                (playlist_id, scope),
            ).fetchall()
            return [
                Song(
                    video_id=r["video_id"],
                    title=r["title"],
                    artist=r["artist"],
                    duration=r["duration"] or "",
                    artwork_url=r["artwork_url"] or "",
                    album=r["album"] or "",
                )
                for r in rows
            ]

    def get_playlist_track_rows(self, playlist_id: int, scope: str = "anon") -> List[Dict[str, Any]]:
        """Rich playlist rows (album + date added) for the playlist detail view."""
        with self._connection() as conn:
            rows = conn.execute(
                """
                SELECT t.video_id, t.title, t.artist, t.duration, t.artwork_url,
                       t.album, t.added_at, t.position
                FROM playlist_tracks t
                JOIN playlists p ON p.id = t.playlist_id
                WHERE t.playlist_id = ? AND p.owner = ?
                ORDER BY t.position ASC;
                """,
                (playlist_id, scope),
            ).fetchall()
            return [dict(r) for r in rows]

    def add_tracks_to_playlist(self, playlist_id: int, songs: List[Song], scope: str = "anon") -> int:
        """Append songs to a scope-owned playlist, preserving order and skipping duplicates."""
        if not songs:
            return 0
        with self._connection() as conn:
            owned = conn.execute(
                "SELECT 1 FROM playlists WHERE id = ? AND owner = ?;",
                (playlist_id, scope),
            ).fetchone()
            if owned is None:
                return 0
            max_pos_row = conn.execute(
                "SELECT COALESCE(MAX(position), -1) as max_pos FROM playlist_tracks WHERE playlist_id = ?;",
                (playlist_id,),
            ).fetchone()
            current_pos = max_pos_row["max_pos"] + 1

            existing_vids = {
                r["video_id"]
                for r in conn.execute(
                    "SELECT video_id FROM playlist_tracks WHERE playlist_id = ?;",
                    (playlist_id,),
                ).fetchall()
            }

            records = []
            for s in songs:
                if not s or not s.video_id or s.video_id in existing_vids:
                    continue
                existing_vids.add(s.video_id)
                records.append(
                    (
                        playlist_id,
                        s.video_id,
                        s.title,
                        s.artist,
                        s.duration or "",
                        s.artwork_url or "",
                        getattr(s, "album", "") or "",
                        current_pos,
                        time.time(),
                    )
                )
                current_pos += 1

            if records:
                conn.executemany(
                    """
                    INSERT INTO playlist_tracks
                    (playlist_id, video_id, title, artist, duration, artwork_url, album, position, added_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    records,
                )
                conn.commit()
        # Report how many actually landed — duplicates were skipped above so
        # the UI can tell "added" from "already in the playlist".
        return len(records)

    def remove_track_from_playlist(self, playlist_id: int, video_id: str, scope: str = "anon") -> None:
        """Remove a track from a scope-owned playlist and re-compact positions."""
        with self._connection() as conn:
            owned = conn.execute(
                "SELECT 1 FROM playlists WHERE id = ? AND owner = ?;",
                (playlist_id, scope),
            ).fetchone()
            if owned is None:
                return
            conn.execute(
                "DELETE FROM playlist_tracks WHERE playlist_id = ? AND video_id = ?;",
                (playlist_id, video_id),
            )
            rows = conn.execute(
                "SELECT rowid FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC;",
                (playlist_id,),
            ).fetchall()
            for idx, r in enumerate(rows):
                conn.execute(
                    "UPDATE playlist_tracks SET position = ? WHERE rowid = ?;",
                    (idx, r[0]),
                )
            conn.commit()

    def reorder_playlist_tracks(self, playlist_id: int, ordered_ids: List[str], scope: str = "anon") -> bool:
        """
        Persist a drag-and-drop custom order. `ordered_ids` is the full track
        list in its new order (unknown / missing ids keep their relative
        order at the end). Returns True when the playlist exists and is owned
        by `scope`.
        """
        if not ordered_ids:
            return False
        with self._connection() as conn:
            owned = conn.execute(
                "SELECT 1 FROM playlists WHERE id = ? AND owner = ?;",
                (playlist_id, scope),
            ).fetchone()
            if owned is None:
                return False
            rows = conn.execute(
                "SELECT video_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position ASC;",
                (playlist_id,),
            ).fetchall()
            current = [r[0] for r in rows]
            # Keep any track the client omitted at the end, in current order.
            wanted = [v for v in ordered_ids if v in set(current)]
            wanted += [v for v in current if v not in set(wanted)]
            if wanted == current:
                return True
            for idx, video_id in enumerate(wanted):
                conn.execute(
                    "UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND video_id = ?;",
                    (idx, playlist_id, video_id),
                )
            conn.commit()
            return True
    # --------------------------------------------------------------------- users
    def create_user(
        self,
        name: str,
        email: str,
        password_hash: Optional[str] = None,
        provider: str = "password",
        avatar: str = "",
    ) -> Optional[Dict[str, Any]]:
        """Create a user; returns the row dict or None when the email exists."""
        email = (email or "").strip().lower()
        with self._connection() as conn:
            existing = conn.execute(
                "SELECT id FROM users WHERE email = ?;", (email,)
            ).fetchone()
            if existing:
                return None
            cur = conn.execute(
                """
                INSERT INTO users (name, email, password_hash, provider, avatar, created_at)
                VALUES (?, ?, ?, ?, ?, ?);
                """,
                (name.strip(), email, password_hash, provider, avatar, time.time()),
            )
            conn.commit()
            return self.get_user(cur.lastrowid)

    def get_user(self, user_id: int) -> Optional[Dict[str, Any]]:
        with self._connection() as conn:
            row = conn.execute("SELECT * FROM users WHERE id = ?;", (user_id,)).fetchone()
            return dict(row) if row else None

    def get_user_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        email = (email or "").strip().lower()
        with self._connection() as conn:
            row = conn.execute("SELECT * FROM users WHERE email = ?;", (email,)).fetchone()
            return dict(row) if row else None

    def update_user(
        self,
        user_id: int,
        name: Optional[str] = None,
        avatar: Optional[str] = None,
        password_hash: Optional[str] = None,
        provider: Optional[str] = None,
    ) -> None:
        """Patch profile columns; None leaves a column unchanged."""
        sets: List[str] = []
        args: List[Any] = []
        for column, value in (
            ("name", name),
            ("avatar", avatar),
            ("password_hash", password_hash),
            ("provider", provider),
        ):
            if value is not None:
                sets.append(f"{column} = ?")
                args.append(value)
        if not sets:
            return
        args.append(user_id)
        with self._connection() as conn:
            conn.execute(f"UPDATE users SET {', '.join(sets)} WHERE id = ?;", args)
            conn.commit()

    def save_token(self, token: str, user_id: int) -> None:
        with self._connection() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO auth_tokens (token, user_id, created_at) VALUES (?, ?, ?);",
                (token, user_id, time.time()),
            )
            conn.commit()

    def user_id_for_token(self, token: str) -> Optional[int]:
        """Resolve a bearer token, enforcing the token TTL."""
        cutoff = time.time() - TOKEN_TTL_S
        with self._connection() as conn:
            row = conn.execute(
                "SELECT user_id, created_at FROM auth_tokens WHERE token = ?;", (token,)
            ).fetchone()
        if not row or row["created_at"] < cutoff:
            return None
        return int(row["user_id"])

    def revoke_token(self, token: str) -> None:
        """Best-effort server-side revocation (per instance on ephemeral hosts)."""
        with self._connection() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO revoked_tokens (token, revoked_at) VALUES (?, ?);",
                (token, time.time()),
            )
            conn.commit()

    def is_token_revoked(self, token: str) -> bool:
        with self._connection() as conn:
            row = conn.execute(
                "SELECT 1 FROM revoked_tokens WHERE token = ?;", (token,)
            ).fetchone()
        return row is not None

    def delete_token(self, token: str) -> None:
        with self._connection() as conn:
            conn.execute("DELETE FROM auth_tokens WHERE token = ?;", (token,))
            conn.commit()
