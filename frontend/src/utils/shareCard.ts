/*
 * shareCard.ts
 * Canvas-rendered "song card" for sharing: cover art, title, artist and the
 * Orca wordmark on the dark Orca surface (#05070C) with the electric blue
 * (#4D6BFE) accent. Shared as a PNG through the Web Share API when the
 * platform supports file shares (mobile), otherwise downloaded directly.
 * Cross-origin artwork that taints the canvas degrades gracefully — the card
 * is still rendered, just without the photo.
 */

import type { SongDto } from "../types";
import { resolveArtist } from "./artist";

export type ShareCardResult = "shared" | "downloaded" | "cancelled" | "failed";

const W = 800;
const H = 800;

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function loadArtwork(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    /* Ask for CORS so the canvas stays exportable when the host allows it. */
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
    window.setTimeout(() => resolve(null), 6000);
  });
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width > maxWidth && line) {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    } else {
      line = candidate;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines) {
    const last = lines[maxLines - 1];
    if (ctx.measureText(last).width > maxWidth) {
      lines[maxLines - 1] = `${last.slice(0, Math.max(1, last.length - 1)).trimEnd()}…`;
    }
  }
  return lines;
}

export async function shareSongCard(song: SongDto): Promise<ShareCardResult> {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "failed";

  /* Dark surface + accent glow. */
  ctx.fillStyle = "#05070C";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, 250, 60, W / 2, 250, 520);
  glow.addColorStop(0, "rgba(77, 107, 254, 0.32)");
  glow.addColorStop(1, "rgba(77, 107, 254, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  /* Cover art (square, rounded) with a gradient tile fallback. */
  const size = 380;
  const artX = (W - size) / 2;
  const artY = 90;
  ctx.save();
  roundRect(ctx, artX, artY, size, size, 18);
  ctx.clip();
  const img = song.artworkUrl ? await loadArtwork(song.artworkUrl) : null;
  if (img) {
    ctx.drawImage(img, artX, artY, size, size);
  } else {
    const tile = ctx.createLinearGradient(artX, artY, artX + size, artY + size);
    tile.addColorStop(0, "#121212");
    tile.addColorStop(1, "#4D6BFE");
    ctx.fillStyle = tile;
    ctx.fillRect(artX, artY, size, size);
    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.font = "700 160px Inter, 'Noto Sans', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText((song.title || "O").charAt(0).toUpperCase(), W / 2, artY + size / 2);
  }
  ctx.restore();

  /* Title + artist. */
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "700 44px Inter, 'Noto Sans', sans-serif";
  const titleLines = wrapText(ctx, song.title || "Unknown track", W - 120, 2);
  let textY = artY + size + 78;
  for (const line of titleLines) {
    ctx.fillText(line, W / 2, textY);
    textY += 52;
  }
  ctx.fillStyle = "#B3B3B3";
  ctx.font = "400 30px Inter, 'Noto Sans', sans-serif";
  const artist = resolveArtist(song) || "Unknown artist";
  const artistLines = wrapText(ctx, artist, W - 160, 1);
  if (artistLines[0]) ctx.fillText(artistLines[0], W / 2, textY + 14);

  /* Orca wordmark + accent dot. */
  ctx.fillStyle = "#4D6BFE";
  ctx.beginPath();
  ctx.arc(W / 2 - 34, H - 84, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#FFFFFF";
  ctx.font = "700 32px Inter, 'Noto Sans', sans-serif";
  ctx.fillText("Orca", W / 2 + 10, H - 74);

  /* Export — a tainted canvas throws inside toBlob; that is the graceful
     degradation path back to a plain link share. */
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), "image/png");
    } catch {
      resolve(null);
    }
  });
  if (!blob) return "failed";

  const file = new File([blob], "orca-song-card.png", { type: "image/png" });
  const nav = navigator as Navigator & { canShare?: (data?: ShareData) => boolean };
  if (nav.share && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({
        files: [file],
        title: song.title,
        text: `${song.title} · ${artist}`,
      });
      return "shared";
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return "cancelled";
      /* share failed — fall through to download */
    }
  }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "orca-song-card.png";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    return "downloaded";
  } catch {
    return "failed";
  }
}
