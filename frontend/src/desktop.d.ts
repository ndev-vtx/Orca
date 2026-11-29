/*
 * desktop.d.ts — the Electron wrapper's sandboxed preload bridge.
 * Present only inside the Windows .exe; everything here is optional-chained
 * so the plain web/Android builds are untouched.
 */
export {};

declare global {
  interface Window {
    orcaDesktop?: {
      available: true;
      setLyricsLine(text: string): void;
      setPlaybackState(playing: boolean): void;
      toggleLyricsOverlay(): void;
      onLyricsLine(cb: (text: string) => void): void;
    };
  }
}
