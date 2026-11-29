/*
 * RecapPage — Orca Recap / Top Tracks (v1.6.0).
 * Play counts come from listening history (server aggregates per scope);
 * signed-in users see their own recap, guests see this browser's recap.
 */
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import TopBar from "../components/TopBar";
import { api } from "../services/api";
import type { StatsResponse } from "../types";
import { usePlayerStore } from "../state/player";
import { SparklesIcon } from "../components/Icons";

function toSong(t: StatsResponse["topTracks"][number]) {
  return {
    videoId: t.videoId,
    title: t.title,
    artist: t.artist,
    duration: t.duration,
    artworkUrl: t.artworkUrl,
    type: "song",
  };
}

export default function RecapPage() {
  const navigate = useNavigate();
  const play = usePlayerStore((s) => s.play);
  const notify = usePlayerStore((s) => s.notify);
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api
      .stats(15)
      .then((res) => {
        if (live) setStats(res);
      })
      .catch((err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : "Could not load your recap");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, []);

  const top = stats?.topTracks ?? [];
  const artists = stats?.topArtists ?? [];

  return (
    <div className="page">
      <TopBar title="Orca Recap" />
      <div className="page__hero" />
      <div className="page__body">
        <h1 className="page__greeting">Orca Recap</h1>
        <p className="page__note">
          Your most-played tracks and artists, counted from listening history
          {stats ? ` — ${stats.totalPlays} total ${stats.totalPlays === 1 ? "play" : "plays"}.` : "."}
        </p>

        {loading && (
          <div className="recap__grid" aria-hidden="true">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="skeleton skeleton--card" style={{ width: 180 }} />
            ))}
          </div>
        )}
        {error && <p className="page__error">{error}</p>}
        {!loading && !error && top.length === 0 && (
          <p className="page__note">
            Nothing counted yet — play a few tracks and your recap will surface here.
          </p>
        )}

        {!loading && top.length > 0 && (
          <>
            <section className="section">
              <div className="section__head">
                <h2 className="section__title">Top Tracks</h2>
                <button
                  className="settings__ghostbtn"
                  onClick={() => {
                    play(top.map(toSong), 0, "recap:top");
                    notify("Playing your top tracks");
                  }}
                >
                  Play recap
                </button>
              </div>
              <div className="recap__grid">
                {top.map((t, i) => (
                  <div
                    key={`${t.videoId}-${i}`}
                    className="card"
                    role="button"
                    tabIndex={0}
                    onClick={() => play(top.map(toSong), i, "recap:top")}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") navigate(`/track/${encodeURIComponent(t.videoId)}`);
                    }}
                    onDoubleClick={() => navigate(`/track/${encodeURIComponent(t.videoId)}`)}
                    title={`Open ${t.title}`}
                  >
                    <div className="card__art">
                      {t.artworkUrl ? (
                        <img src={t.artworkUrl} alt="" loading="lazy" />
                      ) : (
                        <span className="quickcard__fallback">{t.title.charAt(0).toUpperCase()}</span>
                      )}
                      <span className="recap__rank">#{i + 1}</span>
                    </div>
                    <div className="card__meta">
                      <span className="card__title">{t.title}</span>
                      <span className="card__sub">
                        {t.artist} · {t.plays} {t.plays === 1 ? "play" : "plays"}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            {artists.length > 0 && (
              <section className="section">
                <div className="section__head">
                  <h2 className="section__title">Top Artists</h2>
                </div>
                <div className="recap__artists">
                  {artists.map((a, i) => (
                    <button
                      key={`${a.name}-${i}`}
                      className="recap__artist"
                      onClick={() => navigate(`/search?q=${encodeURIComponent(a.name)}`)}
                      title={`Search ${a.name}`}
                    >
                      {a.artworkUrl ? (
                        <img className="recap__artist-art" src={a.artworkUrl} alt="" loading="lazy" />
                      ) : (
                        <span className="recap__artist-art recap__artist-art--fallback">
                          {a.name.charAt(0).toUpperCase()}
                        </span>
                      )}
                      <span className="recap__artist-name">{a.name}</span>
                      <span className="recap__artist-plays">
                        {a.plays} {a.plays === 1 ? "play" : "plays"}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            )}

            <section className="section">
              <p className="page__note recap__hint">
                <SparklesIcon size={14} /> Counts build up as you listen — check back for a fuller
                recap.
              </p>
            </section>
          </>
        )}
      </div>
    </div>
  );
}
