import {
  DEFAULT_MODELS,
  type LiveChoice,
  type QgridSettings,
  type StoredSettings,
  type SummaryChoice,
} from "./types.ts";

export const DEFAULT_SETTINGS: StoredSettings = {
  locale: "en",
  theme: "system",
  style: "seogi",
  depth: 50,
  // On this Mac: no account or key; the model is downloaded once.
  live: { provider: "local", model: DEFAULT_MODELS.live.local },
  // The signed-in ChatGPT plan: no key; until signed in, summaries ask for it.
  summary: { provider: "chatgpt", model: DEFAULT_MODELS.summary.chatgpt },
  // Off until the user enters a server and turns a role on.
  qgrid: {
    url: "",
    live: { on: false, model: DEFAULT_MODELS.live.qgrid },
    summary: { on: false, model: DEFAULT_MODELS.summary.qgrid },
  },
  language: "ko",
  glossary: "",
  recording: { micDeviceId: "", systemAudio: true },
};

/** settings.json as older versions wrote it. */
type Legacy = Omit<Partial<StoredSettings>, "live" | "summary"> & {
  /** Before live captions wrote the record, chunk transcription did. */
  transcription?: { provider: "qgrid" | "openai" };
  /** Before qgrid was an overlay, its server and roles were Seogi's own settings. */
  qgridUrl?: string;
  live?: { provider: LiveChoice["provider"] | "qgrid"; model: string };
  summary?: { provider: SummaryChoice["provider"] | "qgrid"; model: string; effort?: string };
};

/** Brings stored settings up to date; `changed` says the file should be written once. */
export function migrateSettings(stored: Legacy): { settings: StoredSettings; changed: boolean } {
  const { transcription, qgridUrl, live: storedLive, summary: storedSummary, qgrid: storedQgrid, ...rest } = stored;
  let changed = !!transcription || qgridUrl !== undefined;
  // Live captions replaced chunk transcription; on qgrid that means its default caption model.
  const provider = storedLive?.provider ?? transcription?.provider;
  const live = transcription && provider ? { provider, model: DEFAULT_MODELS.live[provider] } : storedLive;
  const qgrid: QgridSettings = { ...(storedQgrid ?? { ...DEFAULT_SETTINGS.qgrid, url: qgridUrl ?? "" }) };
  const settings: StoredSettings = { ...DEFAULT_SETTINGS, ...rest, qgrid };
  // A role handed to qgrid becomes the qgrid overlay, and Seogi's own choice for it the default.
  if (live?.provider === "qgrid") {
    qgrid.live = { on: true, model: live.model };
    changed = true;
  } else if (live?.provider === "local" && live.model === "whisper") {
    // Local Whisper was replaced by Cohere Transcribe 2.
    settings.live = { provider: "local", model: "cohere-2" };
    changed = true;
  } else if (live) settings.live = { provider: live.provider, model: live.model };
  if (storedSummary?.provider === "qgrid") {
    const { model, effort } = storedSummary;
    qgrid.summary = { on: true, model, ...(effort && { effort }) };
    changed = true;
  } else if (storedSummary) settings.summary = { ...storedSummary, provider: storedSummary.provider };
  return { settings, changed };
}

type Choices = Pick<StoredSettings, "live" | "summary" | "qgrid">;

/** qgrid takes a role only while it is set up, turned on for that role, and reachable. */
export const qgridApplies = (s: Choices, role: "live" | "summary", qgridUp: boolean) =>
  !!s.qgrid.url.trim() && s.qgrid[role].on && qgridUp;

const LOCAL_LIVE = new Set(["apple", "cohere-2", "cohere-2-nano"]);

/** Whether a live model id belongs to `provider`: qgrid ids name their vendor ("openai/…"). */
export function liveModelFits(provider: LiveChoice["provider"], model: string) {
  if (provider === "local") return LOCAL_LIVE.has(model);
  if (provider === "qgrid") return model.includes("/");
  return !model.includes("/") && !LOCAL_LIVE.has(model);
}

/**
 * What live captions run on: qgrid's model while qgrid applies, else Seogi's own. A session's own
 * model is used only if it belongs to that provider.
 */
export function effectiveLive(s: Choices, qgridUp: boolean, sessionModel?: string | null): LiveChoice {
  const base: LiveChoice = qgridApplies(s, "live", qgridUp) ? { provider: "qgrid", model: s.qgrid.live.model } : s.live;
  // Local Whisper was replaced by Cohere Transcribe 2.
  const model = sessionModel === "whisper" ? "cohere-2" : sessionModel;
  return model && liveModelFits(base.provider, model) ? { provider: base.provider, model } : base;
}

/** What summaries and translation run on: qgrid's model while qgrid applies, else Seogi's own. */
export function effectiveSummary(s: Choices, qgridUp: boolean): SummaryChoice {
  if (!qgridApplies(s, "summary", qgridUp)) return s.summary;
  const { model, effort } = s.qgrid.summary;
  return { provider: "qgrid", model, ...(effort && { effort }) };
}
