import { invoke } from "@tauri-apps/api/core";
import { getAllSettings } from "../../hooks/useSettings";
import { enqueueByKey, GLOBAL_SETTINGS_QUEUE_KEY } from "../../utils/write-queue";
import {
  applySettingsChange,
  listenForSettingsChanged,
  notifySettingsChanged,
} from "../settings-events";
import {
  DEFAULT_SPEECH_SETTINGS,
  MIMO_CONSENT,
  parseSpeechSettings,
  SPEECH_SETTING_KEYS,
  type SpeechSettings,
} from "./types";

/**
 * A shared store rather than `useSettings` per control: every looked-up word
 * renders a pronounce button, and each `useSettings` mount is a fresh
 * `get_all_settings` round trip. This loads once per window and then rides the
 * existing cross-window settings broadcast.
 */
let raw: Record<string, string> = {};
let consent = false;
let configured = false;
let revision = 0;
let current: SpeechSettings = DEFAULT_SPEECH_SETTINGS;
let loading: Promise<void> | null = null;
/** True once the first settings read has landed (or failed); until then the engine is unknown. */
let loaded = false;
/** The settings page shows MiMo's consent and key state even when unselected. */
let watched = false;
let reading: Promise<void> | null = null;
const listeners = new Set<(value: SpeechSettings) => void>();
/** Whether stored values have been read; until then `current` is only defaults. */
export type SpeechSettingsLoad = "pending" | "loaded" | "failed";
let load: SpeechSettingsLoad = "pending";
let listening = false;
const loadListeners = new Set<(value: SpeechSettingsLoad) => void>();

function setLoad(value: SpeechSettingsLoad) {
  load = value;
  for (const listener of loadListeners) listener(value);
}

export function speechSettingsLoad(): SpeechSettingsLoad {
  return load;
}

export function subscribeToSpeechSettingsLoad(listener: (value: SpeechSettingsLoad) => void): () => void {
  loadListeners.add(listener);
  return () => {
    loadListeners.delete(listener);
  };
}

function publish() {
  current = parseSpeechSettings(raw, consent, configured);
  for (const listener of listeners) listener(current);
}

export function speechSettings(): SpeechSettings {
  return current;
}

export function subscribeToSpeechSettings(listener: (value: SpeechSettings) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const mimoSelected = () => raw.tts_protocol === "mimo";

// Only for MiMo users and the settings page: opening a book asks nothing.
// Until a read lands, consent stays whatever it was, "none" to begin with.
function refreshMimoConsent(): Promise<void> {
  const read = readMimoConsent().finally(() => {
    if (reading === read) reading = null;
  });
  reading = read;
  return read;
}

/**
 * What playback waits for before choosing an engine: the window's first
 * settings read, then any MiMo state read in flight. Null when settled, so a
 * press during startup never falls back to the system voice by mistake.
 */
export function speechSettingsPending(): Promise<void> | null {
  const waiting = !loaded && loading ? loading : reading;
  return waiting && waiting.then(() => speechSettingsPending() ?? undefined);
}

// A settings broadcast can prompt a reread, but can never grant consent.
async function readMimoConsent() {
  const request = ++revision;
  const granted = await invoke<boolean>("speech_custom_key_configured", {
    protocol: "mimo", consentVersion: MIMO_CONSENT,
  }).catch(() => false);
  const hasKey = granted === true && await invoke<boolean>("speech_custom_key_configured", {
    protocol: "mimo",
  }).catch(() => false);
  if (request === revision) {
    configured = hasKey === true;
    consent = granted === true;
    publish();
  }
}

export async function changeMimoCredential(value: string | null) {
  try {
    await invoke("set_speech_custom_key", {
      protocol: "mimo", value, consentVersion: value === null ? MIMO_CONSENT : null,
    });
  } finally {
    await refreshMimoConsent();
    await notifySettingsChanged({ tts_mimo_consent: null }).catch(() => {});
  }
}

export function ensureSpeechSettings({ mimoState = false } = {}): Promise<void> {
  if (loading) {
    if (!mimoState) return loading;
    watched = true;
    return loading.then(refreshMimoConsent);
  }
  watched ||= mimoState;
  const attempt: Promise<void> = (async () => {
    const all = await getAllSettings();
    raw = all;
    publish();
    setLoad("loaded");
    if (listening) return;
    listening = true;
    await listenForSettingsChanged((values) => {
      const changed = SPEECH_SETTING_KEYS.some((key) => key in values);
      if (changed) raw = applySettingsChange(raw, values);
      const stale = "tts_mimo_consent" in values || "tts_protocol" in values;
      if (stale && (watched || mimoSelected())) void refreshMimoConsent();
      if (changed) publish();
    });
  })();
  // A failed read clears `loading` so the next call reads again instead of
  // leaving every control on defaults for the life of the window.
  loading = attempt.then(
    async () => {
      if (watched || mimoSelected()) await refreshMimoConsent();
      loaded = true;
    },
    (error) => {
      console.error("Failed to load speech settings:", error);
      if (load === "loaded") {
        loaded = true;
      } else {
        loading = null;
        setLoad("failed");
      }
    },
  );
  return loading;
}

/** Applies optimistically so a replay uses the new accent without waiting. */
export function updateSpeechSettings(values: Record<string, string>): Promise<void> {
  raw = { ...raw, ...values };
  if ("tts_protocol" in values && mimoSelected()) void refreshMimoConsent();
  publish();
  return enqueueByKey(GLOBAL_SETTINGS_QUEUE_KEY, async () => {
    await invoke("set_settings_bulk", { settings: values });
    await notifySettingsChanged(values).catch(() => {});
  });
}
