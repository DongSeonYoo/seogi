import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, Menu, protocol, session, shell, systemPreferences } from "electron";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { rm } from "node:fs/promises";
import path from "node:path";
import { GPT_LIVE_MODEL, GPT_LIVE_TAIL_MS, IMPORT_CHUNK_SEC, LIVE_TEST_ID, type LiveChoice, type LiveEvent, type LiveView } from "../shared/types";
import type {
  AppInfo,
  AudioRef,
  Chunk,
  ConnectionRole,
  KeyName,
  LibraryOp,
  LibraryView,
  LocalDownloadModel,
  MenuSpec,
  ModelRole,
  ImportProgress,
  StorageInfo,
  StoredSettings,
  Track,
} from "../shared/types";
import { INTL_LOCALE, showStored, storedMessage, translator, type Locale } from "../shared/i18n";
import { clockSeconds, meetingDocument, speakerKey, summaryMarkdown } from "../shared/summary";
import { joinSplitSentences } from "../shared/transcript";
import { glossaryPrompt, glossaryTerms, isPromptEcho, splitUtterances } from "./transcription";
import { openDb } from "./db";
import { History, perform } from "./library";
import { diarize, stopDiarize } from "./diarize";
import { cleanModelDownloads, ensureModels } from "./modelFiles";
import { embedVoice } from "./voices";
import { assignSpeakers, AudioRing, cleanTurns, nameBetween, speakerTurns, VoiceBook } from "./speakers";
import { LiveCaptions, openLiveStream } from "./live";
import { openLocalStream } from "./localSpeech";
import { signInChatGPT, signOutChatGPT } from "./chatgpt";
import { openCohereStream, stopCohere } from "./cohere";
import { downloadModel, isCohereModel, modelReady, setModelsDir } from "./localModels";
import { appMenu } from "./menu";
import { listModels, qgridUp } from "./models";
import { effectiveLive } from "../shared/settings";
import { openSettings } from "./settings";
import { CHUNK_FILE, ChunkIndex, playbackResponse } from "./playback";
import { SAMPLE_RATE, toFloat32, toWav } from "./wav";
import { cleanCaption, inLanguage } from "../shared/text";

// Pinned to the original name so meetings and keys survive any change to the display name.
// Unpackaged runs (pnpm dev) get their own folder so they never touch the installed app's data.
const dataDir = path.join(app.getPath("appData"), app.isPackaged ? "Seogi" : "Seogi-dev");
app.setPath("userData", dataDir);
const audioDir = path.join(dataDir, "meetings");
const chunkIndex = new ChunkIndex();
const modelsDir = path.join(dataDir, "models");
setModelsDir(modelsDir, app.isPackaged);
/** Lines per translation request: one or two while recording; a finished meeting goes in these steps. */
const TRANSLATE_BATCH = 20;
let aiModule: Promise<typeof import("./ai")> | undefined;
const loadAI = () => aiModule ??= import("./ai");
let win: BrowserWindow | null = null;
let settingsWin: BrowserWindow | null = null;

/** Shared settings and library events go to both windows. */
const broadcast = (channel: string, ...args: unknown[]) =>
  BrowserWindow.getAllWindows().forEach((w) => w.webContents.send(channel, ...args));

// Playback chunks are served to the renderer as seogi-audio://audio/<meetingId>/<file>.
const AUDIO_SCHEME = "seogi-audio";
/** Imported files are transcribed this many turns at once. */
const IMPORT_PARALLEL = 5;
/** Audio added either side of a speaker turn before it is transcribed. */
const TURN_PAD_SEC = 0.2;
/** How far before a line's time its playback starts. */
const PLAYBACK_LEAD_SEC = 1;
/**
 * seogi://meeting/51?t=12:34 opens a meeting at a line: the links the seogi command and agents
 * cite. One that starts the app waits until the window asks for it (takeLink).
 */
type Link = { id: number; sec?: number };
let pendingLink: Link | null = null;
function parseLink(url: string): Link | null {
  const u = URL.parse(url);
  const id = Number(u?.pathname.slice(1));
  if (u?.host !== "meeting" || !Number.isInteger(id)) return null;
  const sec = clockSeconds(u.searchParams.get("t") ?? "");
  return { id, ...(Number.isFinite(sec) && u.searchParams.has("t") && { sec }) };
}
app.on("open-url", (e, url) => {
  e.preventDefault();
  const link = parseLink(url);
  if (!link) return;
  if (!win) return void (pendingLink = link);
  win.show();
  win.webContents.send("open-link", link);
});

/**
 * Links the seogi command and the agent skill (skills/seogi) to the app's own copies, so a new
 * version updates them. Only links are replaced; a file or folder of the user's stays.
 */
function installForAgents(t: ReturnType<typeof translator>) {
  const res = process.resourcesPath;
  const links: [string, string][] = [
    [path.join(res, "bin", "seogi"), path.join(homedir(), ".local", "bin", "seogi")],
    [path.join(res, "skill"), path.join(homedir(), ".agents", "skills", "seogi")],
    ...(existsSync(path.join(homedir(), ".claude")) ? [[path.join(res, "skill"), path.join(homedir(), ".claude", "skills", "seogi")] as [string, string]] : []),
  ];
  const done: string[] = [];
  const kept: string[] = [];
  for (const [target, at] of links) {
    const shown = at.replace(homedir(), "~");
    const existing = lstatSync(at, { throwIfNoEntry: false });
    if (existing && !existing.isSymbolicLink()) {
      kept.push(shown);
      continue;
    }
    mkdirSync(path.dirname(at), { recursive: true });
    rmSync(at, { force: true });
    symlinkSync(target, at);
    done.push(shown);
  }
  void dialog.showMessageBox({
    message: t("agents.installed"),
    detail: [done.join("\n"), kept.length ? t("agents.kept", { paths: kept.join(", ") }) : "", t("agents.path")].filter(Boolean).join("\n\n"),
  });
}

protocol.registerSchemesAsPrivileged([
  { scheme: AUDIO_SCHEME, privileges: { stream: true, supportFetchAPI: true } },
]);

app.whenReady().then(async () => {
  const settings = await openSettings(dataDir);
  /** Messages in the UI language the user picked; read each time so a change applies at once. */
  const tr = () => translator(settings.get().locale);
  const db = openDb(path.join(dataDir, "seogi.db"), storedMessage("error.appQuit"));
  const history = new History();
  const notify = (id: number) => broadcast("meeting-changed", id);
  function storeUtterances(id: number, track: Track, all: (Parameters<typeof db.addUtterances>[2][number] & { endSec?: number })[]) {
    const segments = all.flatMap((s) => {
      const text = cleanCaption(s.text);
      return text ? [{ ...s, text }] : [];
    });
    const rows = db.addUtterances(id, track, segments);
    if (rows.length) win?.webContents.send("utterances-added", id, rows);
    if (rows.length) translateMeeting(id);
    // The other side's voices are told apart as they speak (see placeVoices).
    if (track === "system" && live.has(id))
      void nameVoices(id, rows.map((r, i) => ({ id: r.id, startSec: r.startSec, endSec: segments[i]?.endSec })));
  }

  /**
   * Live naming of the other side's voices: a line the user names during a recording enrolls its
   * audio under that name (a speaker number); later lines that sound alike enough take it. The
   * book lasts until the meeting ends, across pauses.
   */
  const voiceBook = new Map<number, VoiceBook>();
  async function voiceOf(entry: LiveSession, startSec: number, endSec: number) {
    const audio = entry.voice.slice(startSec - entry.offsetSec, endSec - entry.offsetSec);
    return audio && embedVoice(audio, (await speakerModels()).embedding);
  }
  /** One naming pass at a time per meeting, so two lines of a new voice cannot each start one. */
  const naming = new Map<number, Promise<void>>();
  function nameVoices(id: number, lines: { id: number; startSec: number; endSec?: number }[]) {
    const run = (naming.get(id) ?? Promise.resolve()).then(() => placeVoices(id, lines));
    naming.set(id, run);
    return run;
  }
  async function placeVoices(id: number, lines: { id: number; startSec: number; endSec?: number }[]) {
    const named = new Map<number, number>();
    for (const line of lines) {
      const entry = live.get(id);
      if (!entry) return;
      const book = voiceBook.get(id) ?? new VoiceBook();
      voiceBook.set(id, book);
      try {
        const v = await voiceOf(entry, line.startSec, line.endSec ?? line.startSec + 6);
        if (!v) continue;
        // A line of unknown length can join a voice but not start one.
        const sec = line.endSec === undefined ? 0 : line.endSec - line.startSec;
        const placed = book.place(line.id, v, sec, () => {
          const m = db.getMeeting(id);
          const used = [...(m?.utterances.map((u) => u.speaker ?? 0) ?? []), ...Object.keys(m?.speakerNames ?? {}).map(Number).filter(Boolean), ...book.keys()];
          return Math.max(0, ...used) + 1;
        });
        for (const [l, speaker] of placed) named.set(l, speaker);
      } catch (e) {
        console.warn("[seogi] voice naming failed:", e);
        return;
      }
    }
    const others = db.getMeeting(id)?.utterances.filter((u) => u.track === "system") ?? [];
    for (const [line, speaker] of nameBetween(others.map((u) => ({ ...u, speaker: named.get(u.id) ?? u.speaker }))))
      named.set(line, speaker);
    if (!named.size) return;
    db.setSpeakers(id, named);
    notify(id);
  }
  /**
   * Lines not yet in the meeting's translation language get one as soon as they are stored: each
   * batch is its own request, so a new line does not wait for the one before. A failed request
   * leaves its lines for the next run.
   */
  const translating = new Set<number>(); // line ids with a request out
  function translateMeeting(id: number) {
    const m = db.getMeeting(id);
    const lang = m?.translateTo;
    if (!m || !lang) return;
    const todo = m.utterances.filter((u) => !u.translation && !translating.has(u.id) && !inLanguage(u.text, lang));
    for (let i = 0; i < todo.length; i += TRANSLATE_BATCH) {
      const part = todo.slice(i, i + TRANSLATE_BATCH);
      const before = m.utterances.filter((u) => u.startSec < part[0].startSec).slice(-3).map((u) => u.text);
      for (const u of part) translating.add(u.id);
      void loadAI()
        .then(({ translateLines }) => translateLines(settings, part.map((u) => u.text), before, lang, glossaryFor(id)))
        .then((out) => {
          const done = part.flatMap((u, k) => (out[k]?.trim() ? [{ ...u, translation: out[k].trim() }] : []));
          const kept = db.setTranslations(id, done);
          notify(id);
          return kept < done.length; // a line was corrected while it was being translated
        })
        .catch((e) => console.warn("[seogi] translation failed:", e))
        .then((again) => {
          part.forEach((u) => translating.delete(u.id));
          if (again) translateMeeting(id);
        });
    }
  }

  /** A hand correction of a stored line, undoable (⌘Z) like library changes. */
  function editLine(meetingId: number, id: number, text: string, joined: number[] = []) {
    const before = db.linesById(meetingId, [id, ...joined]);
    if (!before.length) return;
    const redo = () => {
      db.editUtterance(meetingId, id, text, joined);
      translateMeeting(meetingId); // the corrected line's translation is redone
    };
    redo();
    history.push({ label: (t) => t("undo.editLine"), redo, undo: () => db.restoreLines(meetingId, before) });
    rebuildMenu();
    notify(meetingId);
  }

  async function nameVoice(meetingId: number, utteranceId: number, name: string) {
    const m = db.getMeeting(meetingId);
    const u = m?.utterances.find((x) => x.id === utteranceId);
    const entry = live.get(meetingId);
    name = name.trim();
    // After the recording, or for the recorder's own track, a name is the whole voice's.
    if (!m || !u || !entry || u.track !== "system" || !name) {
      if (!m || !u) return;
      const key = speakerKey(u);
      const before = m.speakerNames[key] ?? "";
      const redo = () => db.setSpeakerName(meetingId, key, name);
      redo();
      history.push({ label: (t) => t("undo.renameSpeaker"), redo, undo: () => db.setSpeakerName(meetingId, key, before) });
      rebuildMenu();
      return notify(meetingId);
    }
    // During it, a name given to a voice told apart names all of it; a name another voice has
    // already joins the two (one person heard as two); a line of no voice yet starts one.
    const known = Object.entries(m.speakerNames).find(([key, given]) => given === name && /^\d+$/.test(key));
    const used = [...m.utterances.map((x) => x.speaker ?? 0), ...Object.keys(m.speakerNames).map(Number).filter(Boolean)];
    const speaker = known ? Number(known[0]) : u.speaker ?? Math.max(0, ...used, ...(voiceBook.get(meetingId)?.keys() ?? [])) + 1;
    const book = voiceBook.get(meetingId) ?? new VoiceBook();
    voiceBook.set(meetingId, book);
    if (u.speaker && u.speaker !== speaker) {
      db.setSpeakers(meetingId, new Map(m.utterances.filter((x) => x.speaker === u.speaker).map((x) => [x.id, speaker])));
      db.setSpeakerName(meetingId, String(u.speaker), "");
      book.merge(u.speaker, speaker);
    }
    db.setSpeakerName(meetingId, String(speaker), name);
    db.setSpeakers(meetingId, new Map([[u.id, speaker]]));
    notify(meetingId);
    const others = m.utterances.filter((x) => x.track === "system");
    const next = others.find((x) => x.startSec > u.startSec)?.startSec ?? u.startSec + 8;
    try {
      const v = await voiceOf(entry, u.startSec, Math.min(next, u.startSec + 8));
      if (!v) return;
      book.add(speaker, v);
    } catch (e) {
      return console.warn("[seogi] voice enrolment failed:", e);
    }
    // Lines still unnamed from the last few minutes may be this voice too.
    const unnamed = others.filter((x) => !x.speaker && x.id !== u.id);
    await nameVoices(meetingId, unnamed.map((x, i) => ({ id: x.id, startSec: x.startSec, endSec: unnamed[i + 1]?.startSec })));
  }
  let menuState: { disabled: Set<string>; labels: Record<string, string> } = { disabled: new Set(), labels: {} };
  const rebuildMenu = () =>
    Menu.setApplicationMenu(appMenu(history, sendAction, openSettingsWindow, tr(), menuState.disabled, menuState.labels, app.isPackaged ? () => installForAgents(tr()) : undefined));
  ipcMain.on("menuState", (_e, disabled: string[], labels: Record<string, string>) => {
    const same =
      disabled.length === menuState.disabled.size &&
      disabled.every((id) => menuState.disabled.has(id)) &&
      JSON.stringify(labels) === JSON.stringify(menuState.labels);
    if (same) return;
    menuState = { disabled: new Set(disabled), labels };
    rebuildMenu();
  });
  /** -1: a library change (folders, stars, deletes) that any list may show. */
  const libraryChanged = () => {
    notify(-1);
    rebuildMenu();
  };

  // Deleted meetings stay restorable (⌘Z) until quit; then rows and audio go for good.
  const pendingAudio = db.purgeDeleted();
  async function removeAudio(ids: number[], quitting = false) {
    for (const id of ids) {
      try {
        const dir = path.join(audioDir, String(id));
        const options = { recursive: true, force: true };
        if (quitting) rmSync(dir, options);
        else await rm(dir, options);
        db.audioRemoved(id);
      } catch (error) {
        console.warn("[seogi] audio deletion will be retried:", id, error);
      }
    }
  }
  app.on("before-quit", () => {
    void removeAudio(db.purgeDeleted(), true);
    void stopCohere();
    void stopDiarize();
  });

  /** `tailMs`: how long a stop waits for captions the renderer still sends (GPT-Live). */
  type LiveSession = {
    captions: LiveCaptions; tailMs: number; token?: number;
    /** Audio recorded before this stretch (a paused meeting resumed); added to every caption time. */
    offsetSec: number;
    /** What this session runs on; its opening audio is transcribed with the same provider. */
    choice: LiveChoice;
    /** GPT-Live: captions come from the renderer's WebRTC sessions. */
    rendererDriven: boolean;
    /** The other side's recent audio, for naming voices live. */
    voice: AudioRing;
    openings: Set<Promise<void>>; abort: AbortController; openingError: string | null;
    stopping?: Promise<void>;
  };
  const live = new Map<number, LiveSession>();
  let testToken = 0;
  const sessionFor = (id: number, token?: number) => {
    const entry = live.get(id);
    return entry?.token === token ? entry : undefined;
  };
  function openSettingsWindow() {
    showSettingsWindow(() => {
      live.get(LIVE_TEST_ID)?.abort.abort();
      void stopLive(LIVE_TEST_ID);
    });
  }
  const shifted = (view: LiveView, by: number): LiveView =>
    by ? { ...view, lines: view.lines.map((l) => ({ ...l, startSec: l.startSec + by })) } : view;
  /** Errors may be stored messages (opening audio, a missing Cohere model): worded here. */
  const viewOf = (entry: LiveSession): LiveView => {
    const view = shifted(entry.captions.view(), entry.offsetSec);
    const error = entry.openingError ?? view.error;
    return { ...view, error: error && showStored(error, tr()) };
  };
  const sendLive = (id: number, token?: number) => {
    const entry = sessionFor(id, token);
    if (entry) (id === LIVE_TEST_ID ? settingsWin : win)?.webContents.send("live", id, viewOf(entry), token);
  };

  /**
   * Live captions are the meeting record: each finished segment is stored as it comes. The settings
   * test (LIVE_TEST_ID) stores nothing. `choice` comes from liveChoice, or the test's pick.
   */
  function startLive(id: number, choice: LiveChoice, token?: number, offsetSec = 0) {
    const s = settings.get();
    const { provider, model } = choice;
    const glossary = glossaryFor(id);
    const language = s.language === "auto" ? undefined : s.language;
    // Whisper models take no prompt (qgrid rejects it for gpt-realtime-whisper).
    const prompt = glossary.trim() && !model.includes("whisper") ? glossaryPrompt(s.language, glossary) : undefined;
    // GPT-Live runs over WebRTC in the renderer, which sends its events here (liveEvent).
    const rendererDriven = provider === "qgrid" && model === GPT_LIVE_MODEL;
    const captions = new LiveCaptions(
      (onEvent) =>
        provider === "local"
          ? isCohereModel(model)
            ? openCohereStream(model, s.language, onEvent)
            : openLocalStream(s.language, glossaryTerms(glossary), onEvent)
          : openLiveStream(
              provider === "qgrid"
                ? { provider: "qgrid", url: s.qgrid.url, model, language, prompt, t: tr() }
                : { provider: "openai", apiKey: settings.key("openai"), model, language, prompt, t: tr() },
              onEvent,
            ),
      () => sendLive(id, token),
      id === LIVE_TEST_ID
        ? null
        : (track, segment) => {
            // GPT-Live gets no transcription prompt, so it has nothing to echo.
            if (prompt && !rendererDriven && isPromptEcho(segment.text, prompt)) return;
            storeUtterances(id, track, [{ ...segment, startSec: segment.startSec + offsetSec, endSec: segment.endSec && segment.endSec + offsetSec }]);
          },
      // GPT-Live turns arrive cut into sentences already; streamed pieces end at any short pause.
      !rendererDriven,
    );
    live.set(id, {
      captions, token, offsetSec, choice, rendererDriven, voice: new AudioRing(), tailMs: rendererDriven ? GPT_LIVE_TAIL_MS + 1000 : 0,
      openings: new Set(), abort: new AbortController(), openingError: null,
    });
  }

  /** A session's glossary overrides the shared one; the settings test uses the shared one. */
  function glossaryFor(id: number) {
    return (id !== LIVE_TEST_ID && db.sessionOptions(id).glossary) || settings.get().glossary;
  }
  /**
   * What a recording of `id` runs on: qgrid's model while qgrid is on and reachable, else Seogi's
   * own, or the session's own model when it fits. Resolved once, before the session starts, and
   * returned to the renderer, which runs GPT-Live itself. With qgrid off, nothing is asked.
   */
  async function liveChoice(id: number): Promise<LiveChoice> {
    const s = settings.get();
    const up = s.qgrid.live.on && (await qgridUp(s.qgrid.url));
    return effectiveLive(s, up, db.sessionOptions(id).liveModel);
  }

  /** Audio is kept for playback only; the transcript comes from the live captions. */
  function saveChunk(chunk: Chunk) {
    const { meetingId, track, startSec } = chunk;
    const dir = path.join(audioDir, String(meetingId));
    mkdirSync(dir, { recursive: true });
    const name = `${track}-${startSec.toFixed(1)}`;
    if ("ogg" in chunk) writeFileSync(path.join(dir, name + ".ogg"), chunk.ogg);
    else writeFileSync(path.join(dir, name + ".wav"), toWav(chunk.pcm));
    chunkIndex.invalidate(meetingId);
  }

  /** A provider can hang even after cancellation. Ignore its late result once the deadline passes. */
  async function drainOpenings(entry: LiveSession) {
    if (!entry.openings.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(entry.openings),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            entry.openingError = storedMessage("error.openingTimeout");
            entry.abort.abort();
            resolve();
          }, 20_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function stopLive(id: number) {
    const entry = live.get(id);
    if (!entry) return null;
    await (entry.stopping ??= Promise.all([entry.captions.stop(entry.tailMs), drainOpenings(entry)]).then(() => {
      if (live.get(id) !== entry) return;
      sendLive(id, entry.token);
      live.delete(id);
      if (id !== LIVE_TEST_ID) win?.webContents.send("live", id, { lines: [], error: null });
    }));
    return entry.openingError ?? entry.captions.lastGap ?? (entry.captions.drops ? storedMessage("error.captionsDropped", { n: entry.captions.drops }) : null);
  }

  /** Caption trouble in a paused stretch, reported when the meeting ends. */
  const pausedErrors = new Map<number, string>();
  /** Ends a recording once its last captions are stored; summarizing is a separate step. */
  async function finish(id: number) {
    db.setStatus(id, "processing");
    notify(id);
    const error = (await stopLive(id)) ?? pausedErrors.get(id) ?? null;
    pausedErrors.delete(id);
    voiceBook.delete(id);
    naming.delete(id);
    db.clampUtterances(id);
    if (db.hasUtterances(id)) db.setStatus(id, "done", error);
    else db.setStatus(id, "error", error ?? storedMessage("error.nothingTranscribed"));
    notify(id);
  }

  /** Writes the summary on request, with `model` or the one in Settings. */
  async function summarizeMeeting(id: number, model?: string): Promise<{ ok: true } | { ok: false; error: string }> {
    try {
      const m = db.getMeeting(id);
      if (!m?.utterances.length) throw new Error(tr()("error.nothingTranscribed"));
      const transcript = joinSplitSentences(m.utterances);
      const { summarize } = await loadAI();
      const s = await summarize(settings, transcript, glossaryFor(id), model, m.speakerNames);
      db.setSummary(id, s.title, summaryMarkdown(s, tr()));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: showStored(e instanceof Error ? e.message : String(e), tr()) };
    } finally {
      notify(id);
    }
  }

  db.migrateSummaries(tr());

  ipcMain.handle("listMeetings", (_e, view: LibraryView, query?: string) => db.listMeetings(view, query));
  ipcMain.handle("search", (_e, query: string) => db.search(query));
  ipcMain.handle("library", () => ({ counts: db.counts(), folders: db.listFolders() }));
  ipcMain.handle("perform", (_e, op: LibraryOp) => {
    const result = perform(db, history, op, tr());
    if (result.ok) libraryChanged();
    return result;
  });
  for (const kind of ["undo", "redo"] as const)
    ipcMain.handle(kind, () => {
      const label = history[kind](tr());
      if (label) libraryChanged();
      return label;
    });
  ipcMain.handle("showMenu", (e, items: MenuSpec[]) => popupMenu(e.sender, items));
  ipcMain.on("openSettings", () => openSettingsWindow());
  ipcMain.handle("accentColor", accentColor);
  ipcMain.handle("getMeeting", (_e, id: number) => db.getMeeting(id));
  ipcMain.handle("createMeeting", (_e, folderId?: number | null) => {
    const { locale } = settings.get();
    const date = new Date().toLocaleString(INTL_LOCALE[locale], { dateStyle: "short", timeStyle: "short" });
    const id = db.createMeeting(translator(locale)("meeting.defaultTitle", { date }), folderId ?? null);
    notify(id);
    return id;
  });
  // Each start resolves its choice first, then checks and starts with no await in between.
  ipcMain.handle("startMeeting", async (_e, id: number) => {
    const choice = await liveChoice(id);
    if (!db.startRecording(id)) return null;
    startLive(id, choice);
    notify(id);
    return choice;
  });
  // An audio file dropped on an unrecorded session, decoded by the renderer to 16 kHz mono. It is
  // one mixed track, kept as "system" (the other side), since nobody in it is the person at this
  // Mac. Speakers are told apart first and each speaker turn is transcribed on its own, so every
  // line gets its voice and the time that voice started; without diarization (no model, no
  // network) it falls back to plain 30 s windows with no speakers.
  const importProgress = (id: number, p: ImportProgress | null) => broadcast("import-progress", id, p);
  /** Who spoke when, with the "models" phase shown only while the model downloads. */
  async function speakersOf(id: number, samples: Float32Array) {
    if (!modelReady("nemotron-diar")) {
      importProgress(id, { phase: "models" });
      await downloadModel("nemotron-diar");
    }
    importProgress(id, { phase: "speakers" });
    return diarize(samples);
  }
  // The embedding model that names the other side's voices while recording.
  let loadingModels: ReturnType<typeof ensureModels> | undefined;
  const speakerModels = () =>
    (loadingModels ??= ensureModels(modelsDir).finally(() => {
      loadingModels = undefined;
      cleanModelDownloads(modelsDir);
    }));
  async function importFile(id: number, pcm: Int16Array, language: string, ogg: (Uint8Array | null)[]) {
    const durationSec = pcm.length / SAMPLE_RATE;
    const chunkSamples = IMPORT_CHUNK_SEC * SAMPLE_RATE;
    for (let at = 0; at < pcm.length; at += chunkSamples) {
      const encoded = ogg[at / chunkSamples];
      const data = encoded ? { ogg: encoded } : { pcm: pcm.subarray(at, at + chunkSamples) };
      saveChunk({ meetingId: id, track: "system", startSec: at / SAMPLE_RATE, ...data });
    }

    let turns: { start: number; end: number; speaker?: number }[];
    try {
      turns = speakerTurns(cleanTurns(await speakersOf(id, toFloat32(pcm))));
    } catch (e) {
      console.warn("[seogi] diarization unavailable, importing without speakers:", e);
      turns = [];
      for (let t = 0; t < durationSec; t += IMPORT_CHUNK_SEC) turns.push({ start: t, end: Math.min(durationSec, t + IMPORT_CHUNK_SEC) });
    }

    let done = 0;
    let error: string | null = null;
    const glossary = glossaryFor(id);
    const choice = await liveChoice(id);
    const worker = async () => {
      for (let turn = turns.shift(); turn; turn = turns.shift()) {
        // A little audio either side, so the first and last words are not clipped.
        const from = Math.max(0, Math.floor((turn.start - TURN_PAD_SEC) * SAMPLE_RATE));
        const to = Math.min(pcm.length, Math.ceil((turn.end + TURN_PAD_SEC) * SAMPLE_RATE));
        try {
          const { transcribeFile } = await loadAI();
          const t = await transcribeFile(settings, choice, toWav(pcm.subarray(from, to)), glossary, language);
          if (t.text)
            storeUtterances(
              id,
              "system",
              splitUtterances(t, from / SAMPLE_RATE, (to - from) / SAMPLE_RATE).map((u) => ({ ...u, speaker: turn.speaker })),
            );
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
        importProgress(id, { phase: "transcribe", done: ++done, total });
      }
    };
    const total = turns.length;
    importProgress(id, { phase: "transcribe", done, total });
    await Promise.all(Array.from({ length: IMPORT_PARALLEL }, worker));
    db.finishImport(id, durationSec, error);
    importProgress(id, null);
    notify(id);
  }
  ipcMain.handle("importFile", (_e, id: number, pcm: Int16Array, language: string, ogg: (Uint8Array | null)[]) => {
    if (!db.startImport(id)) return false;
    notify(id);
    void importFile(id, pcm, language, ogg);
    return true;
  });
  ipcMain.handle("transcribeOpening", async (_e, id: number, track: Track, pcm: Int16Array, token?: number) => {
    const entry = sessionFor(id, token);
    if (!entry || entry.stopping) return;
    const work = loadAI().then(({ transcribeFile }) =>
      transcribeFile(settings, entry.choice, toWav(pcm), glossaryFor(id), undefined, entry.abort.signal))
      .then((t) => {
        if (!t.text || live.get(id) !== entry || entry.abort.signal.aborted) return;
        const lines = splitUtterances(t, entry.offsetSec, pcm.length / SAMPLE_RATE);
        if (id !== LIVE_TEST_ID) return storeUtterances(id, track, lines);
        lines.forEach((line, i) => entry.captions.onEvent(track, {
          type: "segment", id: `opening-${i}`, ...line, endSec: lines[i + 1]?.startSec ?? pcm.length / SAMPLE_RATE,
        }));
      })
      .catch((e) => {
        if (entry.abort.signal.aborted) return;
        entry.openingError = storedMessage("error.openingAudio", { reason: e instanceof Error ? e.message : String(e) });
        sendLive(id, token);
      });
    entry.openings.add(work);
    try { await work; } finally { entry.openings.delete(work); }
  });
  ipcMain.handle("abortMeeting", async (_e, id: number) => {
    await stopLive(id);
    db.setStatus(id, "new");
    notify(id);
  });
  ipcMain.handle("startLiveTest", (_e, choice: LiveChoice) => {
    const previous = live.get(LIVE_TEST_ID);
    previous?.abort.abort();
    void stopLive(LIVE_TEST_ID);
    const token = ++testToken;
    startLive(LIVE_TEST_ID, choice, token);
    return token;
  });
  ipcMain.handle("stopLiveTest", async (_e, token: number) => {
    if (sessionFor(LIVE_TEST_ID, token)) await stopLive(LIVE_TEST_ID);
  });
  ipcMain.handle("liveView", (_e, id: number) => {
    const entry = id === LIVE_TEST_ID ? undefined : live.get(id);
    return entry ? viewOf(entry) : null;
  });
  ipcMain.on("liveAudio", (_e, id: number, track: Track, pcm: Int16Array, token?: number) => {
    const entry = sessionFor(id, token);
    entry?.captions.audio(track, pcm);
    if (track === "system") entry?.voice.push(pcm);
  });
  // GPT-Live sends no PCM for captions, so the other side's audio comes separately for voices.
  ipcMain.on("voiceAudio", (_e, id: number, pcm: Int16Array) => live.get(id)?.voice.push(pcm));
  // Correcting a line still being spoken (see LiveCaptions.hold/fix). A line that finished and was
  // stored meanwhile is corrected where it is stored: its track's latest line with that word.
  ipcMain.on("holdDraft", (_e, id: number, key: string) => live.get(id)?.captions.hold(key));
  ipcMain.on("releaseDraft", (_e, id: number, key: string) => live.get(id)?.captions.release(key));
  ipcMain.handle("fixDraft", (_e, id: number, key: string, index: number, from: string, to: string) => {
    if (!to.trim() || from === to || live.get(id)?.captions.fix(key, index, from, to)) return;
    const track = key.split(":")[0];
    const line = db.getMeeting(id)?.utterances.findLast((u) => u.track === track && u.text.includes(from));
    if (line) editLine(id, line.id, line.text.replace(from, to));
  });
  ipcMain.handle("nameVoice", (_e, meetingId: number, utteranceId: number, name: string) => nameVoice(meetingId, utteranceId, name));
  ipcMain.on("liveEvent", (_e, id: number, track: Track, event: LiveEvent, token?: number) => sessionFor(id, token)?.captions.onEvent(track, event));
  ipcMain.handle("setSessionOptions", (_e, id: number, o: { liveModel?: string | null; glossary?: string; translateTo?: string | null }) => {
    db.setSessionOptions(id, o);
    notify(id);
    if (o.translateTo) translateMeeting(id);
    // A GPT-Live recording takes the new glossary at once (its instructions are fixed once it
    // starts, so the terms are appended as context); other models keep theirs until resumed.
    if (o.glossary !== undefined && live.get(id)?.rendererDriven) win?.webContents.send("live-glossary", id, glossaryFor(id));
  });
  ipcMain.handle("editUtterance", (_e, meetingId: number, id: number, text: string, joined?: number[]) => {
    if (text.trim()) editLine(meetingId, id, text.trim(), joined);
  });
  ipcMain.handle("liveCall", async (_e, sdp: string, meetingId: number, token?: number) => {
    const entry = sessionFor(meetingId, token);
    if (!entry || entry.stopping) return { ok: false, error: tr()("error.nothingTranscribed") };
    try {
      const res = await fetch(`${settings.get().qgrid.url.trim().replace(/\/$/, "")}/api/qgrid/liveCall`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          params: {
            sdp,
            instructions: gptLiveInstructions(settings.get().language, glossaryFor(meetingId)),
            projectName: "seogi",
            // ponytail: not logged in qgrid, like the other caption streams; turn on to see usage there.
            logger: false,
          },
        }),
        signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(15_000)]),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body?.message ?? `Server ${res.status}`);
      return { ok: true, sdp: String(body.sdp) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.on("sendChunk", (_e, chunk: Chunk) => saveChunk(chunk));
  /**
   * `recordedSec`: the audio length when the meeting was paused; its length is the audio, not
   * the wall-clock time with the pauses in it.
   */
  ipcMain.handle("stopMeeting", (_e, id: number, recordedSec?: number) => {
    // Only a real stop fixes the length; a resummary of an older meeting must not stamp "now".
    db.setEnded(id, recordedSec);
    return finish(id);
  });
  // A pause ends the capture and its caption session but not the meeting; resuming starts a new
  // session (perhaps with another model) whose times continue from the audio recorded so far.
  ipcMain.handle("pauseMeeting", async (_e, id: number) => {
    const error = await stopLive(id);
    if (error && !pausedErrors.has(id)) pausedErrors.set(id, error);
  });
  // A finished meeting recorded on: captions and audio continue after what it already has.
  ipcMain.handle("continueMeeting", async (_e, id: number) => {
    const choice = await liveChoice(id);
    const offsetSec = db.getMeeting(id)?.durationSec ?? 0;
    if (live.has(id) || !db.continueRecording(id)) return null;
    startLive(id, choice, undefined, offsetSec);
    notify(id);
    return { offsetSec, live: choice };
  });
  ipcMain.handle("resumeMeeting", async (_e, id: number, offsetSec: number) => {
    const choice = await liveChoice(id);
    if (live.has(id) || db.getMeeting(id)?.status !== "recording") return null;
    startLive(id, choice, undefined, offsetSec);
    return choice;
  });
  ipcMain.handle("summarize", (_e, id: number, model?: string) => summarizeMeeting(id, model));
  ipcMain.handle("setSummaryText", (_e, id: number, markdown: string) => db.setSummaryText(id, markdown));
  ipcMain.handle("exportMeeting", async (_e, id: number, format: "md" | "txt") => {
    const m = db.getMeeting(id);
    if (!m || !win) return false;
    const { locale } = settings.get();
    const date = new Date(m.startedAt).toLocaleString(INTL_LOCALE[locale], { dateStyle: "long", timeStyle: "short" });
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: `${m.title.replace(/[/:\\]/g, "-")}.${format}`,
      filters: [format === "md" ? { name: "Markdown", extensions: ["md"] } : { name: "Plain Text", extensions: ["txt"] }],
    });
    if (canceled || !filePath) return false;
    writeFileSync(filePath, meetingDocument(m, format, tr(), date));
    return true;
  });
  // A recorded meeting's other side ("system") told apart into voices on request. The renderer
  // decodes the saved chunks (Chromium reads Ogg Opus) into one 16 kHz track laid out by time;
  // caption lines then take the voice that talks most during them. The text is not touched.
  ipcMain.handle("audioChunks", (_e, id: number, track: Track) =>
    chunkIndex.list(audioDir, id, track).map((c) => ({ bytes: readFileSync(path.join(audioDir, String(id), c.file)), startSec: c.start })),
  );
  const separating = new Set<number>();
  ipcMain.handle("separateSpeakers", async (_e, id: number, samples: Float32Array<ArrayBuffer>) => {
    if (separating.has(id)) return;
    separating.add(id);
    try {
      const turns = speakerTurns(await speakersOf(id, samples));
      const m = db.getMeeting(id);
      db.setSpeakers(id, assignSpeakers(m?.utterances.filter((u) => u.track === "system") ?? [], turns));
      // Voices are numbered afresh, so names given to the old numbers would land on other people.
      for (const key of Object.keys(m?.speakerNames ?? {})) if (/^\d+$/.test(key)) db.setSpeakerName(id, key, "");
      notify(id);
    } finally {
      separating.delete(id);
      importProgress(id, null);
    }
  });
  ipcMain.handle("takeLink", () => {
    const link = pendingLink;
    pendingLink = null;
    return link;
  });
  ipcMain.handle("markOpened", (_e, id: number) => db.setOpened(id, true));
  ipcMain.handle("audioFor", (_e, id: number, track: Track, startSec: number, exact?: boolean): AudioRef | null => {
    const best = chunkIndex.find(audioDir, id, track, startSec);
    // Caption times run up to a second behind the speech, so a line starts playing a little early;
    // a seek or a resume (`exact`) plays from the very spot.
    return (
      best && {
        url: `${AUDIO_SCHEME}://audio/${id}/${best.file}`,
        offsetSec: Math.max(0, startSec - (exact ? 0 : PLAYBACK_LEAD_SEC) - best.start),
        chunkStartSec: best.start,
      }
    );
  });
  protocol.handle(AUDIO_SCHEME, (req) => {
    const [, id, file] = new URL(req.url).pathname.split("/");
    if (!/^\d+$/.test(id ?? "") || !CHUNK_FILE.test(file ?? "")) return new Response(null, { status: 404 });
    const full = path.join(audioDir, id, file);
    return playbackResponse(full, req.headers.get("range"));
  });
  ipcMain.handle("getSettings", () => settings.view());
  ipcMain.handle("patchSettings", (_e, patch: Partial<StoredSettings>) => {
    const before: Locale = settings.get().locale;
    const { style, depth } = settings.get();
    const view = settings.patch(patch);
    if (view.style !== style || view.depth !== depth) broadcast("style", view.style, view.depth);
    if (view.locale !== before) {
      rebuildMenu();
      broadcast("locale", view.locale);
    }
    return view;
  });
  ipcMain.handle("setKey", (_e, name: KeyName, value: string) => (name === "chatgpt" ? settings.view() : settings.setKey(name, value)));
  // Sign in with ChatGPT through the system browser; resolves to the settings, or the error's text.
  ipcMain.handle("signInChatGPT", async () => {
    try {
      await signInChatGPT(settings, (url) => void shell.openExternal(url), app.getName());
      return { settings: settings.view(), error: null };
    } catch (e) {
      return { settings: settings.view(), error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle("openChatGPTUsage", () => shell.openExternal("https://chatgpt.com/settings/usage"));
  ipcMain.handle("signOutChatGPT", async () => {
    await signOutChatGPT(settings);
    return settings.view();
  });
  ipcMain.handle("testConnection", async (_e, role: ConnectionRole) => (await loadAI()).testConnection(settings, role));
  ipcMain.handle("listModels", (_e, role: ModelRole, provider: string) => listModels(settings, role, provider));
  ipcMain.handle("qgridUp", (_e, fresh?: boolean) => qgridUp(settings.get().qgrid.url, fresh));
  // Downloadable local models (Cohere Transcribe 2 / Nano): readiness and progress (local-model-progress).
  ipcMain.handle("localModelReady", (_e, model: LocalDownloadModel) => isCohereModel(model) && modelReady(model));
  ipcMain.handle("downloadLocalModel", (_e, model: LocalDownloadModel) =>
    isCohereModel(model)
      ? downloadModel(model, (done) => broadcast("local-model-progress", model, done)).then(
          () => null,
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        )
      : Promise.resolve(`Unknown local model: ${model}`));
  ipcMain.handle("storageInfo", (): StorageInfo => {
    const dbFiles = readdirSync(dataDir).filter((f) => f.startsWith("seogi.db"));
    const database = dbFiles.reduce((n, f) => n + (statSync(path.join(dataDir, f), { throwIfNoEntry: false })?.size ?? 0), 0);
    const audio = dirSize(audioDir);
    const models = dirSize(modelsDir);
    return { path: dataDir, bytes: audio + database + models, audio, database, models, meetings: db.counts().all };
  });
  ipcMain.handle("openDataFolder", () => shell.openPath(dataDir).then(() => undefined));
  ipcMain.handle("appInfo", (): AppInfo => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    platform: `macOS ${process.getSystemVersion()}`,
    packaged: app.isPackaged,
  }));

  // getDisplayMedia in the renderer gets system audio through Core Audio tap (Electron 39+,
  // macOS 14.2+). Chromium requires a video source too; the renderer stops it immediately.
  // Without Screen & System Audio Recording permission getSources fails; answering with nothing
  // rejects getDisplayMedia, where an unanswered request would leave recording waiting forever.
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      const [screen] = await desktopCapturer.getSources({ types: ["screen"] });
      if (!screen) throw new Error("no screen source");
      callback({ video: screen, audio: "loopback" });
    } catch (e) {
      console.warn("[seogi] system audio unavailable:", e);
      // Electron has no explicit deny: an empty answer rejects getDisplayMedia but throws here too.
      try {
        callback({});
      } catch {
        // expected
      }
    }
  });

  // macOS accent colour (System Settings › Appearance) drives selection and default buttons.
  systemPreferences.subscribeNotification("AppleColorPreferencesChangedNotification", () =>
    broadcast("accent-color", accentColor()),
  );

  rebuildMenu();
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 520,
    title: "Seogi",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 22, y: 22 },
    // The sidebar is translucent like Finder's; the content panes paint their own background.
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    webPreferences: { preload: path.join(import.meta.dirname, "../preload/index.cjs"), sandbox: true },
  });
  win.once("ready-to-show", () => {
    void removeAudio(pendingAudio);
    if (!loadingModels) cleanModelDownloads(modelsDir);
  });
  load(win);
  win.on("closed", () => (win = null));
});

app.on("window-all-closed", () => app.quit());

/**
 * GPT-Live is a conversational model; Seogi only wants its transcript of what people say. It has no
 * language setting, and without a hint it has written Korean speech out in Japanese (probe
 * 2026-11-19), so the meeting language and glossary go into its instructions.
 */
function gptLiveInstructions(language: string, glossary: string) {
  const name = { ko: "Korean", en: "English", ja: "Japanese" }[language];
  return [
    "You are listening to a meeting only so it can be transcribed. Stay completely silent: never speak, never answer, never ask anything, and never hand anything off.",
    name &&
      `The meeting is in ${name}. Transcribe what people say in ${name}, exactly as spoken, in ${name} script only; do not translate, and never switch to another language or script (a reconnect starts mid-meeting: keep ${name}).`,
    glossary.trim() && `Names and terms that come up: ${glossary.trim()}.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function load(w: BrowserWindow, hash?: string) {
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}${hash ? `#${hash}` : ""}`);
  else void w.loadFile(path.join(import.meta.dirname, "../renderer/index.html"), { hash });
}

/** macOS-style settings window: one instance, toolbar tabs, no zoom or full screen. */
function showSettingsWindow(onClose: () => void) {
  if (settingsWin) return settingsWin.focus();
  settingsWin = new BrowserWindow({
    width: 760,
    height: 640,
    minWidth: 640,
    minHeight: 420,
    title: "Settings",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 20 },
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    webPreferences: { preload: path.join(import.meta.dirname, "../preload/index.cjs"), sandbox: true },
  });
  load(settingsWin, "settings");
  settingsWin.on("closed", () => {
    settingsWin = null;
    onClose();
  });
}

/**
 * App-menu commands run in the main window, which owns the action list; undo and redo go to the
 * focused window so typing in the settings window can be undone there.
 */
function sendAction(id: string) {
  const edit = id === "undo" || id === "redo";
  const target = edit ? (BrowserWindow.getFocusedWindow() ?? win) : win;
  if (!edit && target && !target.isFocused()) target.focus();
  target?.webContents.send("menu-action", id);
}

function accentColor() {
  return `#${systemPreferences.getAccentColor().slice(0, 6)}`;
}

/** A native context menu built from the renderer's spec; resolves to the chosen id. */
function popupMenu(sender: Electron.WebContents, items: MenuSpec[]): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (id: string | null) => {
      if (settled) return;
      settled = true;
      resolve(id);
    };
    const build = (specs: MenuSpec[]): Electron.MenuItemConstructorOptions[] =>
      specs.map((s) =>
        "type" in s
          ? { type: "separator" }
          : "submenu" in s
            ? { label: s.label, submenu: build(s.submenu) }
            : {
                label: s.label,
                enabled: s.enabled ?? true,
                type: s.checked === undefined ? "normal" : "checkbox",
                checked: s.checked,
                accelerator: s.accelerator,
                registerAccelerator: false,
                click: () => done(s.id),
              },
      );
    const window = BrowserWindow.fromWebContents(sender) ?? undefined;
    // The close callback can run before the click handler, so it only settles a dismissal, later.
    Menu.buildFromTemplate(build(items)).popup({ window, callback: () => setTimeout(() => done(null), 200) });
  });
}

function dirSize(dir: string): number {
  try {
    return readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
      const p = path.join(dir, e.name);
      return n + (e.isDirectory() ? dirSize(p) : statSync(p, { throwIfNoEntry: false })?.size ?? 0);
    }, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
}
