import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../services/api";
import type { SearchFilter, SongDto } from "../types";
import TopBar from "../components/TopBar";
import MediaCard from "../components/MediaCard";
import { SearchIcon } from "../components/Icons";
import { HUM_PROVIDERS, humSearch } from "../services/humSearch";
import { SEARCH_DEBOUNCE_MS } from "../state/players";
import { useIsMobile } from "../utils/device";

const FILTERS: { id: SearchFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "songs", label: "Songs" },
  { id: "videos", label: "Videos" },
  { id: "artists", label: "Artists" },
  { id: "albums", label: "Albums" },
  { id: "playlists", label: "Playlists" },
];

const FILTER_IDS = new Set(FILTERS.map((f) => f.id));

export default function SearchPage() {
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "";
  const [draft, setDraft] = useState(query);
  /*
   * The active filter lives in the URL (?filter=albums) so back-navigation
   * and shared links restore it instead of silently resetting to "All".
   */
  const filterParam = params.get("filter") as SearchFilter | null;
  const filter: SearchFilter = filterParam && FILTER_IDS.has(filterParam) ? filterParam : "all";
  const [results, setResults] = useState<SongDto[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [humOpen, setHumOpen] = useState(false);
  const [humState, setHumState] = useState<"idle" | "recording" | "result">("idle");
  const [humMessage, setHumMessage] = useState("");
  const isMobile = useIsMobile();

  const setFilter = (next: SearchFilter) => {
    const updated = new URLSearchParams(params);
    if (next === "all") updated.delete("filter");
    else updated.set("filter", next);
    setParams(updated, { replace: true });
  };

  useEffect(() => {
    setDraft(query);
  }, [query]);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setError("");
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      api
        .search({ query: trimmed, filter })
        .then((items) => {
          if (live) {
            setResults(items);
            setError("");
          }
        })
        .catch((err: unknown) => {
          if (live) setError(err instanceof Error ? err.message : "Search failed");
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [query, filter]);

  return (
    <div className="page">
      <TopBar title="Search" />
      <div className="page__hero" />
      <div className="page__body">
        <div className="searchbar">
          <SearchIcon size={18} />
          <input
            autoFocus={!isMobile}
            placeholder="Songs, artists, albums, or paste a link"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setParams(e.target.value ? { q: e.target.value } : {}, { replace: true });
            }}
            aria-label="Search"
          />
          <button
            className="searchbar__mic"
            onClick={() => {
              setHumOpen(true);
              setHumState("idle");
              setHumMessage("");
            }}
            aria-label="Hum to search"
            title="Hum to search (coming soon)"
          >
            <span aria-hidden="true">🎤</span>
          </button>
        </div>
        <div className="page__pills">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              className={`pill${filter === f.id ? " pill--active" : ""}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
            </button>
          ))}
        </div>
        {loading && <p className="page__note">Drilling through the depths…</p>}
        {error && <p className="page__error">{error}</p>}
        {!loading && !error && query.trim() && results.length === 0 && (
          <p className="page__note">No results for “{query}”.</p>
        )}
        <div className="page__grid">
          {results.map((t) => (
            <MediaCard key={`${filter}-${t.videoId}`} song={t} roundArt={t.type === "artist"} />
          ))}
        </div>
        {!query.trim() && (
          <div className="page__empty">
            <h2>Dive in</h2>
            <p>Search YouTube Music, or paste a YouTube / Spotify playlist link — Orca pulls it all in.</p>
          </div>
        )}
        {humOpen && (
          <div className="modal" role="dialog" aria-modal="true" onMouseDown={(e) => { if (e.target === e.currentTarget) setHumOpen(false); }}>
            <div className="modal__card modal__card--picker">
              <h2 className="modal__title">Hum / Sound search</h2>
              <p className="modal__sub">
                {humState === "idle" &&
                  "Hum a melody or play a snippet near your microphone. Recognition needs a provider API key — pick one below and Orca will wire it in."}
                {humState === "recording" && "Listening… hum for a few seconds."}
                {humState === "result" && humMessage}
              </p>
              {humState !== "recording" && (
                <div className="folderlist">
                  {HUM_PROVIDERS.map((p) => (
                    <a key={p.id} className="folderlist__row" href={p.keyUrl} target="_blank" rel="noreferrer">
                      <span className="folderlist__icon" aria-hidden="true">🎤</span>
                      <span className="folderlist__name">
                        {p.name}
                        <em className="folderlist__desc">{p.description}</em>
                      </span>
                    </a>
                  ))}
                </div>
              )}
              <div className="picker__dup-actions">
                {humState === "idle" && (
                  <button
                    className="btn btn--primary"
                    onClick={() => {
                      setHumState("recording");
                      navigator.mediaDevices
                        ?.getUserMedia({ audio: true })
                        .then((stream) => {
                          stream.getTracks().forEach((t) => t.stop());
                          return humSearch.search(new Blob());
                        })
                        .then((res) => {
                          setHumState("result");
                          setHumMessage(res.message);
                        })
                        .catch(() => {
                          setHumState("result");
                          setHumMessage("Microphone unavailable or permission denied.");
                        });
                    }}
                  >
                    Try the mic
                  </button>
                )}
                <button className="modal__close" onClick={() => setHumOpen(false)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
