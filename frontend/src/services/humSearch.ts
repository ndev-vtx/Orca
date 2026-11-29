/*
 * humSearch.ts — Hum / Sound Search hook (v1.6.0, intentionally a stub).
 *
 * The UI trigger (microphone button on Search) and the provider contract
 * are wired; the actual recognition calls wait for an API key. Pick one of
 * the providers below and set its env/backend config:
 *
 *   AudD        (https://audd.io)        — simplest: POST audio → JSON.
 *                                          Free tier ~10 req/day; ~$2/1000
 *                                          requests. Best fit for Orca.
 *   ACRCloud    (https://acrcloud.com)   — industry standard; free tier,
 *                                          requires signing + a hosted
 *                                          access key/secret pair.
 *   AcoustID    (https://acoustid.org)   — fingerprint (chromaprint) based;
 *                                          free with an application API key,
 *                                          needs client-side fingerprinting.
 *
 * All three would be called from the Orca backend (keys never reach the
 * browser) via a future POST /api/hum endpoint that accepts the recorded
 * audio blob and returns SongDto[].
 */
import type { SongDto } from "../types";

export type HumProviderId = "audd" | "acrcloud" | "acoustid";

export interface HumProviderInfo {
  id: HumProviderId;
  name: string;
  description: string;
  keyUrl: string;
}

export const HUM_PROVIDERS: HumProviderInfo[] = [
  {
    id: "audd",
    name: "AudD",
    description:
      "Simplest to plug in — send recorded audio, get back title/artist. Free tier \u2248 10 requests/day, then pay-as-you-go.",
    keyUrl: "https://audd.io/",
  },
  {
    id: "acrcloud",
    name: "ACRCloud",
    description:
      "Industry-grade recognition with a generous free tier. Requires an account, access key + secret (server-side).",
    keyUrl: "https://www.acrcloud.com/music-recognition/",
  },
  {
    id: "acoustid",
    name: "AcoustID",
    description:
      "Open fingerprint database (chromaprint). Free with an application key; needs client-side fingerprinting.",
    keyUrl: "https://acoustid.org/",
  },
];

export type HumSearchStatus = "not_configured" | "ok" | "no_match" | "error";

export interface HumSearchResult {
  status: HumSearchStatus;
  message: string;
  matches: SongDto[];
}

export interface HumSearchProvider {
  id: HumProviderId;
  isConfigured(): boolean;
  search(audio: Blob): Promise<HumSearchResult>;
}

/**
 * Placeholder provider: always reports not_configured. Once a key lands in
 * the backend env, swap this for a real implementation that POSTs the blob
 * to the Orca backend. The UI sheet renders this state honestly.
 */
const stubProvider = (info: HumProviderInfo): HumSearchProvider => ({
  id: info.id,
  isConfigured: () => false,
  search: async () => ({
    status: "not_configured",
    message: `${info.name} isn't connected yet \u2014 pick a provider and add its API key to enable hum search.`,
    matches: [],
  }),
});

export const humSearchProviders: HumSearchProvider[] = HUM_PROVIDERS.map(stubProvider);

export const humSearch = {
  isConfigured(): boolean {
    return humSearchProviders.some((p) => p.isConfigured());
  },
  async search(audio: Blob): Promise<HumSearchResult> {
    const provider = humSearchProviders.find((p) => p.isConfigured());
    if (!provider) {
      return {
        status: "not_configured",
        message:
          "Hum search isn't connected yet \u2014 pick a provider (AudD, ACRCloud or AcoustID) in the sheet and add its API key.",
        matches: [],
      };
    }
    return provider.search(audio);
  },
};
