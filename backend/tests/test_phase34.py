"""v1.6.0 backend: playlist folders/pins, recap stats, Orca Connect rooms."""

from __future__ import annotations

import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from orca.models import Song
from orca.server import create_app
from orca.storage import OrcaStorage


def _client() -> TestClient:
    return TestClient(create_app())


def _song(vid: str, artist: str = "Tester") -> Song:
    return Song(video_id=vid, title=f"Track {vid}", artist=artist, duration="3:00")


# ------------------------------------------------------------- folders & pins


def test_playlist_folder_and_pin_roundtrip() -> None:
    with tempfile.TemporaryDirectory() as tmp_dir:
        storage = OrcaStorage(Path(tmp_dir) / "t.db")
        pid = storage.create_playlist("Chill", scope="anon")
        assert storage.set_playlist_folder(pid, "Deep cuts", scope="anon") is True
        assert storage.set_playlist_pinned(pid, True, scope="anon") == "ok"
        row = storage.get_playlist(pid, scope="anon")
        assert row["folder"] == "Deep cuts"
        assert bool(row["pinned"]) is True
        # Unpin + clear folder.
        assert storage.set_playlist_pinned(pid, False, scope="anon") == "ok"
        assert storage.set_playlist_folder(pid, "", scope="anon") is True
        row = storage.get_playlist(pid, scope="anon")
        assert row["folder"] == "" and not row["pinned"]


def test_pin_cap_is_four_per_scope() -> None:
    with tempfile.TemporaryDirectory() as tmp_dir:
        storage = OrcaStorage(Path(tmp_dir) / "t.db")
        ids = [storage.create_playlist(f"List {i}", scope="anon") for i in range(5)]
        for pid in ids[:4]:
            assert storage.set_playlist_pinned(pid, True, scope="anon") == "ok"
        # The 5th pin must be refused while 4 are pinned.
        assert storage.set_playlist_pinned(ids[4], True, scope="anon") == "limit"
        # Unpinning one frees a slot.
        assert storage.set_playlist_pinned(ids[0], False, scope="anon") == "ok"
        assert storage.set_playlist_pinned(ids[4], True, scope="anon") == "ok"
        # Caps are per-scope.
        other = storage.create_playlist("Other scope", scope="user:7")
        assert storage.set_playlist_pinned(other, True, scope="user:7") == "ok"


def test_playlist_settings_endpoint() -> None:
    client = _client()
    pid = client.post(
        "/api/library/playlists",
        json={"name": "Workout", "sourceType": "custom"},
        headers={"X-Orca-Guest": "guest:stat"},
    ).json()["id"]
    res = client.patch(
        f"/api/library/playlists/{pid}/settings",
        json={"folder": "Gym", "pinned": True},
        headers={"X-Orca-Guest": "guest:stat"},
    )
    assert res.status_code == 200
    summaries = client.get(
        "/api/library/playlists", headers={"X-Orca-Guest": "guest:stat"}
    ).json()
    assert summaries[0]["folder"] == "Gym"
    assert summaries[0]["pinned"] is True
    # Fill the pin cap, then expect 409.
    for _ in range(3):
        extra = client.post(
            "/api/library/playlists",
            json={"name": "More", "sourceType": "custom"},
            headers={"X-Orca-Guest": "guest:stat"},
        ).json()["id"]
        client.patch(
            f"/api/library/playlists/{extra}/settings",
            json={"pinned": True},
            headers={"X-Orca-Guest": "guest:stat"},
        )
    fifth = client.post(
        "/api/library/playlists",
        json={"name": "Fifth", "sourceType": "custom"},
        headers={"X-Orca-Guest": "guest:stat"},
    ).json()["id"]
    conflict = client.patch(
        f"/api/library/playlists/{fifth}/settings",
        json={"pinned": True},
        headers={"X-Orca-Guest": "guest:stat"},
    )
    assert conflict.status_code == 409


# --------------------------------------------------------------------- stats


def test_stats_endpoint_counts_plays() -> None:
    client = _client()
    guest = {"X-Orca-Guest": "guest:recap"}
    client.post("/api/now-playing", json={"song": {"videoId": "a1", "title": "Alpha", "artist": "One"}, "context": "t"}, headers=guest)
    client.post("/api/now-playing", json={"song": {"videoId": "a1", "title": "Alpha", "artist": "One"}, "context": "t"}, headers=guest)
    client.post("/api/now-playing", json={"song": {"videoId": "b2", "title": "Beta", "artist": "Two"}, "context": "t"}, headers=guest)
    stats = client.get("/api/library/stats", headers=guest).json()
    assert stats["totalPlays"] == 3
    assert stats["topTracks"][0]["videoId"] == "a1"
    assert stats["topTracks"][0]["plays"] == 2
    assert stats["topArtists"][0]["name"] == "One"
    assert stats["topArtists"][0]["plays"] == 2


def test_storage_stats_scoped() -> None:
    with tempfile.TemporaryDirectory() as tmp_dir:
        storage = OrcaStorage(Path(tmp_dir) / "t.db")
        storage.record_history(_song("x1", "A"), scope="anon")
        storage.record_history(_song("x1", "A"), scope="anon")
        storage.record_history(_song("x2", "B"), scope="user:1")
        assert storage.get_stats(scope="anon")["total_plays"] == 2
        assert storage.get_stats(scope="user:1")["top_artists"][0]["artist"] == "B"


# ------------------------------------------------------------------- connect


def test_connect_room_publish_and_poll() -> None:
    client = _client()
    res = client.post(
        "/api/connect/test-room-1",
        json={"clientId": "phone", "payload": {"videoId": "abc", "playing": True}},
    )
    assert res.status_code == 200
    room = res.json()
    assert room["room"] == "test-room-1"
    assert room["clients"][0]["payload"]["videoId"] == "abc"

    res = client.post(
        "/api/connect/test-room-1",
        json={"clientId": "laptop", "payload": {"videoId": "def", "playing": False}},
    )
    room = res.json()
    assert {c["clientId"] for c in room["clients"]} == {"phone", "laptop"}

    # Second publish from the same client replaces its state (no duplicates).
    client.post(
        "/api/connect/test-room-1",
        json={"clientId": "phone", "payload": {"videoId": "xyz", "playing": True}},
    )
    room = client.get("/api/connect/test-room-1").json()
    phone = [c for c in room["clients"] if c["clientId"] == "phone"][0]
    assert phone["payload"]["videoId"] == "xyz"
    assert len(room["clients"]) == 2

    # Leaving removes only that client.
    client.delete("/api/connect/test-room-1?client_id=phone")
    room = client.get("/api/connect/test-room-1").json()
    assert {c["clientId"] for c in room["clients"]} == {"laptop"}


def test_connect_room_rejects_bad_codes() -> None:
    client = _client()
    assert client.post("/api/connect/ab", json={"clientId": "x", "payload": {}}).status_code == 400
    assert client.post("/api/connect/bad room", json={"clientId": "x", "payload": {}}).status_code in (400, 404)
    assert client.get("/api/connect/ab").status_code == 400
