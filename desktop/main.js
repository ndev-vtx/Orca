/*
 * Orca desktop wrapper — main process.
 *
 * A lightweight Electron shell around the live Orca web app
 * (https://orca-d.vercel.app). Provides:
 *   - Orca branding (dark #05070C frame, Orca icon, no menu bar)
 *   - Always-dark theme (nativeTheme forced dark)
 *   - Background playback: closing the window hides it to the tray and the
 *     audio keeps playing; quitting happens from the tray or Ctrl+Q/Cmd+Q.
 *   - Hardware media keys (play/pause, previous, next) relayed into the web
 *     app's existing `orcamedia` command channel.
 *   - Windows taskbar Thumbnail Toolbar playback controls (v1.6.0).
 *   - A floating lyrics overlay (frameless, always-on-top) fed live lyric
 *     lines from the web app via the sandboxed preload bridge (v1.6.0).
 *   - Global hotkeys (v1.6.0): media keys + Ctrl+Alt+Left/Right skip and
 *     Ctrl+Alt+L toggles the lyrics overlay.
 *   - External links open in the real browser, never inside the app window.
 */

const { app, BrowserWindow, shell, Tray, Menu, globalShortcut, ipcMain, nativeTheme, nativeImage } = require("electron");
const path = require("path");

/* Audio must start without a fresh in-page user gesture (hardware media keys
 * while the window is blurred, resume after relaunch, Document-PiP round
 * trips). Chromium's default autoplay policy blocks those — relax it here.
 * MUST run before app.whenReady(). */
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const APP_URL = "https://orca-d.vercel.app";
const ICON_PATH = path.join(__dirname, "icon.png");
const BTN = {
  play: path.join(__dirname, "btn-play.png"),
  pause: path.join(__dirname, "btn-pause.png"),
  prev: path.join(__dirname, "btn-prev.png"),
  next: path.join(__dirname, "btn-next.png"),
};

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** @type {BrowserWindow | null} */
let lyricsOverlay = null;
let lastLyricsLine = "";
let quitting = false;
let playingState = false;

/* -------------------------------------------------- OAuth deep link ---- */
/*
 * Google blocks OAuth inside embedded browsers ("disallowed_useragent" —
 * Electron's user agent is rejected), so Google sign-in completes in the
 * SYSTEM browser: the exe opens the deployed Orca bridge page externally
 * (web app's window.open → setWindowOpenHandler below ALWAYS routes to
 * shell.openExternal — never a second Electron window), the user signs in
 * there, and the bridge hands the session token back via the orca:// deep
 * link. Registering the protocol lets Windows/macOS route that link back to
 * this app; the token is relayed into the web app as an "orcaoauth" window
 * event (App.tsx completes the session with it).
 */
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient("orca", process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient("orca");
}

function deliverOAuthUrl(url) {
  try {
    const parsed = new URL(url);
    const isLegacy = parsed.protocol === "orca:" && parsed.host === "auth";
    const isCanonical = parsed.protocol === "orca:" && parsed.host === "oauth-callback";
    if (!isLegacy && !isCanonical) return false;
    const token = parsed.searchParams.get("token");
    if (!token) return false;
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents
      .executeJavaScript(
        `window.dispatchEvent(new CustomEvent("orcaoauth", { detail: JSON.stringify({ token: ${JSON.stringify(token)} }) }));`,
      )
      .catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/* Cold start on Windows/Linux: the deep link arrives in argv. */
function oauthTokenFromArgv(argv) {
  return (argv || []).find((a) => typeof a === "string" && a.startsWith("orca://")) || null;
}

/* Media-key actions are relayed into the web app through the same
 * `orcamedia` CustomEvent channel the Android APK uses. */
function relayToApp(action) {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(
      `window.dispatchEvent(new CustomEvent("orcamedia", { detail: JSON.stringify({ action: ${JSON.stringify(action)} }) }));`,
    )
    .catch(() => {});
}

function togglePlayPause() {
  relayToApp("playpause");
}

function sendTrayAction(action) {
  relayToApp(action);
}

/* --------------------------------------------------------------- thumbar */
/*
 * Windows taskbar Thumbnail Toolbar: Prev / Play-Pause / Next buttons on
 * the taskbar preview. Windows-only API — guarded so other platforms skip
 * it cleanly.
 */
function updateThumbar() {
  if (!win || win.isDestroyed()) return;
  if (process.platform !== "win32") return;
  try {
    win.setThumbarButtons([
      {
        tooltip: "Bài trước",
        icon: nativeImage.createFromPath(BTN.prev),
        click: () => sendTrayAction("prev"),
      },
      {
        tooltip: playingState ? "Tạm dừng" : "Phát",
        icon: nativeImage.createFromPath(playingState ? BTN.pause : BTN.play),
        click: () => togglePlayPause(),
      },
      {
        tooltip: "Bài tiếp theo",
        icon: nativeImage.createFromPath(BTN.next),
        click: () => sendTrayAction("next"),
      },
    ]);
  } catch {
    /* thumbar is a nicety, never fatal */
  }
}

/* ------------------------------------------------------- floating lyrics */
/*
 * Desktop Floating Lyrics overlay: a small frameless always-on-top window
 * showing the live lyric line. The web app pushes lines through the
 * preload bridge (`window.orcaDesktop.setLyricsLine`).
 */
function createLyricsOverlay() {
  lyricsOverlay = new BrowserWindow({
    width: 460,
    height: 96,
    minWidth: 260,
    minHeight: 64,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    hasShadow: false,
    backgroundColor: "#00000000",
    title: "Orca — Floating Lyrics",
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: true,
      backgroundThrottling: false,
    },
  });
  lyricsOverlay.setAlwaysOnTop(true, "screen-saver");
  void lyricsOverlay.loadFile(path.join(__dirname, "lyrics.html"));
  lyricsOverlay.on("closed", () => {
    lyricsOverlay = null;
  });
  if (lastLyricsLine) {
    lyricsOverlay.webContents.once("did-finish-load", () => {
      if (lyricsOverlay && !lyricsOverlay.isDestroyed()) {
        lyricsOverlay.webContents.send("orca:overlay-lyrics", lastLyricsLine);
      }
    });
  }
}

function toggleLyricsOverlay() {
  if (lyricsOverlay && !lyricsOverlay.isDestroyed()) {
    lyricsOverlay.close();
    lyricsOverlay = null;
    return;
  }
  createLyricsOverlay();
}

ipcMain.on("orca:lyrics-line", (_event, text) => {
  lastLyricsLine = typeof text === "string" ? text : "";
  if (lyricsOverlay && !lyricsOverlay.isDestroyed()) {
    lyricsOverlay.webContents.send("orca:overlay-lyrics", lastLyricsLine);
  }
});

ipcMain.on("orca:toggle-lyrics-overlay", () => toggleLyricsOverlay());

/* The web app reports playing state so the Windows thumbar play/pause icon
 * reflects reality (icon asset only exists on Windows). */
ipcMain.on("orca:playing-state", (_event, playing) => {
  const next = playing === true;
  if (next !== playingState) {
    playingState = next;
    updateThumbar();
  }
});

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(ICON_PATH));
    tray.setToolTip("Orca — đang phát nhạc");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Mở Orca", click: () => showWindow() },
        { type: "separator" },
        { label: "Phát / Tạm dừng", click: () => togglePlayPause() },
        { label: "Bài trước", click: () => sendTrayAction("prev") },
        { label: "Bài tiếp theo", click: () => sendTrayAction("next") },
        { type: "separator" },
        { label: "Thoát Orca", click: () => app.quit() },
      ]),
    );
    tray.on("click", () => showWindow());
  } catch {
    /* Tray is a nicety, never fatal. */
  }
}

function showWindow() {
  if (!win) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function windowBounds() {
  try {
    const fs = require("fs");
    const file = path.join(app.getPath("userData"), "window-bounds.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (saved && saved.width >= 420 && saved.height >= 320) return saved;
  } catch {}
  return { width: 1280, height: 800 };
}

function saveWindowBounds() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized()) return;
  try {
    const fs = require("fs");
    const file = path.join(app.getPath("userData"), "window-bounds.json");
    fs.writeFileSync(file, JSON.stringify(win.getBounds()));
  } catch {}
}

function createWindow() {
  const bounds = windowBounds();
  win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: 420,
    minHeight: 320,
    backgroundColor: "#05070C",
    show: false,
    autoHideMenuBar: true,
    icon: ICON_PATH,
    title: "Orca",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });

  /* Keep the frame and title bar dark in line with Orca's identity. */
  nativeTheme.themeSource = "dark";

  win.once("ready-to-show", () => {
    /* Launch-minimized: ORCA_START_MINIMIZED=1 (or the --hidden switch set by
       an autostart entry) keeps Orca in the tray with audio ready. */
    const startHidden =
      process.env.ORCA_START_MINIMIZED === "1" || process.argv.includes("--hidden");
    if (win && !win.isDestroyed() && !startHidden) win.show();
    updateThumbar();
  });

  /* Keep the Orca title synced with the active track (web app sets
   * document.title per track — mirror it onto the window). */
  win.webContents.on("page-title-updated", (event, title) => {
    event.preventDefault();
    if (win && !win.isDestroyed()) win.setTitle(title.startsWith("Orca") ? title : `Orca — ${title}`);
  });

  /* EVERY window.open goes to the SYSTEM DEFAULT browser — including our own
   * origin (the /auth/google OAuth bridge). Previously same-origin popups
   * were allowed to open as new Electron windows: Google rejects OAuth from
   * Electron's embedded UA ("disallowed_useragent"), so the user got a pile
   * of Orca windows stuck on "Đang tải (chế độ ứng dụng)…" instead of a clean
   * sign-in in Chrome/Edge. External completion returns the token via the
   * orca:// deep link, which arrives through argv / open-url below. */
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  /* Keep main-view navigation pinned to the app origin. */
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("https://orca-d.vercel.app") && !url.startsWith("http://localhost")) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  /* Background playback: closing the window hides it (audio keeps playing).
   * A real quit only happens via the tray / app.quit(). */
  win.on("close", (event) => {
    saveWindowBounds();
    if (!quitting) {
      event.preventDefault();
      if (win && !win.isDestroyed()) win.hide();
    }
  });

  win.on("resize", () => saveWindowBounds());
  win.on("move", () => saveWindowBounds());

  win.on("closed", () => {
    win = null;
  });

  void win.loadURL(APP_URL);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    showWindow();
    /* Windows/Linux warm start: the OAuth deep link arrives via argv. */
    const oauthUrl = oauthTokenFromArgv(argv);
    if (oauthUrl) deliverOAuthUrl(oauthUrl);
  });

  app.whenReady().then(() => {
    nativeTheme.themeSource = "dark";
    createWindow();
    createTray();

    /* Hardware media keys → web app command channel. */
    try {
      globalShortcut.register("MediaPlayPause", togglePlayPause);
      globalShortcut.register("MediaPreviousTrack", () => sendTrayAction("prev"));
      globalShortcut.register("MediaNextTrack", () => sendTrayAction("next"));
      /* v1.6.0: extra global hotkeys + floating-lyrics toggle. */
      globalShortcut.register("Control+Alt+MediaPlayPause", togglePlayPause);
      globalShortcut.register("Control+Alt+MediaPreviousTrack", () => sendTrayAction("prev"));
      globalShortcut.register("Control+Alt+MediaNextTrack", () => sendTrayAction("next"));
      globalShortcut.register("Control+Alt+L", () => toggleLyricsOverlay());
    } catch {
      /* Media keys are best-effort. */
    }

    /* macOS: OAuth deep link (warm + cold). */
    app.on("open-url", (event, url) => {
      event.preventDefault();
      showWindow();
      deliverOAuthUrl(url);
    });

    /* Windows/Linux cold start: the deep link is in process.argv. */
    const coldOauth = oauthTokenFromArgv(process.argv);
    if (coldOauth) {
      win.webContents.once("did-finish-load", () => deliverOAuthUrl(coldOauth));
    }

    app.on("activate", () => showWindow());
  });

  app.on("before-quit", () => {
    quitting = true;
  });

  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
  });

  /* Keep running in the background (tray) while the window is hidden. */
  app.on("window-all-closed", () => {
    if (quitting) app.quit();
  });
}
