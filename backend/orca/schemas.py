"""
schemas.py
Wire shapes for the Orca backend API. Deliberately mirrors the field names the
legacy desktop panel already serialized (`videoId`, `title`, `artist`, ...) so
the web and any future clients speak one contract.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from pydantic import BaseModel, Field


class SongDto(BaseModel):
    """One playable track, exactly `Song.to_dict()` plus camelCase aliases."""

    video_id: str = Field(alias="videoId")
    title: str
    artist: str = ""
    duration: str = ""
    artwork_url: str = Field(default="", alias="artworkUrl")
    album: str = ""
    stream_url: Optional[str] = Field(default=None, alias="streamUrl")
    type: str = "song"

    model_config = {"populate_by_name": True}


class PlaylistTrackDto(SongDto):
    """A track inside a playlist: adds the date it was added for the table."""

    added_at: str = Field(default="", alias="addedAt")


class TrackOrderRequest(BaseModel):
    """Body for the playlist drag-and-drop reorder endpoint."""

    order: List[str] = Field(default_factory=list)


class ResolveRequest(BaseModel):
    video_id: str = Field(alias="videoId", min_length=1)
    model_config = {"populate_by_name": True}


class ResolveResponse(BaseModel):
    url: str
    format: str = "audio/mp4"
    error: str = ""
    permanent: bool = False
    trail: List[str] = []


class ResolveProxyResponse(BaseModel):
    proxy_url: str = Field(alias="proxyUrl")
    format: str = "audio/mp4"
    error: str = ""
    model_config = {"populate_by_name": True}


class NowPlayingRequest(BaseModel):
    """Client event fired once when a track actually starts playing."""

    song: SongDto
    context: str = "manual"


class BroadcastResponse(BaseModel):
    ok: bool = True
    # For playlist track adds: how many tracks actually landed (duplicates
    # are skipped server-side so the UI can say "already in the playlist").
    added: int = 0


class PlaylistSummary(BaseModel):
    id: int
    name: str
    source_type: str = Field(alias="sourceType")
    source_url: str = Field(default="", alias="sourceUrl")
    created_at: str = Field(default="", alias="createdAt")
    track_count: int = Field(default=0, alias="trackCount")
    folder: str = ""
    pinned: bool = False
    model_config = {"populate_by_name": True}


class PlaylistDetail(PlaylistSummary):
    tracks: List[PlaylistTrackDto] = []


class CreatePlaylistRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    source_type: str = Field(default="custom", alias="sourceType")
    source_url: str = Field(default="", alias="sourceUrl")
    model_config = {"populate_by_name": True}


class RenamePlaylistRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class PlaylistSettingsRequest(BaseModel):
    """Folder assignment / pin toggles; None leaves a field unchanged."""

    folder: Optional[str] = None
    pinned: Optional[bool] = None


class AddTracksRequest(BaseModel):
    songs: List[SongDto]


class FavoriteStatusResponse(BaseModel):
    video_id: str = Field(alias="videoId")
    is_favorite: bool = Field(alias="isFavorite")
    model_config = {"populate_by_name": True}


class FavoritesResponse(BaseModel):
    favorites: List[SongDto]
    ids: List[str]


class HistoryResponse(BaseModel):
    history: List[SongDto]


class ImportRequest(BaseModel):
    url: str = Field(min_length=1)


class ImportResponse(BaseModel):
    ok: bool
    name: str = ""
    playlist_id: Optional[int] = Field(default=None, alias="playlistId")
    tracks: List[SongDto] = []
    error: str = ""
    model_config = {"populate_by_name": True}


class ExportRequest(BaseModel):
    song: SongDto
    dest: Optional[str] = None


class ExportResponse(BaseModel):
    ok: bool
    path: str = ""
    error: str = ""


class HomeSection(BaseModel):
    title: str
    tracks: List[SongDto]


class HomeResponse(BaseModel):
    sections: List[HomeSection]


class LyricsResponse(BaseModel):
    video_id: str = Field(alias="videoId")
    synced: Optional[str] = None
    plain: Optional[str] = None
    parsed: List[dict] = []
    error: str = ""
    model_config = {"populate_by_name": True}


class HealthResponse(BaseModel):
    status: str = "ok"
    app: str
    version: str
    ytdlp: str
    ytldp_age_days: Optional[int] = Field(default=None, alias="ytDlpAgeDays")
    model_config = {"populate_by_name": True}


class DoctorResponse(BaseModel):
    lines: List[str]


class UserDto(BaseModel):
    id: int
    name: str
    email: str
    avatar: str = ""
    provider: str = "password"


class AuthResponse(BaseModel):
    token: str
    user: UserDto


class SignupRequest(BaseModel):
    name: str = Field(min_length=1)
    email: str = Field(min_length=3)
    password: str = Field(min_length=1)
    confirm: str = Field(default="", alias="confirmPassword")
    agreed: bool = False
    model_config = {"populate_by_name": True}


class LoginRequest(BaseModel):
    email: str
    password: str


class GoogleAuthRequest(BaseModel):
    credential: str


class AuthProvidersResponse(BaseModel):
    google: bool = False
    client_id: str = Field(default="", alias="clientId")
    model_config = {"populate_by_name": True}


# ------------------------------------------------------------------ v1.6.0:
# Recap / Top Tracks, and the polling-based Orca Connect + Jam Room sync.


class TopTrackDto(BaseModel):
    video_id: str = Field(alias="videoId")
    title: str
    artist: str
    duration: str = ""
    artwork_url: str = Field(default="", alias="artworkUrl")
    plays: int = 0
    model_config = {"populate_by_name": True}


class ArtistStatDto(BaseModel):
    name: str
    plays: int = 0
    artwork_url: str = Field(default="", alias="artworkUrl")
    model_config = {"populate_by_name": True}


class StatsResponse(BaseModel):
    top_tracks: List[TopTrackDto] = Field(default=[], alias="topTracks")
    top_artists: List[ArtistStatDto] = Field(default=[], alias="topArtists")
    total_plays: int = Field(default=0, alias="totalPlays")
    model_config = {"populate_by_name": True}


class ConnectStateRequest(BaseModel):
    """
    One client's room state. The payload is intentionally open (playback
    position, queue, jam top-tracks, device name, ...) — the server is a
    dumb rendezvous store, clients interpret each other's payloads.
    """

    client_id: str = Field(min_length=1, max_length=80, alias="clientId")
    payload: Dict[str, Any]
    model_config = {"populate_by_name": True}


class ConnectClientDto(BaseModel):
    client_id: str = Field(alias="clientId")
    updated_at: float = Field(alias="updatedAt")
    payload: Dict[str, Any]
    model_config = {"populate_by_name": True}


class ConnectRoomResponse(BaseModel):
    room: str
    server_time: float = Field(alias="serverTime")
    clients: List[ConnectClientDto] = []
    model_config = {"populate_by_name": True}
