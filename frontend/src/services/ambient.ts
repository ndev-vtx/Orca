/*
 * ambient.ts — Ambient Sound Mixer (v1.6.0).
 *
 * Four procedurally generated soundscapes (zero audio assets, zero network):
 *   rain      — filtered white noise "hiss" with slow gusts
 *   ocean     — brown noise under a slow LFO swell (waves)
 *   cafe      — brown-noise murmur with a gentle mid band
 *   fireplace — low rumble plus randomly scheduled crackle pops
 *
 * Each layer has an independent 0-1 level; the graph is created lazily on
 * the first user gesture (autoplay policy) and the context suspends itself
 * when every level is zero. Intensities persist in localStorage.
 */

export type AmbientLayer = "rain" | "ocean" | "cafe" | "fireplace";

export const AMBIENT_LAYERS: { id: AmbientLayer; label: string; description: string }[] = [
  { id: "rain", label: "Rain", description: "Steady rainfall on a window" },
  { id: "ocean", label: "Ocean waves", description: "Slow surf rolling ashore" },
  { id: "cafe", label: "Cafe", description: "Soft murmur of a quiet coffee shop" },
  { id: "fireplace", label: "Fireplace", description: "Warm crackling fire" },
];

const LEVEL_KEY_PREFIX = "orca.ambient.";

export function loadAmbientLevels(): Record<AmbientLayer, number> {
  const levels: Record<AmbientLayer, number> = { rain: 0, ocean: 0, cafe: 0, fireplace: 0 };
  try {
    for (const { id } of AMBIENT_LAYERS) {
      const raw = localStorage.getItem(LEVEL_KEY_PREFIX + id);
      const parsed = raw === null ? Number.NaN : Number.parseFloat(raw);
      if (!Number.isNaN(parsed)) levels[id] = Math.max(0, Math.min(1, parsed));
    }
  } catch {
    /* defaults */
  }
  return levels;
}

export function saveAmbientLevel(id: AmbientLayer, level: number): void {
  try {
    localStorage.setItem(LEVEL_KEY_PREFIX + id, String(Math.max(0, Math.min(1, level))));
  } catch {
    /* persistence is best-effort */
  }
}

/* ------------------------------------------------------------ noise cores */

function makeNoiseBuffer(ctx: AudioContext, brown: boolean): AudioBuffer {
  const seconds = 4;
  const buffer = ctx.createBuffer(1, ctx.sampleRate * seconds, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < data.length; i += 1) {
    const white = Math.random() * 2 - 1;
    if (brown) {
      // Paul Kellet's economical brown-noise integrator.
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.5;
    } else {
      data[i] = white;
    }
  }
  return buffer;
}

function loopSource(ctx: AudioContext, buffer: AudioBuffer): AudioBufferSourceNode {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  return source;
}

/* ----------------------------------------------------------------- mixer */

interface LayerNodes {
  gain: GainNode;
  stop: () => void;
}

class AmbientMixer {
  private ctx: AudioContext | null = null;
  private layers = new Map<AmbientLayer, LayerNodes>();
  private levels: Record<AmbientLayer, number> = loadAmbientLevels();

  getActiveLevels(): Record<AmbientLayer, number> {
    return { ...this.levels };
  }

  /** Must be called from a user gesture the first time (autoplay policy). */
  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const Ctor: typeof AudioContext | undefined =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio is unavailable");
      this.ctx = new Ctor();
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  private buildLayer(id: AmbientLayer): LayerNodes {
    const ctx = this.ensureContext();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    const stops: (() => void)[] = [];
    const white = makeNoiseBuffer(ctx, false);
    const brown = makeNoiseBuffer(ctx, true);

    if (id === "rain") {
      const src = loopSource(ctx, white);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 900;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 5200;
      // Slow gusts modulating the texture.
      const lfo = ctx.createOscillator();
      lfo.frequency.value = 0.09;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = 0.035;
      lfo.connect(lfoGain).connect(gain.gain);
      src.connect(hp).connect(lp).connect(gain);
      gain.connect(ctx.destination);
      src.start();
      lfo.start();
      stops.push(() => {
        try {
          src.stop();
          lfo.stop();
        } catch {
          /* already stopped */
        }
      });
    } else if (id === "ocean") {
      const src = loopSource(ctx, brown);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 480;
      // Wave swell: 0.07 Hz LFO sweeping the layer gain 0.35 → 1.0.
      const swell = ctx.createOscillator();
      swell.frequency.value = 0.07;
      const swellGain = ctx.createGain();
      swellGain.gain.value = 0.325;
      swell.connect(swellGain).connect(gain.gain);
      gain.gain.value = 0;
      src.connect(lp).connect(gain);
      gain.connect(ctx.destination);
      src.start();
      swell.start();
      stops.push(() => {
        try {
          src.stop();
          swell.stop();
        } catch {
          /* already stopped */
        }
      });
    } else if (id === "cafe") {
      const murmur = loopSource(ctx, brown);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 800;
      const murmurGain = ctx.createGain();
      murmurGain.gain.value = 0.9;
      // Mid clatter band (cups, movement).
      const clatter = loopSource(ctx, white);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.value = 2100;
      bp.Q.value = 0.7;
      const clatterGain = ctx.createGain();
      clatterGain.gain.value = 0.06;
      const wobble = ctx.createOscillator();
      wobble.frequency.value = 0.23;
      const wobbleGain = ctx.createGain();
      wobbleGain.gain.value = 0.03;
      wobble.connect(wobbleGain).connect(clatterGain.gain);
      murmur.connect(lp).connect(murmurGain).connect(gain);
      clatter.connect(bp).connect(clatterGain).connect(gain);
      gain.connect(ctx.destination);
      murmur.start();
      clatter.start();
      wobble.start();
      stops.push(() => {
        try {
          murmur.stop();
          clatter.stop();
          wobble.stop();
        } catch {
          /* already stopped */
        }
      });
    } else {
      // fireplace: brown rumble + scheduled crackle pops.
      const rumble = loopSource(ctx, brown);
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 400;
      const rumbleGain = ctx.createGain();
      rumbleGain.gain.value = 0.85;
      rumble.connect(lp).connect(rumbleGain).connect(gain);
      rumble.start();
      stops.push(() => {
        try {
          rumble.stop();
        } catch {
          /* already stopped */
        }
      });
      const crackleTimer = window.setInterval(() => {
        if (!this.ctx || gain.gain.value <= 0.001) return;
        const popSource = loopSource(ctx, white);
        const hp = ctx.createBiquadFilter();
        hp.type = "highpass";
        hp.frequency.value = 1800;
        const popGain = ctx.createGain();
        const now = this.ctx.currentTime;
        popGain.gain.setValueAtTime(0.0001, now);
        popGain.gain.exponentialRampToValueAtTime(0.25 + Math.random() * 0.3, now + 0.012);
        popGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.05 + Math.random() * 0.09);
        popSource.connect(hp).connect(popGain).connect(gain);
        popSource.start(now, Math.random() * 2);
        popSource.stop(now + 0.2);
      }, 140);
      stops.push(() => window.clearInterval(crackleTimer));
    }

    return { gain, stop: () => stops.forEach((fn) => fn()) };
  }

  setLevel(id: AmbientLayer, level: number): void {
    const clamped = Math.max(0, Math.min(1, level));
    this.levels[id] = clamped;
    saveAmbientLevel(id, clamped);
    if (clamped <= 0) {
      const layer = this.layers.get(id);
      if (layer && this.ctx) {
        layer.gain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.15);
      }
      this.prune();
      return;
    }
    const ctx = this.ensureContext();
    let layer = this.layers.get(id);
    if (!layer) {
      layer = this.buildLayer(id);
      this.layers.set(id, layer);
    }
    // Perceptual curve: the low end of the slider stays useful.
    layer.gain.gain.setTargetAtTime(clamped * clamped * 0.9, ctx.currentTime, 0.12);
  }

  /** Tear down layers that have been silent for a moment. */
  private prune(): void {
    if (!this.ctx) return;
    const allSilent = AMBIENT_LAYERS.every(({ id }) => this.levels[id] <= 0);
    if (!allSilent) return;
    for (const [, layer] of this.layers) layer.stop();
    this.layers.clear();
    const ctx = this.ctx;
    window.setTimeout(() => {
      if (AMBIENT_LAYERS.every(({ id }) => this.levels[id] <= 0) && this.layers.size === 0) {
        void ctx.close().catch(() => undefined);
        if (this.ctx === ctx) this.ctx = null;
      }
    }, 800);
  }

  stopAll(): void {
    for (const { id } of AMBIENT_LAYERS) {
      this.levels[id] = 0;
      saveAmbientLevel(id, 0);
    }
    for (const [, layer] of this.layers) layer.stop();
    this.layers.clear();
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

export const ambientMixer = new AmbientMixer();
