import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Capacitor } from "@capacitor/core";
import { api } from "../services/api";
import TopBar from "../components/TopBar";
import { initialsFor } from "../components/Sidebar";
import ConnectSettings from "../components/ConnectSettings";
import AmbientMixer from "../components/AmbientMixer";
import { useLibraryStore } from "../state/libraryStore";
import { useOfflineStore } from "../state/offlineStore";
import { usePlayerStore } from "../state/player";
import { useAuthStore } from "../state/authStore";
import { loadPref, savePref } from "../utils/device";
import {
  applyPalette,
  currentAccent,
  DEFAULT_ACCENT,
  DEFAULT_ACCENT_HOVER,
} from "../utils/theme";
import type { BillboardChart, BillboardPref, BillboardRegion } from "../types";
import { HUM_PROVIDERS } from "../services/humSearch";
import { getStreamQuality, setStreamQuality, type StreamQuality } from "../services/instances";

const BILLBOARD_KEY = "orca.billboard";

const PALETTES: {
  name: string;
  accent: string;
  hover: string;
  description: string;
}[] = [
  {
    name: "Dolphin Blue",
    accent: "#4d6bfe",
    hover: "#6e8bff",
    description: "The classic Orca look — deep-sea electric blue.",
  },
  {
    name: "Abyss Teal",
    accent: "#0fb9a9",
    hover: "#3fd6c8",
    description: "Cold bioluminescence from the ocean floor.",
  },
  {
    name: "Coral Reef",
    accent: "#ff5d5d",
    hover: "#ff8585",
    description: "Warm current of the reef, vivid and loud.",
  },
  {
    name: "Bioluminescent",
    accent: "#c15cff",
    hover: "#d686ff",
    description: "Midnight glow of plankton under moonlight.",
  },
  {
    name: "Golden Kelp",
    accent: "#f0a733",
    hover: "#ffc163",
    description: "Sunlit kelp forest in shallow water.",
  },
];

const CHARTS: { value: BillboardChart; label: string }[] = [
  { value: "hot100", label: "Hot 100" },
  { value: "viral", label: "Viral hits" },
  { value: "new", label: "New releases" },
];

const REGIONS: { value: BillboardRegion; label: string }[] = [
  { value: "global", label: "Global" },
  { value: "us", label: "United States" },
  { value: "uk", label: "United Kingdom" },
  { value: "vietnam", label: "Việt Nam" },
  { value: "korea", label: "Korea" },
  { value: "japan", label: "Japan" },
];

function readBillboardPref(): BillboardPref {
  const raw = loadPref(BILLBOARD_KEY, "");
  if (!raw) return { enabled: false, chart: "hot100", region: "global" };
  try {
    const parsed = JSON.parse(raw) as Partial<BillboardPref>;
    return {
      enabled: Boolean(parsed.enabled),
      chart: (parsed.chart as BillboardChart) ?? "hot100",
      region: (parsed.region as BillboardRegion) ?? "global",
    };
  } catch {
    return { enabled: false, chart: "hot100", region: "global" };
  }
}

/* Displayed even before /api/health answers, so the version is never blank. */
const APP_VERSION = "1.9.1";

export default function SettingsPage() {
  const [pref, setPref] = useState<BillboardPref>(readBillboardPref);
  const [version, setVersion] = useState("");
  const [privateSession, setPrivateSessionState] = useState(
    usePlayerStore.getState().privateSession,
  );
  const [quality, setQualityState] = useState<StreamQuality>(getStreamQuality());
  const navigate = useNavigate();
  const offlineBytes = useOfflineStore((s) => s.bytes);
  const offlineCount = useOfflineStore((s) => s.downloaded.size);
  const clearOffline = useOfflineStore((s) => s.clear);
  const isNative = (() => {
    try {
      return Capacitor.isNativePlatform();
    } catch {
      return false;
    }
  })();
  // Tracked in state so the active ring moves the instant a swatch is clicked
  // (applyPalette only touches CSS variables, which doesn't re-render).
  const [accent, setAccent] = useState(() => currentAccent());
  const loadLibrary = useLibraryStore((s) => s.loadLibrary);
  const notify = usePlayerStore((s) => s.notify);
  const user = useAuthStore((s) => s.user);
  const openAuth = useAuthStore((s) => s.openAuth);
  const signOut = useAuthStore((s) => s.signOut);

  useEffect(() => {
    api
      .health()
      .then((h) => setVersion(h.version))
      .catch(() => setVersion(""));
  }, []);

  const updatePref = (next: BillboardPref) => {
    setPref(next);
    savePref(BILLBOARD_KEY, JSON.stringify(next));
  };

  const clearHistory = async () => {
    try {
      await api.clearHistory();
      await loadLibrary();
      notify("Listening history cleared");
    } catch {
      notify("Could not clear history right now");
    }
  };

  const handleSignOut = async () => {
    await signOut();
    notify("Signed out");
  };

  return (
    <div className="page">
      <TopBar title="Settings" />
      <div className="page__hero" />
      <div className="page__body">
        <h1 className="page__greeting">Settings</h1>

        <section className="settings__section">
          <h2 className="settings__heading">Account</h2>
          {user ? (
            <div className="settings__account">
              {user.avatar ? (
                <img className="settings__account-avatar" src={user.avatar} alt="" />
              ) : (
                <span className="settings__account-avatar settings__account-avatar--text">
                  {initialsFor(user.name)}
                </span>
              )}
              <div className="settings__account-info">
                <span className="settings__account-name">{user.name}</span>
                <span className="settings__account-email">{user.email}</span>
                <span className="settings__account-provider">
                  {user.provider === "google" ? "Signed in with Google" : "Email account"}
                </span>
              </div>
              <button className="settings__ghostbtn" onClick={() => void handleSignOut()}>
                Sign out
              </button>
            </div>
          ) : (
            <div className="settings__account settings__account--guest">
              <div className="settings__account-info">
                <span className="settings__account-name">Browsing as guest</span>
                <span className="settings__account-email">
                  Favorites, history and playlists live in the shared guest
                  library on this Orca server. Sign in to keep yours private
                  to your account.
                </span>
              </div>
              <button
                className="settings__primarybtn"
                onClick={() => openAuth("signin")}
              >
                Sign in
              </button>
            </div>
          )}
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">Theme Palette</h2>
          <p className="settings__hint">
            Pick the accent glow Orca swims in — applied across the whole app instantly.
          </p>
          <div className="settings__palette">
            {PALETTES.map((p) => {
              const active = accent === p.accent.toLowerCase();
              return (
                <button
                  key={p.accent}
                  className={`settings__swatch${active ? " settings__swatch--active" : ""}`}
                  aria-pressed={active}
                  aria-label={`${p.name} accent`}
                  onClick={() => {
                    savePref("orca.accent", p.accent);
                    savePref("orca.accentHover", p.hover);
                    applyPalette(p.accent, p.hover);
                    setAccent(p.accent.toLowerCase());
                  }}
                >
                  <span
                    className="settings__swatch-dot"
                    style={{ background: p.accent }}
                    aria-hidden="true"
                  />
                  <span className="settings__swatch-name">{p.name}</span>
                  <span className="settings__swatch-desc">{p.description}</span>
                </button>
              );
            })}
          </div>
          {accent !== DEFAULT_ACCENT && (
            <button
              className="settings__ghostbtn settings__reset-accent"
              onClick={() => {
                savePref("orca.accent", DEFAULT_ACCENT);
                savePref("orca.accentHover", DEFAULT_ACCENT_HOVER);
                applyPalette(DEFAULT_ACCENT, DEFAULT_ACCENT_HOVER);
                setAccent(DEFAULT_ACCENT);
              }}
            >
              Reset to Dolphin Blue
            </button>
          )}
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">Billboard</h2>
          <p className="settings__hint">
            Show a Billboard chart shelf on Home, fetched from YouTube Music charts.
          </p>
          <label className="settings__row">
            <span>Show Billboard shelf</span>
            <input
              type="checkbox"
              checked={pref.enabled}
              onChange={(e) => updatePref({ ...pref, enabled: e.target.checked })}
            />
          </label>
          <label className="settings__row">
            <span>Chart</span>
            <select
              value={pref.chart}
              onChange={(e) => updatePref({ ...pref, chart: e.target.value as BillboardChart })}
            >
              {CHARTS.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <label className="settings__row">
            <span>Region</span>
            <select
              value={pref.region}
              onChange={(e) => updatePref({ ...pref, region: e.target.value as BillboardRegion })}
            >
              {REGIONS.map((r) => (
                <option key={r.value} value={r.value}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
        </section>

        <ConnectSettings />

        <AmbientMixer />

        <section className="settings__section">
          <h2 className="settings__heading">Playback</h2>
          <label className="settings__row">
            <div>
              Private session
              <div className="settings__hint">Pause history, Recap and Daylist tracking while on.</div>
            </div>
            <input
              type="checkbox"
              checked={privateSession}
              onChange={(e) => {
                setPrivateSessionState(e.target.checked);
                usePlayerStore.getState().setPrivateSession(e.target.checked);
              }}
            />
          </label>
          <label className="settings__row">
            <div>
              Audio quality
              <div className="settings__hint">
                Data Saver is automatic on slow/mobile connections; Low prefers the smallest usable stream.
              </div>
            </div>
            <select
              value={quality}
              onChange={(e) => {
                const q = e.target.value as StreamQuality;
                setQualityState(q);
                setStreamQuality(q);
              }}
            >
              <option value="low">Low (Data Saver)</option>
              <option value="normal">Normal</option>
              <option value="high">High</option>
            </select>
          </label>
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">Offline downloads</h2>
          <p className="settings__hint">
            {isNative
              ? "The Android app streams directly with its native player — downloads live in the browser app."
              : offlineCount === 0
                ? "Use a track’s ⋯ menu → “Download for offline” to cache it for offline playback."
                : `${offlineCount} ${offlineCount === 1 ? "track" : "tracks"} downloaded for offline playback.`}
            {offlineBytes > 0 && ` (${(offlineBytes / (1024 * 1024)).toFixed(1)} MB)`}
          </p>
          {offlineCount > 0 && (
            <div className="settings__actions">
              <button
                className="settings__danger"
                onClick={() =>
                  void clearOffline().then(() => notify("Offline downloads cleared"))
                }
              >
                Remove all downloads
              </button>
            </div>
          )}
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">More</h2>
          <div className="settings__actions">
            <button className="settings__ghostbtn" onClick={() => navigate("/recap")}>
              Orca Recap — top tracks &amp; artists
            </button>
            <button className="settings__ghostbtn" onClick={() => navigate("/car")}>
              Car mode (oversized controls)
            </button>
          </div>
          <p className="settings__hint">
            <strong>Hum / Sound search</strong> is coming soon — pick a recognition provider to
            plug in:
          </p>
          <ul className="settings__humlist">
            {HUM_PROVIDERS.map((p) => (
              <li key={p.id}>
                <strong>{p.name}</strong> — {p.description}{" "}
                <a href={p.keyUrl} target="_blank" rel="noreferrer">
                  get a key
                </a>
              </li>
            ))}
          </ul>
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">Data &amp; History</h2>
          <p className="settings__hint">
            Clearing history only removes recently played — favorites and playlists stay.
          </p>
          <div className="settings__actions">
            <button className="settings__danger" onClick={() => void clearHistory()}>
              Clear listening history
            </button>
          </div>
        </section>

        <section className="settings__section">
          <h2 className="settings__heading">Updates</h2>
          <p className="settings__hint">
            {version ? `Orca ver ${version}.` : `Orca ver ${APP_VERSION}.`}
          </p>
        </section>

        <section className="settings__section settings__section--about">
          <h2 className="settings__heading">About &amp; Credits</h2>
          <p className="settings__hint">Orca — a deep, floating ocean of music.</p>
          <div className="settings__credit-card">
            <span className="settings__credit-avatar" aria-hidden="true">
              NKN
            </span>
            <span className="settings__credit-info">
              <span className="settings__credit-name">Nguyễn Khôi Nguyên</span>
              <span className="settings__credit-role">Coding / Developer</span>
              <span className="settings__credit-sub">Creator of Orca</span>
            </span>
          </div>
        </section>
      </div>
    </div>
  );
}
