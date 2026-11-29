/*
 * Orca desktop wrapper — preload (sandboxed).
 *
 * Exposes a tiny, explicit bridge to the web app:
 *   - window.orcaDesktop.available
 *   - setLyricsLine(text)        -> live lyric line for the floating overlay
 *   - onLyricsLine(cb)           -> (used by the overlay window itself)
 *   - toggleLyricsOverlay()      -> show/hide the floating lyrics window
 */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("orcaDesktop", {
  available: true,
  setLyricsLine: (text) => {
    try {
      ipcRenderer.send("orca:lyrics-line", String(text ?? ""));
    } catch {
      /* bridge unavailable */
    }
  },
  onLyricsLine: (cb) => {
    ipcRenderer.on("orca:lyrics-line", (_event, text) => cb(text));
  },
  setPlaybackState: (playing) => {
    try {
      ipcRenderer.send("orca:playing-state", playing === true);
    } catch {
      /* bridge unavailable */
    }
  },
  toggleLyricsOverlay: () => {
    try {
      ipcRenderer.send("orca:toggle-lyrics-overlay");
    } catch {
      /* bridge unavailable */
    }
  },
});
