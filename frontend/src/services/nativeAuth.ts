/*
 * nativeAuth.ts
 * Google sign-in for the Android APK. Google blocks OAuth/Identity-Services
 * inside WebViews (disallowed_useragent), so on native the flow runs in the
 * SYSTEM browser: the app opens the deployed Orca web app's /auth/google
 * bridge page, the user signs in there (real browser user agent), and the
 * bridge page redirects back into the app via the "orca://auth?token=..."
 * deep link (intent-filter on MainActivity, delivered through the
 * @capacitor/app plugin's appUrlOpen event).
 */

import { Capacitor } from "@capacitor/core";

/** The deployed web app that hosts the OAuth bridge page and the API. */
export const NATIVE_WEB_ORIGIN = "https://orca-d.vercel.app";

/** True when running inside the Capacitor Android APK. */
export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

/*
 * True inside the Windows/macOS Electron wrapper. Google rejects OAuth from
 * embedded environments by user agent ("disallowed_useragent" — Electron's
 * UA contains "Electron/<version>"), so the desktop exe must run the SAME
 * system-browser bridge flow as the APK and receive the session token back
 * through the orca:// deep link (registered by desktop/main.js).
 */
export function isDesktopWrapper(): boolean {
  try {
    return /Electron\/\d/.test(navigator.userAgent);
  } catch {
    return false;
  }
}

/*
 * Open a URL outside the app:
 *   - APK  → @capacitor/browser system-browser sheet;
 *   - exe  → window.open, which desktop/main.js intercepts
 *            (setWindowOpenHandler) and routes to shell.openExternal.
 */
export async function openExternalBrowser(path: string): Promise<void> {
  const url = `${NATIVE_WEB_ORIGIN}${path}`;
  if (isDesktopWrapper()) {
    window.open(url, "_blank");
    return;
  }
  const mod = await import("@capacitor/browser");
  await mod.Browser.open({ url });
}

/** Open a URL of the deployed web app in the system browser. */
export async function openSystemBrowser(path: string): Promise<void> {
  const url = `${NATIVE_WEB_ORIGIN}${path}`;
  const mod = await import("@capacitor/browser");
  await mod.Browser.open({ url });
}
