/*
 * AmbientMixer — Settings panel for the Ambient Sound Mixer (v1.6.0).
 * Four independent procedural layers (rain / ocean / cafe / fireplace)
 * mixed alongside the music; levels persist and survive reloads.
 */
import { useState } from "react";
import { AMBIENT_LAYERS, ambientMixer, loadAmbientLevels, type AmbientLayer } from "../services/ambient";
import { usePlayerStore } from "../state/player";

export default function AmbientMixer() {
  const notify = usePlayerStore((s) => s.notify);
  const [levels, setLevels] = useState(() => loadAmbientLevels());
  const anyOn = AMBIENT_LAYERS.some(({ id }) => levels[id] > 0);

  const setLevel = (id: AmbientLayer, value: number) => {
    setLevels((prev) => ({ ...prev, [id]: value }));
    try {
      ambientMixer.setLevel(id, value);
    } catch {
      notify("Ambient sound isn't supported in this browser");
    }
  };

  return (
    <section className="settings__section">
      <h2 className="settings__heading">Ambient Sound Mixer</h2>
      <p className="settings__hint">
        Layer gentle soundscapes over your music — each one has its own volume and remembers its
        level.
      </p>
      <div className="ambient__grid">
        {AMBIENT_LAYERS.map(({ id, label, description }) => (
          <label key={id} className="ambient__layer">
            <span className="ambient__layer-head">
              <span className="ambient__layer-name">{label}</span>
              <span className="ambient__layer-desc">{description}</span>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(levels[id] * 100)}
              onChange={(e) => setLevel(id, Number(e.target.value) / 100)}
              aria-label={`${label} volume`}
            />
            <span className="ambient__layer-value">{Math.round(levels[id] * 100)}%</span>
          </label>
        ))}
      </div>
      {anyOn && (
        <div className="settings__actions">
          <button
            className="settings__danger"
            onClick={() => {
              ambientMixer.stopAll();
              setLevels({ rain: 0, ocean: 0, cafe: 0, fireplace: 0 });
              notify("Ambient mixer off");
            }}
          >
            Turn off all ambience
          </button>
        </div>
      )}
    </section>
  );
}
