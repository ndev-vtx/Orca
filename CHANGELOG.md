# Changelog

All notable changes to **Orca** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/) and the project adheres to semantic versioning.

## [1.9.6]

### Fixed
- **Google sign-in spawned a pile of Orca windows on Windows (the "overlapping windows / stuck on Đang tải (chế độ ứng dụng)…" report):** desktop's `setWindowOpenHandler` ALLOWED same-origin popups (the /auth/google bridge) to open as new Electron windows. Google rejects OAuth from Electron's embedded UA (`disallowed_useragent`), so each window hung on the loading state while the modal stayed open — modal + stuck window + extra background windows, exactly the screenshot. EVERY `window.open` now routes to the SYSTEM DEFAULT browser (`shell.openExternal`); zero windows are ever created inside the app for auth.
- **Bridge return was platform-blind:** the bridge page fired the Android-only `com.orca.music://` scheme first even on Windows, popping Windows' "You'll need a new app to open this link" dialog and delaying the token return by the 1.2s fallback timer. It now reads the browser UA: Android → `com.orca.music://oauth-callback` (legacy `orca://auth` fallback); desktop → `orca://oauth-callback` directly (the only protocol desktop/main.js registers).
- **Success screen made explicit:** the bridge now shows "Login succeed, you can close this tab." (plus the Vietnamese line) once the token is in hand, and the app auto-signs-in via the existing deep-link/orcaoauth relay — modal closes itself on success.

### Audit notes (Windows + Android)
- APK flow re-verified end-to-end statically: system-browser bridge page → GSI (real browser UA) → token exchange → `com.orca.music://oauth-callback` intent-filter (AndroidManifest) → `appUrlOpen` → auto sign-in. `@capacitor/app` + `@capacitor/browser` confirmed wired in the Android build.
- Fast startup (v1.9.4 dedupe/debounce), background playback (v1.9.5 native error auto-retry + queue depth 4), seek/progress sync and play/pause states all untouched by this release.

## [1.9.5]

### Fixed
- **Progress bar stuck at 0:00 / desynced play-pause icon after app restart:** the engine's native echo guard dropped EVERY service event while the JS sink still held its default ("yt") — so when the app was (re)opened while the foreground service kept playing, the UI froze at 0:00 with the wrong play/pause state while ExoPlayer sounded on. A "sync" event with no active web-side load is now adopted regardless of sink; the engine switches to the native sink, silences the IFrame/<audio> sinks, and the UI follows the real stream (position, duration, playing state).
- **Restart-from-beginning:** session position was saved as 0 because progress events never reached the store (same echo-guard drop). With adoption fixed, the saved position is the real one and the first play resumes where the service left off.
- **Background music dying abruptly ("tắt bụp"):** an ExoPlayer source/network error (expired mirror URL, mid-stream 403) in the background emitted an error to the frozen WebView and stopped forever. The service now auto-recovers natively ONCE per loaded item: hop to the next preloaded item (fresher stream) or re-prepare the current one — no JS needed. Reset on every nativeLoad and item transition.

### Notes
- Fast startup path untouched (in-flight dedupe + debounced hover-warm from v1.9.4 stay).

## [1.9.4]

### Fixed
- **Restored v1.9.0-level fast loading (root cause of the v1.9.1-3 slowdown):** `resolveFromBrowser` had no in-flight dedupe, so hover-warm + next-track prefetch + the real click-load could run several mirror races in PARALLEL for the same video — each opening ~10 fetches, starving the browser's 6-connections-per-host pool and slowing the actual click-load. One shared promise per videoId now: everyone awaits the same race; zero duplicate mirror storms.
- **Hover-warm debounce ("latest wins"):** sweeping the mouse across a track list fired one mirror race per hovered row (30 rows = 30 races). Warm-up is now debounced 200ms and only the LAST hovered row is warmed — a click still starts with the resolve already cached.
- **Impatient play-tap no longer kills the load it waits for:** the store's toggle-during-load branch parked the in-flight stream even when the tap was a PLAY (not a pause) press, so the resolver's answer was parked and the user waited forever. Parking now only happens on an explicit PAUSE during load (state.playing was true); a play tap during load is a no-op and the load continues.

### Notes
- No timing constants changed (3s mirrors / 6s native fuse / 1.2s backend / 0.8s prefetch stay from v1.9.2-3) — the regression was behavioural, not the timeouts.
- Background audio (native queue depth 4, stopWithTask=false) and instant stop/pause semantics are untouched.

## [1.9.3]

### Fixed
- **Lifecycle leak behind "works at first, breaks later":** background playback depended on WebView JS for every continuation after the first preloaded track — Android throttles/freezes background JS after minutes, so the queue died mid-session and stop/pause/loads (all JS) died with it. The native ExoPlayer queue now holds **current + 3 preloaded tracks** and advances through all of them with zero JS; the web layer re-tops the queue on every play/adopt while alive.
- **Service surviving task removal:** `android:stopWithTask="false"` on MediaPlaybackService — swiping the app away no longer risks the OEM killing the foreground service (WakeLock/MediaSession now outlive the task like Spotify).
- **Stream-cache growth:** `streamCache` now prunes its oldest entries past 200 (stale proxy URLs also caused retry churn = extra load delay).

### Verified
- `npx tsc -b && npm run build` clean; backend `pytest` 102 passing; Java brace balance OK.

## [1.9.2]

### Fixed
- **Background audio regression (introduced in 1.9.1):** the pause-during-load parking in 1.9.1 armed itself on EVERY `pause()` — including pauses while a stream resolve was in flight whose play command later arrives through the native service (lock-screen/notification round-trip, no JS involved). The resolved stream sat parked in JavaScript while the service's native "play" had nothing to play, so background playback went silent after a pause. Parking is now scoped to the explicit web-UI path only (`pauseWhileLoading()`); the regular pause() never parks, and lock-screen play/pause keeps working natively.

### Improved
- **Even faster start:** mirror race timeouts 3.5s → 3s, native fuse 7s → 6s, backend backup resolve 1.8s → 1.2s, next-track prefetch 1.5s → 0.8s.

### Added
- **Compact three-dot menu:** primary actions only by default (add to playlist / Liked Songs / queue, download state, share), with a **"Show more · Xem thêm" / "Show less · Ẩn bớt"** toggle revealing the rest (Smart Shuffle, radio, artist/album navigation, song card, timestamped link, playback speed + sleep-timer pills). The menu is height-capped (`max-height: min(70vh, 560px)`) with contained scrolling, so it never overflows the viewport on mobile or desktop.

### Verified
- `npx tsc -b && npm run build` clean; jsdom boot simulation: React mounts, zero errors; backend `pytest` 102 passing.

## [1.9.1]

### Fixed
- **Stop/pause now wins over in-flight loads (the "stuck loading" bug):** `audioEngine.stop()` never invalidated its load generation, so a slow YouTube bootstrap or native stream resolver that answered AFTER the user stopped still proceeded to load and sound. `stop()` now bumps the load token FIRST — every in-flight callback compares tokens and dies on the spot; all timers evicted, all sinks silenced, all parked state cleared. Stop never waits for a slow request.
- **Pausing during a hanging load** no longer leaves the UI spinning: the store reacts immediately (loading cleared, pause intent recorded), and the resolver's stream is PARKED instead of blasting out when it eventually answers — the next play press loads the parked stream.
- Late native/YouTube error events after a stop are dropped (sink state is fully reset).

### Improved
- **Track startup:** Piped + Invidious instances race in one combined round with a tighter 60ms stagger; hover-warm pre-resolves the stream of any track row the pointer touches (cache-checked, fire-and-forget), turning click → resolve → buffer into click → buffer on desktop.

### Verified
- `npx tsc -b && npm run build` clean; jsdom boot simulation: React mounts, zero errors; backend `pytest` 102 passing; Java untouched apart from versionName (compiled clean in CI).

## [1.9.0]

### Fixed
- **APK background music (the real root cause):** the queue could only advance from WebView JavaScript — when Android froze the background page, the current track finished and nothing ever started the next one, so playback "stopped in the background". The foreground service's ExoPlayer now owns continuation:
  - the web layer **preloads the next track's resolved stream into the service** (`nativePreload`) as a second ExoPlayer playlist item;
  - ExoPlayer **auto-advances natively** (zero WebView involvement) — gapless in the foreground, background-continuous when the screen is locked;
  - lock-screen **next/prev** now work natively when a preloaded neighbour exists instead of round-tripping through (possibly frozen) JS;
  - **wake-up resync:** on returning to the app the service publishes authoritative state (`sync` event with videoId/position/playing) and the web layer adopts the track ExoPlayer is actually on (`adopt` event);
  - **thread-safety hardening:** every ExoPlayer operation now hops to the main thread — plugin methods run on a Capacitor background thread and mixed-thread access throws "Player is accessed on the wrong thread" (a real source of silent native failures).
- **Slow track loading:** Piped and Invidious instances now race in ONE combined parallel round (previously Invidious only started after ALL Piped instances failed, adding up to 4.5s); per-request timeouts tightened (3.5s), stagger 100ms; the delayed backend resolver fires at 1.8s (was 2.5s) and the native fuse is 7s (was 10s); next-track metadata+stream prefetch starts at 1.5s (was 4s).

### Added
- **Follow Artist** button on the Artist page (saved locally per device — the backend has no account-scoped artist store; labelled honestly in the tooltip).
- **Drag & drop tracks to playlists:** track rows are draggable; drop one onto a sidebar playlist row to add it (with accent highlight + confirmation toast).

### Verified
- `npx tsc -b && npm run build` clean (383.40 kB bundle); jsdom boot simulation: React mounts, zero errors; backend `pytest` 102 passing; `node --check desktop/main.js` OK; Java brace/paren balance verified (full compile in CI).

## [1.8.1]

### Fixed
- **Critical — black screen on startup (Android APK + Windows `.exe` + Web):** two `useState` hook calls were accidentally inserted at module top-level in `SettingsPage.tsx` (between import statements). TypeScript compiled it, but at runtime React's hook dispatcher is null during module evaluation, so the bundle crashed with `TypeError: Cannot read properties of null (reading 'useState')` before React ever mounted — every platform opened to a fully black screen. The hooks were moved into the `SettingsPage` component body.
- **Boot-crash safety net (`frontend/src/main.tsx`):** if any startup error or unhandled rejection fires before React mounts, a visible error screen (theme-matched, with the stack trace and a Reload button) is rendered instead of a silent black screen; the `createRoot().render()` call is also wrapped in try/catch.

### Verified
- `npx tsc -b && npm run build` clean; jsdom boot simulation confirms React mounts (root children: 1); backend `pytest` 102 passing; `node --check desktop/main.js` OK.

## [1.8.0]

### Performance
- **Fast track loading (APK + web + exe)**: the Piped mirror ladder is now a parallel race (all instances asked at once, 4.5s per-instance timeout, first valid stream wins) instead of up to 7 sequential 8s attempts; resolved mirror URLs are cached in memory for 30 minutes; the next queue track's stream is pre-warmed right after the current one starts playing — track transitions resolve near-instantly, and a failed track drops its cache entry.

### Added
- **Audio quality & Data Saver**: Settings → Playback → Low / Normal / High stream quality; Low prefers the smallest usable audio stream and is applied automatically on save-data or slow (2G/3G) connections.
- **Private Session**: Settings toggle that pauses history, Recap and Daylist tracking for incognito listening.
- **Long-track resume**: tracks/mixes longer than 15 minutes remember the exact position (throttled save) and reopen where left off; regular songs still start from the top.
- **Sleep timer smooth fade-out**: volume glides to silence over the final 5 seconds instead of an abrupt stop, then restores.
- **Ctrl+K / Cmd+K** focuses search from anywhere on desktop web and the exe (`/` already worked).
- **Clickable artist in the player bar** — the artist line now opens artist results (title still opens its track context).
- **Windows exe**: window position/size are remembered across launches, and `ORCA_START_MINIMIZED=1` / `--hidden` launches straight to the tray with audio ready.

## [1.7.0]

### Fixed
- **Android APK background audio (full native path hardening):**
  - Playback failures no longer strand the app in silence — after the native ExoPlayer sink fails through every source, the track falls back to the WebView's YouTube IFrame player (loop-guarded, once per track).
  - Mirrors-first stream resolution: the production serverless backend's URLs are IP-locked to the server (ExoPlayer on the device got 403), so device-resolved Piped/Invidious mirrors now always go first and the backend is a delayed backup. Locally run backends keep the immediate race.
  - ExoPlayer uses a browser-grade HTTP stack: Chrome User-Agent (some Piped/Invidious proxies reject the default ExoPlayer UA), cross-protocol redirects (mirror proxies 301 between http/https), 8s connect/read timeouts.
  - Cleartext http mirror URLs are allowed (`usesCleartextTraffic` + WebView mixed-content).
  - Android media-notification / lock-screen controls are wired (Prev / Play-Pause / Next were emitted but never consumed).
  - Persisted Speed / Slowed + Reverb now survives native sink loads (ExoPlayer resets parameters per media item; the web-layer rate call used to arrive before the service started and was dropped).
  - Diagnosable `OrcaAudio` logcat logging (native load + player errors) for device troubleshooting.
- **Windows exe Google sign-in**: Electron's user agent is rejected by Google ("disallowed_useragent"), so sign-in now completes in the system browser and the session token returns through the `orca://` deep link (protocol registered by the exe; warm/cold start handled; token relayed into the app as an `orcaoauth` event). No Google Cloud Console changes required.
- **Windows exe packaging**: `preload.js`, `lyrics.html` and the four taskbar-thumbnail toolbar glyphs are now packed into the built exe (previously missing — floating lyrics, the desktop bridge and thumbar icons were dead in packaged builds). Autoplay no longer needs a fresh in-page user gesture.

### Added
- The Auto Release workflow additionally triggers on `v*` tag pushes (it already builds on every push to main).

## [1.6.0]

### Added
- **Phase 3 — Library organization:**
  - **Playlist folders & pinning**: group playlists into folders in the sidebar and Library grid, and pin up to 4 playlists to the top of both (server-enforced cap with a clear 409 message). New `PATCH /api/library/playlists/{id}/settings`, folder-move modal, pin badges, and grouped sidebar rendering.
  - **Offline cache (web)**: `orca-offline` IndexedDB store caching audio blobs, artwork and warmed lyrics with a 500 MB total / 80 MB per-track cap and oldest-first eviction. "Download for offline" in the track menu, download badges in track tables, an Offline Downloads manager in Settings, and cached tracks play through persistent blob-object URLs. Honest limits: browser sessions only — the Android APK keeps native ExoPlayer playback (blob URLs are not readable by the native sink).
  - **Orca Recap / Top Tracks**: play counts are aggregated per account/guest scope; a new `/recap` page renders Top Tracks (ranked, with play counts), Top Artists, total plays, and one-tap "Play recap" via `GET /api/library/stats`.
  - **Daylist**: a time-of-day mood shelf on Home (morning / afternoon / evening / late night) that refreshes automatically as the day changes.
- **Phase 4 — Cross-device, social, ambience & native:**
  - **Orca Connect**: cross-device playback/queue/volume sync via `POST/GET/DELETE /api/connect/{room}` polling rooms (2.5 s poll, seek-drift tolerance, last-updated master election). Implemented honestly as best-effort on Vercel (ephemeral instances, no persistent WebSockets) with in-memory per-instance rooms, documented in code and Settings.
  - **Live Jam Room & Blend**: create/join 6-char rooms, live client list with device/track info, follow toggle, and "Make a blend" which pools both listeners' top tracks into a Jaccard taste-match percentage and can save the blend as a playlist.
  - **Ambient Sound Mixer**: procedural rain, ocean waves, cafe, and fireplace layers (Web Audio synthesis — no sample downloads) with independent sliders mixed alongside music, persisted levels, and auto-suspend when idle.
  - **Windows `.exe` native**: taskbar Thumbnail Toolbar (Prev / Play-Pause / Next with generated glyph assets), Floating Lyrics overlay (frameless always-on-top window with `#4D6BFE` glow text), global hotkeys (`Media*` plus `Control+Alt+L`), and playback-state wiring via a new `desktop/preload.js` bridge.
  - **Android Car Mode**: `/car` route with oversized high-contrast controls, progress bar, and swipe-to-skip.
  - **Hum / Sound Search hook**: mic button in Search opens an honest provider sheet (AudD, ACRCloud, AcoustID) — the search path is a clean stub returning `not_configured` until an API key is chosen; the future `POST /api/hum` design is documented in code.

### Notes
- Stream extraction, Google OAuth, and Phase 1/2 features are untouched. Excluded by request: Spotify/YouTube playlist import, Audio Visualizer / Dynamic Cover Canvas.

## [1.5.0]

### Added
- **Artist pages** (`/artist/:browseId`): round portrait hero with the Spotify-style ambient glow, name + description, Popular tracks, and Albums / Singles grids — reached from artist cards in Search, which previously tried to play a channel browse id and failed (now routed to the artist page instead). The backend `/api/artist/{browse_id}` endpoint is wired in and returns proper camelCase DTOs.
- **Private guest libraries**: every signed-out browser gets its own random scope (`X-Orca-Guest` header → `guest:<id>`) instead of sharing one anonymous favorites/playlists/history bucket; malformed ids are sanitized and signed-in users are unaffected.
- **Full Billboard region coverage**: all chart/region combinations (Hot 100 / Viral / New × Global / US / UK / Vietnam / Korea / Japan) now have curated queries, and Billboard shelves are track-only (playlist/artist rows can no longer leak into charts).

### Fixed
- **Dead-track marks expire**: a failed track is skipped for 5 minutes instead of the whole session, and a fresh play clears the ledger — transient failures (network blips, bot-flag flakes) recover automatically.
- **Junk filter false positive**: bare "clip" in a title no longer drops a song ("Paper Clips" survives); real short clips are still caught by the <90-second duration rule.
- Track menu labels are honest: "Search artist" and "Open track page" describe what they do.
- The active search filter persists in the URL (`?filter=albums`), so back-navigation and shared links restore it; mobile no longer pops the keyboard on Search entry.
- Engine event handling reads fresh state per event case (no stale snapshots), `bindEngine` listeners are named, and the Google button never overflows narrow phones.
- Storage module annotations reference imported typing names (runtime-safe under any annotation introspection).

### Changed
- One-time iOS tip on first playback explaining that background audio may pause when leaving the tab (WebKit constraint) with the Add-to-Home-Screen recommendation.

## [1.2.6]

### Added
- **Native audio sink for 100% reliable background playback (Android)**: the APK now hands resolved direct stream URLs to a **Media3/ExoPlayer instance living inside the foreground `MediaPlaybackService`** — audio is decoded in the service process and is immune to WebView suspension when the screen locks or the app is backgrounded. Position/duration/playing/buffering/ended/error events stream back to the web UI over an `orcaaudio` bridge channel and map onto the shared engine event surface (progress bar, seek, media controls all work).
- **Native-first with a 7s fuse**: if a direct stream cannot start quickly, the YouTube IFrame sink takes over instantly — playback never waits on the resolve ladder.
- **Battery-optimization exemption prompt**: first-launch flow now sends the user to `Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` so OEM power managers (Samsung/Xiaomi/Oppo/Vivo) don't kill the playback service.

### Fixed
- WebView keep-alive hardened: desktop Chrome user agent on the WebView (avoids mobile embed restrictions), explicit `onResume()` + `resumeTimers()` on every lifecycle transition, and command-only service relaunches now correctly promote to foreground (no more potential ANR on notification-button cold starts).

## [1.2.5]

### Fixed
- **`unknown artist` eliminated**: artist names now resolve from every available field (`artist`, `artists[]`, `author`, `channelTitle`, `subtitle`) with `" - Topic"`/`VEVO` suffix stripping and an `"Artist - Title"` title-split fallback; every render site (bottom bar, mobile mini-player, NOW PLAYING panel, track page, queue, playlist picker, PiP/tab title, MediaSession metadata) uses the shared resolver, and sparse backend responses can no longer overwrite an artist the player already knows.
- **Faster track loading on revisit/reload**: the track-metadata cache gained a localStorage tier (TTL 14 days, capacity 150) alongside the in-memory LRU, and sparse entries are merged so cached metadata always wins over placeholders — re-opened sessions start warm and track pages open instantly for anything played before.

## [1.2.4] — Previous release

### Added
- **Android APK packaging** (Capacitor 7): standalone `com.orca.music` app with Orca launcher icons, dark `#05070C` theme, first-launch Vietnamese/English background-audio permission dialog, and an **Auto Release** GitHub Actions pipeline publishing `Orca_Latest.apk` / `Orca_v1.2.4.apk`.
- **Android background playback**: dedicated `MediaPlaybackService` foreground service (`mediaPlayback` type, partial wake lock, `MediaSessionCompat` + media notification with prev / play-pause / next), WebView timer resume on lifecycle pauses, and a visibility-pin script so audio continues when the screen locks.
- **Android native media bridge**: `OrcaMediaPlugin` + `nativeMedia.ts` relay track metadata and commands between the player store and the foreground service.
- **Windows EXE packaging**: lightweight Electron wrapper (`desktop/`) around the live Orca web app — dark frame, Orca icon, tray with playback controls, hardware media keys, background playback when the window is closed. Released as `Orca_Latest.exe` / `Orca_v1.2.4.exe`.
- **Google sign-in on Android**: system-browser OAuth bridge page (`/auth/google?native=1`) returning via `com.orca.music://oauth-callback` (legacy `orca://auth` still accepted), with hard timeouts and a retry button so it never hangs on "Đang tải…".
- **Lyrics cache** (`lyricsCache.ts`): memory + `localStorage` caching with TTL and capacity, plus prefetching of the next queued track's lyrics and metadata.
- **Lyrics scroll fixes**: smooth within-container auto-scroll, no jump/snap on first load, auto-follow pauses on manual scroll with a "Sync" resume pill (in both the lyrics panel and the track page).

### Fixed
- Native APK API routing: all `/api/...` requests target the deployed backend instead of the local WebView origin (no more `Unexpected token '<'` JSON errors).
- Google sign-in inside the APK no longer reports "not configured" (optional `VITE_GOOGLE_CLIENT_ID` baked at build time; runtime client id from the backend remains the source of truth).
- Track pages never show "Unknown track" when the player already knows the song (player-state/queue/cache backfill).
- Desktop PiP corner layout: volume outermost-left, repeat beside it, hide (✕) button, controls usable when shrunk small.
- PiP window title syncs instantly with track changes (Chrome/Edge).

### Changed
- Version stamped `1.2.4` across backend, frontend and Settings.

## [1.2.3]

### Added
- Ambient cover-art gradients on track, album and playlist headers.
- Desktop keyboard shortcuts (Space play/pause, M mute, `/` focus search, Shift+Left/Right prev/next) and drag-and-drop reordering in playlists and the queue.
- Redesigned mobile mini-player with a top-edge scrubbable seek bar, sitting cleanly above the bottom navigation with safe-area spacing.
- Continue Listening / Recently Played shelf on Home and automatic radio-queue continuation so playback never stops abruptly.
- PWA offline caching of the app shell and artwork via the service worker.

### Fixed
- Desktop PiP auto-opens only when a track is playing and the tab is hidden; manual open when paused.
- Progress/seeking no longer resets to 0:00 when scrubbing or re-selecting a track.

## [1.2.2]

### Added
- Queue page with drag & drop, jump-to-track and clear-queue.
- Shuffle and repeat (off / all / one) states synced across the player bar, PiP and MediaSession.
- Track detail page: large cover, metadata, Add to Playlist, three-dot context menu, synced lyrics and Đề xuất (suggestions).
- Recently played history and user-scoped library with an `owner` column.

### Fixed
- Playlist creation, editing, deletion and persistence (Turso fully removed in favor of SQLite).
- "Add to Playlist" shows a friendly empty state + create option instead of erroring.
- Album navigation — album cards now open the album page (`/album/:browseId`) instead of trying to play a browse ID as a track.

## [1.2.1]

### Added
- Billboard shelf (Hot 100 / Viral / New; Global, US, UK, Vietnam, Korea, Japan) with a Settings toggle.
- Theme Palette with circular swatches, descriptions and full-app accent propagation.
- Junk/noise filtering of YouTube Music results (Shorts, sped-up/slowed edits, nightcore, montage spam) with stable spam demotion.
- Google OAuth + email/password authentication with HMAC session tokens.
- PWA manifest + service worker (Add to Home Screen).

## [1.2.0]

### Added
- Spotify-style three-pane desktop layout and dedicated mobile layout with device detection.
- Dual-sink playback engine: YouTube IFrame Player API primary, audio-element fallback chain (backend resolve → proxy → browser mirrors → bounded skip).
- Document Picture-in-Picture mini-player on desktop.
- Synced lyrics panel with LRCLIB.
- FastAPI backend serving the built frontend (single-project Vercel deploy).

## [1.1.0]

### Added
- Complete rebrand to Orca across backend, frontend and metadata, preserving ordinary English words that merely contain the old name's letters.
- Orca logo and dark `#05070C` + `#4D6BFE` design system.

## [1.0.0]

### Added
- Initial port of the original desktop music app core to a FastAPI + React web application: YouTube Music search, playback, queue, lyrics and basic library.
