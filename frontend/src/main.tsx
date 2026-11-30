/*
 * main.tsx
 * App bootstrap. The guards below guarantee that ANY startup crash — module
 * evaluation, synchronous render, or an unhandled rejection before React
 * mounts — is surfaced as a visible message instead of a silent black screen
 * (the Android WebView and the Electron exe are both opaque about uncaught
 * errors).
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";

const ROOT_ID = "root";

function showFatalError(title: string, detail: string): void {
  const root = document.getElementById(ROOT_ID);
  if (!root) return;
  root.innerHTML = `
    <div style="min-height:100vh;background:#05070C;color:#e8ecf8;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Inter,system-ui,sans-serif">
      <div style="max-width:560px">
        <h1 style="color:#4d6bfe;font-size:22px;margin:0 0 12px">${title}</h1>
        <p style="margin:0 0 12px;line-height:1.5">Orca hit an error while starting. Try reloading — if it persists, this detail helps pinpoint it:</p>
        <pre style="background:#000;border:1px solid #1c2333;border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-word;font-size:12px;color:#9fb0d8">${detail}</pre>
        <button onclick="location.reload()" style="margin-top:8px;background:#4d6bfe;color:#fff;border:0;border-radius:8px;padding:10px 18px;font-size:14px;cursor:pointer">Reload Orca</button>
      </div>
    </div>`;
}

/* Module-eval and async crashes land here. Only take over the screen when
   React never mounted (root still empty) — a live app recovers itself. */
window.addEventListener("error", (event) => {
  const root = document.getElementById(ROOT_ID);
  if (!root || root.children.length === 0) {
    const detail = event.error?.stack || event.message || "unknown error";
    showFatalError("Orca failed to start", String(detail));
  }
});
window.addEventListener("unhandledrejection", (event) => {
  const root = document.getElementById(ROOT_ID);
  if (!root || root.children.length === 0) {
    const reason = event.reason as Error | string | undefined;
    showFatalError(
      "Orca failed to start",
      typeof reason === "string" ? reason : reason?.stack || String(reason),
    );
  }
});

try {
  createRoot(document.getElementById(ROOT_ID)!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
} catch (err) {
  showFatalError(
    "Orca failed to start",
    err instanceof Error ? err.stack ?? err.message : String(err),
  );
}

// PWA installability: register the passthrough service worker. Best-effort —
// if SW is unavailable (insecure origin, older browser) the app still works.
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      /* installation is optional */
    });
  });
}
