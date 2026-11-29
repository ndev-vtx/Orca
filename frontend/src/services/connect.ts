/*
 * connect.ts — Orca Connect (cross-device sync) + Jam Room / Blend (v1.6.0).
 *
 * Transport: short-interval HTTP polling against /api/connect/{room}.
 * The server is a per-instance in-memory rendezvous — rooms sync perfectly
 * on self-hosted deployments and best-effort on serverless hosts (each
 * function instance holds its own rooms). Deliberately honest about that in
 * the Settings UI.
 *
 * Room model: every client publishes its own state blob and receives every
 * other client's blob. The most recently updated client is the "master";
 * followers (opt-in, "Sync to this device") apply its playback state when
 * it changes — track, play/pause, seek drift > 4s, volume.
 */
import { api } from "./api";
import { usePlayerStore } from "../state/player";
import type { ConnectClientDto, SongDto } from "../types";

const ROOM_KEY = "orca.connect.room";
const CLIENT_KEY = "orca.connect.client";
const FOLLOW_KEY = "orca.connect.follow";
const DEVICE_KEY = "orca.connect.device";
export const POLL_MS = 2500;
const SEEK_DRIFT_MS = 4000;

const ROOM_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newRoomCode(): string {
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)];
  }
  return code;
}

function clientId(): string {
  let id = localStorage.getItem(CLIENT_KEY);
  if (!id) {
    id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem(CLIENT_KEY, id);
  }
  return id;
}

export function deviceName(): string {
  const saved = localStorage.getItem(DEVICE_KEY);
  if (saved) return saved;
  const ua = navigator.userAgent;
  const name = /Android/.test(ua)
    ? "Android device"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iPhone"
      : /Mac/.test(ua)
        ? "Mac"
        : /Windows/.test(ua)
          ? "Windows PC"
          : "Browser";
  return name;
}

export function setDeviceName(name: string): void {
  localStorage.setItem(DEVICE_KEY, name.slice(0, 40));
}

export function getRoom(): string | null {
  return localStorage.getItem(ROOM_KEY);
}

export function setRoom(room: string | null): void {
  if (room) localStorage.setItem(ROOM_KEY, room);
  else localStorage.removeItem(ROOM_KEY);
}

export function getFollow(): boolean {
  return localStorage.getItem(FOLLOW_KEY) === "1";
}

export function setFollow(on: boolean): void {
  localStorage.setItem(FOLLOW_KEY, on ? "1" : "0");
}

/* ------------------------------------------------------------------ engine */

interface ConnectListener {
  (clients: ConnectClientDto[]): void;
}

let pollTimer: number | null = null;
let listeners: ConnectListener[] = [];
let lastAppliedRemoteAt = 0;
let applyingRemote = false;

export function onRoomUpdate(listener: ConnectListener): () => void {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
}

function notifyListeners(clients: ConnectClientDto[]): void {
  for (const listener of listeners) {
    try {
      listener(clients);
    } catch {
      /* a broken listener never breaks polling */
    }
  }
}

/** The payload this device currently publishes to the room. */
function ownPayload(): Record<string, unknown> {
  const st = usePlayerStore.getState();
  return {
    device: deviceName(),
    videoId: st.current?.videoId ?? "",
    title: st.current?.title ?? "",
    artist: st.current?.artist ?? "",
    artworkUrl: st.current?.artworkUrl ?? "",
    positionMs: Math.round(st.positionMs),
    durationMs: Math.round(st.durationMs),
    playing: st.playing,
    volume: st.muted ? 0 : st.volume,
  };
}

function applyRemote(client: ConnectClientDto): void {
  const payload = client.payload;
  if (typeof payload.videoId !== "string") return;
  const st = usePlayerStore.getState();
  const videoId = payload.videoId;
  applyingRemote = true;
  try {
    const sameTrack = st.current?.videoId === videoId;
    const positionMs = Number(payload.positionMs) || 0;
    const playing = payload.playing === true;
    const volume = typeof payload.volume === "number" ? payload.volume : null;

    if (!sameTrack && videoId) {
      const song: SongDto | null =
        (typeof payload.title === "string" && payload.title
          ? {
              videoId,
              title: payload.title,
              artist: typeof payload.artist === "string" ? payload.artist : "",
              duration: "",
              artworkUrl: typeof payload.artworkUrl === "string" ? payload.artworkUrl : "",
              type: "song",
            }
          : null);
      if (song) {
        st.play([song], 0, `connect:${client.clientId}`, positionMs);
        /* Track switches always land playing — matching a paused master is
           handled by the play/pause branch on the next tick. */
      }
      return;
    }
    if (!sameTrack) return;

    if (Math.abs(st.positionMs - positionMs) > SEEK_DRIFT_MS) {
      st.seek(positionMs);
    }
    if (playing !== st.playing) {
      st.toggle();
    }
    if (volume !== null) st.setVolume(Math.round(volume));
  } finally {
    applyingRemote = false;
  }
}

async function tick(): Promise<void> {
  const room = getRoom();
  if (!room) return;
  try {
    const res = await api.connectPublish(room, clientId(), ownPayload());
    notifyListeners(res.clients);
    if (!getFollow()) return;
    // Master = the most recently updated *other* client.
    const others = res.clients
      .filter((c) => c.clientId !== clientId())
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const master = others[0];
    if (!master || master.updatedAt <= lastAppliedRemoteAt) return;
    lastAppliedRemoteAt = master.updatedAt;
    applyRemote(master);
  } catch {
    /* room unreachable (serverless instance rollover) — keep polling */
  }
}

export function startConnect(): void {
  if (pollTimer !== null) return;
  if (!getRoom()) return;
  lastAppliedRemoteAt = 0;
  void tick();
  pollTimer = window.setInterval(() => void tick(), POLL_MS);
}

export function stopConnect(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

export async function joinRoom(code: string): Promise<string> {
  const room = code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{3,32}$/.test(room)) throw new Error("Room codes are 3-32 letters/numbers");
  setRoom(room);
  lastAppliedRemoteAt = 0;
  startConnect();
  await tick().catch(() => undefined);
  return room;
}

export async function createRoom(): Promise<string> {
  return joinRoom(newRoomCode());
}

export async function leaveRoom(): Promise<void> {
  const room = getRoom();
  stopConnect();
  setRoom(null);
  if (room) await api.connectLeave(room, clientId()).catch(() => undefined);
}

/* ------------------------------------------------------- Jam Room / Blend */

export interface BlendResult {
  match: number; // 0-100 taste match
  tracks: SongDto[];
  participants: { clientId: string; device: string; trackCount: number }[];
}

/**
 * Jam Room blend: every participant publishes its top tracks (from Recap
 * stats) as full SongDtos; the blend pools them ordered by how many
 * participants share each track, and the taste match is the Jaccard
 * overlap of the first two participants' track id sets.
 */
export async function blendRoom(room: string, myName: string): Promise<BlendResult> {
  const stats = await api.stats(15);
  const mine = stats.topTracks.map((t) => ({
    videoId: t.videoId,
    title: t.title,
    artist: t.artist,
    duration: t.duration,
    artworkUrl: t.artworkUrl,
    type: "song",
  }));
  const res = await api.connectPublish(room, clientId(), {
    device: myName,
    kind: "blend",
    blendName: myName,
    topTracks: mine,
  });
  const others = res.clients.filter((c) => c.clientId !== clientId());
  const participants: BlendResult["participants"] = [
    { clientId: clientId(), device: myName, trackCount: mine.length },
    ...others.map((c) => ({
      clientId: c.clientId,
      device: typeof c.payload.device === "string" ? c.payload.device : c.clientId,
      trackCount: Array.isArray(c.payload.topTracks) ? c.payload.topTracks.length : 0,
    })),
  ];

  // Pool tracks; count in how many participants' lists each appears.
  const score = new Map<string, { song: SongDto; count: number }>();
  const idSets: Set<string>[] = [new Set(mine.map((t) => t.videoId))];
  for (const client of others) {
    const tracks = Array.isArray(client.payload.topTracks) ? client.payload.topTracks : [];
    const ids = new Set<string>();
    for (const raw of tracks) {
      const t = raw as Partial<SongDto>;
      if (!t || typeof t.videoId !== "string" || !t.videoId) continue;
      ids.add(t.videoId);
      const hit = score.get(t.videoId);
      if (hit) hit.count += 1;
      else
        score.set(t.videoId, {
          song: {
            videoId: t.videoId,
            title: t.title ?? t.videoId,
            artist: t.artist ?? "",
            duration: t.duration ?? "",
            artworkUrl: t.artworkUrl ?? "",
            type: "song",
          },
          count: 1,
        });
    }
    if (ids.size > 0) idSets.push(ids);
  }

  let match = 0;
  if (idSets.length >= 2) {
    const a = idSets[0]!;
    const b = idSets[1]!;
    const union = new Set([...a, ...b]);
    let shared = 0;
    for (const id of a) if (b.has(id)) shared += 1;
    match = union.size === 0 ? 0 : Math.round((shared / union.size) * 100);
  }

  const tracks = [...score.values()]
    .sort((x, y) => y.count - x.count)
    .map((v) => v.song);
  return { match, tracks, participants };
}

/** Called from the player store when local state changes, to push fast. */
export function isFollowing(): boolean {
  return getFollow();
}

export { applyingRemote as isApplyingRemote };
