/*
 * ConnectSettings — Orca Connect + Jam Room / Blend UI (v1.6.0).
 *
 * Orca Connect: join a room with a code; other devices in the room see this
 * device's playback, and this device follows theirs when "Sync to this
 * device" is on. Polling-based — rooms sync perfectly on self-hosted
 * deployments, best-effort on serverless hosts (each instance keeps its own
 * rooms in memory).
 *
 * Jam Room / Blend: everyone in the room publishes their top tracks; the
 * blend pools them and shows a taste-match percentage, then lands in a
 * shared playlist.
 */
import { useEffect, useState } from "react";
import {
  blendRoom,
  createRoom,
  deviceName,
  getFollow,
  getRoom,
  joinRoom,
  leaveRoom,
  onRoomUpdate,
  setDeviceName,
  setFollow,
  type BlendResult,
} from "../services/connect";
import { useLibraryStore } from "../state/libraryStore";
import { usePlayerStore } from "../state/player";
import type { ConnectClientDto } from "../types";

export default function ConnectSettings() {
  const notify = usePlayerStore((s) => s.notify);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);
  const addTracksToPlaylist = useLibraryStore((s) => s.addTracksToPlaylist);
  const [room, setRoom] = useState<string | null>(getRoom());
  const [follow, setFollowState] = useState<boolean>(getFollow());
  const [device, setDevice] = useState<string>(deviceName());
  const [clients, setClients] = useState<ConnectClientDto[]>([]);
  const [codeInput, setCodeInput] = useState("");
  const [blend, setBlend] = useState<BlendResult | null>(null);
  const [blendBusy, setBlendBusy] = useState(false);

  useEffect(() => {
    return onRoomUpdate(setClients);
  }, []);

  const joined = room !== null;

  const doCreate = async () => {
    try {
      const code = await createRoom();
      setRoom(code);
      notify(`Connect room ${code} created — enter the code on your other devices`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not create a room");
    }
  };

  const doJoin = async () => {
    try {
      const code = await joinRoom(codeInput);
      setRoom(code);
      setClients([]);
      notify(`Joined room ${code}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not join the room");
    }
  };

  const doLeave = async () => {
    await leaveRoom();
    setRoom(null);
    setClients([]);
    setBlend(null);
    notify("Left the Connect room");
  };

  const doBlend = async () => {
    if (!room) return;
    setBlendBusy(true);
    try {
      const result = await blendRoom(room, deviceName());
      setBlend(result);
      notify(
        result.participants.length < 2
          ? "Waiting for another device to share its top tracks in this room"
          : `Taste match: ${result.match}%`,
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : "Blend failed");
    } finally {
      setBlendBusy(false);
    }
  };

  const doCreateBlendPlaylist = async () => {
    if (!blend || blend.tracks.length === 0) return;
    try {
      const names = blend.participants.map((p) => p.device).slice(0, 2);
      const created = await createPlaylist(`Blend · ${names.join(" × ")}`.slice(0, 190));
      await addTracksToPlaylist(created.id, blend.tracks);
      notify(`Blend playlist created with ${blend.tracks.length} tracks`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not create the blend playlist");
    }
  };

  return (
    <section className="settings__section">
      <h2 className="settings__heading">Orca Connect</h2>
      <p className="settings__hint">
        Sync playback, queue position and volume across your devices. Rooms work best when Orca is
        self-hosted; on serverless deployments they sync best-effort.
      </p>

      {!joined ? (
        <div className="connect__join">
          <button className="settings__primarybtn" onClick={() => void doCreate()}>
            Create a room
          </button>
          <span className="connect__or">or</span>
          <input
            className="connect__code"
            placeholder="ROOM CODE"
            maxLength={32}
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && codeInput.trim()) void doJoin();
            }}
            aria-label="Room code"
          />
          <button
            className="settings__ghostbtn"
            disabled={!codeInput.trim()}
            onClick={() => void doJoin()}
          >
            Join
          </button>
        </div>
      ) : (
        <>
          <div className="connect__room">
            <span className="connect__roomcode">{room}</span>
            <span className="connect__roomlabel">room code</span>
            <button className="settings__danger" onClick={() => void doLeave()}>
              Leave room
            </button>
          </div>

          <label className="settings__row">
            <span>Sync to this device (follow the newest device)</span>
            <input
              type="checkbox"
              checked={follow}
              onChange={(e) => {
                setFollow(e.target.checked);
                setFollowState(e.target.checked);
              }}
            />
          </label>

          <label className="settings__row">
            <span>This device's name</span>
            <input
              className="connect__devicename"
              value={device}
              maxLength={40}
              onChange={(e) => {
                setDeviceName(e.target.value);
                setDevice(e.target.value);
              }}
              aria-label="Device name"
            />
          </label>

          <div className="connect__devices">
            {clients.length === 0 ? (
              <p className="settings__hint">Waiting for other devices…</p>
            ) : (
              clients.map((c) => (
                <p key={c.clientId} className="connect__device">
                  <span>{typeof c.payload.device === "string" ? c.payload.device : c.clientId}</span>
                  <span className="connect__device-track">
                    {typeof c.payload.title === "string" && c.payload.title ? c.payload.title : "idle"}
                  </span>
                </p>
              ))
            )}
          </div>

          <div className="connect__jam">
            <h3 className="settings__subheading">Jam Room &amp; Blend</h3>
            <p className="settings__hint">
              Everyone in the room shares their top tracks — Orca pools them into a blend playlist
              with a taste-match score.
            </p>
            <div className="settings__actions">
              <button className="settings__ghostbtn" disabled={blendBusy} onClick={() => void doBlend()}>
                {blendBusy ? "Blending…" : "Make a blend"}
              </button>
              {blend && blend.tracks.length > 0 && (
                <button className="settings__primarybtn" onClick={() => void doCreateBlendPlaylist()}>
                  Save blend as playlist ({blend.tracks.length})
                </button>
              )}
            </div>
            {blend && (
              <p className="settings__hint">
                {blend.participants.length < 2
                  ? "Need a second device in the room to compute a taste match."
                  : `Taste match with ${blend.participants[1]?.device ?? "the other device"}: ${blend.match}% · ${blend.tracks.length} pooled tracks.`}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
