import { useCallback, useContext, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, Trash2 } from "../icons.ts";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import Dialog from "../ui/Dialog";
import Button from "../ui/Button";
import ComboField from "../ui/ComboField";
import Input from "../ui/Input";
import Select from "../ui/Select";
import Slider from "../ui/Slider";
import Toggle from "../ui/Toggle";
import Segmented from "../ui/Segmented";
import SettingsLoadFailed from "./SettingsLoadFailed";
import Row, { SettingsGroup, SettingsNotice, SettingsSubPageHeader } from "./SettingsRow";
import { SettingsStackContext } from "./settings-stack";
import { keepNamesWhole } from "./keep-names-whole";
import { useKeyCommit } from "../../hooks/useKeyCommit";
import { retirementDateLabel, speechModelNotice } from "../../utils/modelCheck";
import {
  changeMimoCredential,
  ensureSpeechSettings,
  speechSettings,
  speechSettingsLoad,
  subscribeToSpeechSettings,
  subscribeToSpeechSettingsLoad,
  updateSpeechSettings,
} from "../speech/settings-store";
import { accentAvailability, subscribeToVoices } from "../speech/system-voices";
import {
  MIMO_VOICES,
  SPEECH_ACCENT_SETTING_KEY,
  SPEECH_CUSTOM_BASE_URL_KEY,
  SPEECH_CUSTOM_CACHE_PASSAGES_KEY,
  SPEECH_CUSTOM_MODEL_KEY,
  SPEECH_CUSTOM_VOICE_UK_KEY,
  SPEECH_CUSTOM_SPEED_KEY,
  SPEECH_CUSTOM_SPEED_RANGE,
  SPEECH_CUSTOM_VOICE_US_KEY,
  SPEECH_RATE_PRESETS,
  SPEECH_RATE_RANGE,
  SPEECH_RATE_SETTING_KEY,
  SPEECH_SOURCE_SETTING_KEY,
  type SpeechAccent,
  type SpeechSourceId,
} from "../speech/types";
import { ROW_CONTROL_WIDTH, SETTINGS_ROW } from "./types";
import Spinner from "../ui/Spinner";

const MIMO_ENDPOINT = "https://api.xiaomimimo.com/v1/chat/completions";

interface SpeechCacheStats {
  bytes: number;
  entries: number;
  limitBytes: number;
}

/** Voice names this endpoint reported when it rejected one, and when. */
interface SpeechVoiceHints {
  options: string[];
  updated_at: number | null;
}

const NO_VOICE_HINTS: SpeechVoiceHints = { options: [], updated_at: null };

/** OpenAI's own voices — the only names that are right by default, since the
 *  custom source is an OpenAI-compatible endpoint before it is anything else. */
const OPENAI_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
];

/** `1x`, `1.25x` — trailing zeros read as false precision on a speed chip. */
function formatRate(rate: number): string {
  return String(Number(rate.toFixed(2)));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export default function SpeechSettings({
  showSavedToast,
  onSubPageChange,
}: {
  showSavedToast: (msg?: string) => void;
  /** Reports the way out of 自定义 TTS, so Escape leaves it before the modal. */
  onSubPageChange?: (back: (() => void) | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const zh = i18n.language.startsWith("zh");
  const links = [
    ["privacy", "https://privacy.mi.com/XiaomiMiMoPlatform/zh_CN/"],
    ["overseas", `https://privacy.mi.com/XiaomiMiMoPlatformos/${zh ? "zh_CN" : "en_GB"}/`],
    ["pricing", `https://mimo.mi.com/docs/${zh ? "zh-CN" : "en-US"}/price/pay-as-you-go.md`],
  ] as const;
  const stack = useContext(SettingsStackContext);
  const [localCustomOpen, setLocalCustomOpen] = useState(false);
  const customOpen = stack ? stack.subPageRoute?.kind === "speechCustom" : localCustomOpen;
  const setCustomOpen = useCallback((open: boolean) => {
    if (stack) stack.navigateSubPage(open ? { kind: "speechCustom" } : null);
    else setLocalCustomOpen(open);
  }, [stack]);
  useEffect(() => {
    if (stack && !stack.isActive) return;
    onSubPageChange?.(customOpen ? () => setCustomOpen(false) : null);
  }, [customOpen, onSubPageChange, setCustomOpen, stack]);
  useEffect(() => () => {
    if (!stack || stack.isActive) onSubPageChange?.(null);
  }, [onSubPageChange, stack]);
  const [settings, setSettings] = useState(speechSettings);
  const [load, setLoad] = useState(speechSettingsLoad);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    setRetrying(true);
    void ensureSpeechSettings({ mimoState: true }).finally(() => setRetrying(false));
  };
  const [rate, setRate] = useState(() => speechSettings().rate);
  const [custom, setCustom] = useState(() => speechSettings().custom);
  const isMimo = settings.protocol === "mimo";
  const [confirmMimo, setConfirmMimo] = useState(false);
  const [mimoDraft, setMimoDraft] = useState("");
  const mimoConfigured = settings.mimo?.configured === true;
  const [savingMimo, setSavingMimo] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [voicesRevision, setVoicesRevision] = useState(0);
  const [cache, setCache] = useState<SpeechCacheStats | null>(null);
  const [clearing, setClearing] = useState(false);
  const [speedDraft, setSpeedDraft] = useState(() => String(speechSettings().custom.speed));
  const [models, setModels] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [voiceHints, setVoiceHints] = useState<SpeechVoiceHints>(NO_VOICE_HINTS);

  useEffect(() => subscribeToSpeechSettingsLoad(setLoad), []);

  useEffect(() => {
    ensureSpeechSettings({ mimoState: true });
    return subscribeToSpeechSettings((value) => {
      setSettings(value);
      setRate(value.rate);
      setCustom(value.custom);
      setSpeedDraft(String(value.custom.speed));
    });
  }, []);

  const refreshKeyState = useCallback(() => {
    invoke<boolean>("speech_custom_key_configured")
      .then(setKeyConfigured)
      .catch((error) => console.error("Failed to read speech key state:", error));
  }, []);

  useEffect(refreshKeyState, [refreshKeyState]);

  useEffect(() => subscribeToVoices(() => setVoicesRevision((value) => value + 1)), []);

  // Learned during playback, not here, so the endpoint the fields point at is
  // the only thing worth re-reading them for.
  useEffect(() => {
    let active = true;
    invoke<SpeechVoiceHints>("speech_voice_options")
      .then((hints) => {
        if (active) setVoiceHints(hints);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // Keyed on the saved endpoint, not the draft: the lookup is by what is
    // actually stored, and a draft changes on every keystroke.
  }, [settings.custom.baseUrl, settings.custom.model]);

  const refreshCache = useCallback(() => {
    invoke<SpeechCacheStats>("speech_cache_stats")
      .then(setCache)
      .catch((error) => console.error("Failed to read speech cache stats:", error));
  }, [setCache]);

  useEffect(refreshCache, [refreshCache]);

  const persist = (values: Record<string, string>) => {
    // Before stored values land a control only knows the default; saving it
    // would overwrite what is stored.
    if (speechSettingsLoad() !== "loaded") return;
    updateSpeechSettings(values)
      .then(() => showSavedToast())
      .catch((error) => {
        console.error("Failed to save speech settings:", error);
        showSavedToast(t("readerSettings.scope.actionFailed"));
      });
  };

  const saveMimoKey = async (value: string | null) => {
    setSavingMimo(true);
    try {
      await changeMimoCredential(value);
      if (value === null) {
        setConfirmMimo(false);
        persist({ tts_protocol: "mimo" });
        return;
      }
      setMimoDraft("");
      showSavedToast(t(value ? "settings.speech.custom.apiKeySaved" : "settings.speech.custom.apiKeyCleared"));
    } catch {
      showSavedToast(t("readerSettings.scope.actionFailed"));
    } finally {
      setSavingMimo(false);
    }
  };

  const fetchModels = async () => {
    setLoadingModels(true);
    setModelError(null);
    try {
      // Unfiltered on purpose: a self-hosted gateway can name its speech model
      // anything, so hiding rows by keyword would hide valid choices.
      setModels(await invoke<string[]>("speech_list_models"));
    } catch (error) {
      setModels([]);
      setModelError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingModels(false);
    }
  };

  // The key is saved the moment it is pasted (or the field is left), then
  // checked the way the service can be checked for free: by listing its
  // models. A key it does not accept shows up under the model row.
  const saveKey = async (value: string) => {
    await invoke("set_speech_custom_key", { value });
    setKeyDraft("");
    refreshKeyState();
    showSavedToast(value.trim() ? t("settings.speech.custom.apiKeySaved") : t("settings.speech.custom.apiKeyCleared"));
    if (value.trim() && custom.baseUrl.trim()) void fetchModels();
  };
  const keyCommit = useKeyCommit(setKeyDraft, (value) => saveKey(value).catch((error) => {
    console.error("Failed to save speech key:", error);
    throw error;
  }));

  const forgetVoiceOptions = async () => {
    try {
      await invoke("speech_forget_voice_options");
      setVoiceHints(NO_VOICE_HINTS);
    } catch (error) {
      console.error("Failed to forget speech voice options:", error);
    }
  };

  // Kept apart from the built-in names rather than merged: which voices this
  // endpoint actually reported is the useful half of the information.
  const voiceGroups = useMemo(
    () => [
      ...(voiceHints.options.length > 0
        ? [{ label: t("settings.speech.custom.voiceGroupReported"), options: voiceHints.options }]
        : []),
      {
        label: t("settings.speech.custom.voiceGroupBuiltIn"),
        options: OPENAI_VOICES.filter((voice) => !voiceHints.options.includes(voice)),
      },
    ],
    [t, voiceHints.options],
  );

  const availability = useMemo(
    () => accentAvailability(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read on voiceschanged
    [voicesRevision],
  );
  const accentHint = () => {
    if (settings.source !== "system" || (availability.uk && availability.us)) {
      return t("settings.speech.accentHint");
    }
    // Neither installed means the system source cannot speak English at all,
    // which is a different problem from one missing accent.
    if (!availability.uk && !availability.us) return t("settings.speech.noEnglishVoices");
    return t(`settings.speech.accentMissing.${availability.uk ? "us" : "uk"}`);
  };

  // Set up enough to be called: an address is the one thing every endpoint
  // needs (a self-hosted one may take no key).
  const customConfigured = isMimo
    ? settings.mimo?.consent && mimoConfigured
    : !settings.protocol && settings.custom.baseUrl.trim().length > 0;
  const customStatus = !customConfigured
    ? t("settings.speech.custom.statusNotSet")
    : settings.source === "custom"
      ? t("settings.speech.custom.statusInUse")
      : t("settings.speech.custom.statusSet");

  // From the saved address and model, not the drafts: it is about what
  // playback uses. The way out is the free sources (自动), since OpenAI has
  // nothing on /audio/speech after the date.
  const customInUse = settings.source === "custom" && (!isMimo || customConfigured);
  const speechNotice = settings.protocol ? null : speechModelNotice(settings.custom.baseUrl, settings.custom.model);
  const retirementNotice = speechNotice ? (
    <SettingsNotice
      tone={speechNotice.kind === "retired" ? "danger" : "warn"}
      className="mb-3"
      action={customInUse ? (
        <Button
          variant="secondary"
          size="sm"
          className="shrink-0"
          onClick={() => persist({ [SPEECH_SOURCE_SETTING_KEY]: "auto" })}
        >
          {t("settings.speech.custom.backToAuto")}
        </Button>
      ) : undefined}
    >
      {keepNamesWhole(
        t(`settings.speech.custom.${speechNotice.kind}`, {
          model: speechNotice.model,
          date: retirementDateLabel(speechNotice.date, t),
        }),
        [speechNotice.model],
      )}
    </SettingsNotice>
  ) : null;

  const commitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") event.currentTarget.blur();
  };

  // After a failed read every control would show only a default. The notice
  // stays (busy) through a retry until a read lands.
  if (load === "failed") {
    return <SettingsLoadFailed busy={retrying} onRetry={retry} />;
  }

  if (customOpen) {
    const openaiFields = !settings.protocol && (
      <>
        <SettingsGroup label={t("settings.speech.custom.groupService")}>
          <Row
            stacked
            title={t("settings.speech.custom.baseUrl")}
            hint={t("settings.speech.custom.baseUrlHint")}
            control={(
              <Input
                value={custom.baseUrl}
                placeholder="https://api.example.com/v1"
                onChange={(event) => setCustom((current) => ({ ...current, baseUrl: event.target.value }))}
                onBlur={() => { if (custom.baseUrl.trim() !== settings.custom.baseUrl) persist({ [SPEECH_CUSTOM_BASE_URL_KEY]: custom.baseUrl.trim() }); }}
                onKeyDown={commitOnEnter}
              />
            )}
          />
          <Row
            stacked
            title={t("settings.speech.custom.model")}
            hint={modelError ?? t("settings.speech.custom.modelHint")}
            control={(
              <div>
                <ComboField
                  label={t("settings.speech.custom.model")}
                  value={custom.model}
                  groups={
                    models.length > 0
                      ? [{ label: t("settings.speech.custom.modelGroupFetched"), options: models }]
                      : []
                  }
                  onChange={(model) => setCustom((current) => ({ ...current, model }))}
                  onCommit={(model) => { if (model.trim() !== settings.custom.model) persist({ [SPEECH_CUSTOM_MODEL_KEY]: model.trim() }); }}
                  onRefresh={() => void fetchModels()}
                  refreshing={loadingModels}
                  refreshLabel={t("settings.speech.custom.fetchModels")}
                />
              </div>
            )}
          />
          <Row
            title={t("settings.speech.custom.apiKey")}
            hint={keyConfigured
              ? t("settings.speech.custom.apiKeyConfigured")
              : t("settings.speech.custom.apiKeyHint")}
            control={(
              <div className="flex items-center gap-2">
                <div className="w-[180px] shrink-0 max-md:w-[140px]">
                  <Input
                    type="password"
                    value={keyDraft}
                    autoComplete="off"
                    aria-label={t("settings.speech.custom.apiKey")}
                    placeholder={keyConfigured ? "••••••••••••" : "sk-…"}
                    onChange={(event) => setKeyDraft(event.target.value)}
                    {...keyCommit}
                  />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={keyDraft.trim().length === 0 && !keyConfigured}
                  // An empty draft on a configured key means "disconnect".
                  onClick={() => void saveKey(keyDraft).catch((error) => console.error("Failed to save speech key:", error))}
                >
                  {keyDraft.trim() ? t("common.save") : t("settings.speech.custom.apiKeyClear")}
                </Button>
              </div>
            )}
          />
        </SettingsGroup>
        <SettingsGroup
          label={t("settings.speech.custom.groupVoice")}
          footnote={voiceHints.options.length > 0 ? (
            <>
              {t("settings.speech.custom.voiceSource", {
                count: voiceHints.options.length,
                model: custom.model,
                date: new Date(voiceHints.updated_at ?? 0).toLocaleDateString(),
              })}
              {" "}
              <button type="button" className="tap-44 cursor-pointer hover:underline" onClick={() => void forgetVoiceOptions()}>
                {t("settings.speech.custom.voiceForget")}
              </button>
            </>
          ) : undefined}
        >
          <Row
            title={t("settings.speech.custom.voiceUs")}
            control={(
              <div className={ROW_CONTROL_WIDTH}>
                <ComboField
                  label={t("settings.speech.custom.voiceUs")}
                  value={custom.voiceUs}
                  placeholder="nova"
                  groups={voiceGroups}
                  onChange={(value) => setCustom((current) => ({ ...current, voiceUs: value }))}
                  onCommit={(value) => { if (value.trim() !== settings.custom.voiceUs) persist({ [SPEECH_CUSTOM_VOICE_US_KEY]: value.trim() }); }}
                />
              </div>
            )}
          />
          <Row
            title={t("settings.speech.custom.voiceUk")}
            hint={t("settings.speech.custom.voiceUkHint")}
            control={(
              <div className={ROW_CONTROL_WIDTH}>
                <ComboField
                  label={t("settings.speech.custom.voiceUk")}
                  value={custom.voiceUk}
                  placeholder={custom.voiceUs || "alloy"}
                  groups={voiceGroups}
                  onChange={(value) => setCustom((current) => ({ ...current, voiceUk: value }))}
                  onCommit={(value) => { if (value.trim() !== settings.custom.voiceUk) persist({ [SPEECH_CUSTOM_VOICE_UK_KEY]: value.trim() }); }}
                />
              </div>
            )}
          />
          <Row
            title={t("settings.speech.custom.speed")}
            hint={t("settings.speech.custom.speedHint")}
            control={(
              <div className={ROW_CONTROL_WIDTH}>
                <Input
                  value={speedDraft}
                  inputMode="decimal"
                  placeholder="1.0"
                  aria-label={t("settings.speech.custom.speed")}
                  onChange={(event) => setSpeedDraft(event.target.value)}
                  onBlur={() => {
                    const parsed = Number.parseFloat(speedDraft);
                    const next = Number.isFinite(parsed)
                      ? Math.min(
                          SPEECH_CUSTOM_SPEED_RANGE.max,
                          Math.max(SPEECH_CUSTOM_SPEED_RANGE.min, parsed),
                        )
                      : custom.speed;
                    setSpeedDraft(String(next));
                    if (next !== custom.speed) persist({ [SPEECH_CUSTOM_SPEED_KEY]: String(next) });
                  }}
                  onKeyDown={commitOnEnter}
                />
              </div>
            )}
          />
        </SettingsGroup>
        <p className="settings-footnote">{t("settings.speech.custom.meteredNote")}</p>
      </>
    );
    return (
      <div className="w-full">
        <SettingsSubPageHeader
          backLabel={t("settings.services.views.speech")}
          title={t("settings.speech.custom.section")}
          onBack={() => setCustomOpen(false)}
        />
        {/* Always reachable, never gated on the source being active: you have
            to be able to set a provider up *before* switching to it. A model
            on its way out says so instead. */}
        {retirementNotice ?? (
          <SettingsNotice tone={customInUse ? "ok" : "neutral"} className="mb-3">
            {customInUse
              ? t("settings.speech.custom.sectionActive")
              : t("settings.speech.custom.sectionInactive")}
          </SettingsNotice>
        )}
        <SettingsGroup>
          <Row
            title={t("settings.speech.mimo.protocol")}
            control={(
              <Segmented
                label={t("settings.speech.mimo.protocol")}
                value={settings.protocol ?? "openai"}
                options={[
                  { value: "openai", label: t("settings.speech.mimo.openai") },
                  { value: "mimo", label: t("settings.speech.mimo.name") },
                ]}
                onChange={(protocol) => {
                  setMimoDraft("");
                  if (protocol === "mimo" && !settings.mimo?.consent) setConfirmMimo(true);
                  else persist({ tts_protocol: protocol });
                }}
              />
            )}
          />
        </SettingsGroup>
        <Dialog
          size="md"
          open={confirmMimo}
          dismissible={!savingMimo}
          title={t("settings.speech.mimo.title")}
          onClose={() => setConfirmMimo(false)}
          footer={(
            <>
              <Button variant="secondary" size="sm" disabled={savingMimo} onClick={() => setConfirmMimo(false)}>
                {t("settings.speech.mimo.decline")}
              </Button>
              <Button variant="primary" size="sm" disabled={savingMimo} onClick={() => void saveMimoKey(null)}>
                {t("settings.speech.mimo.agree")}
              </Button>
            </>
          )}
        >
          <p className="whitespace-pre-line text-body">{t("settings.speech.mimo.consent")}</p>
          <p className="mt-3 break-all text-caption text-text-muted">{MIMO_ENDPOINT}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {links.map(([label, url]) => (
              <Button key={label} variant="ghost" size="sm" onClick={() => {
                void openUrl(url).catch(() => showSavedToast(t("readerSettings.scope.actionFailed")));
              }}>{t(`settings.speech.mimo.${label}`)}</Button>
            ))}
          </div>
        </Dialog>
        {isMimo ? (
          <SettingsGroup label={t("settings.speech.mimo.name")} footnote={t("settings.speech.mimo.local")}>
            {!settings.mimo?.consent ? (
              <Row title={t("settings.speech.mimo.disabled")} control={(
                <Button variant="secondary" size="sm" onClick={() => setConfirmMimo(true)}>
                  {t("settings.speech.mimo.enable")}
                </Button>
              )} />
            ) : (
              <>
                <Row
                  stacked
                  title={t("settings.speech.custom.apiKey")}
                  hint={t("settings.speech.mimo.keyHint")}
                  control={(
                    <div className="flex items-center gap-2">
                      <Input
                        type="password"
                        value={mimoDraft}
                        autoComplete="off"
                        aria-label={t("settings.speech.custom.apiKey")}
                        placeholder={mimoConfigured ? "••••••••••••" : ""}
                        disabled={savingMimo}
                        onChange={(event) => setMimoDraft(event.target.value)}
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={savingMimo || (!mimoDraft.trim() && (!mimoConfigured || mimoDraft !== ""))}
                        onClick={() => void saveMimoKey(mimoDraft)}
                      >
                        {mimoDraft.trim() || !mimoConfigured ? t("common.save") : t("settings.speech.custom.apiKeyClear")}
                      </Button>
                    </div>
                  )}
                />
                <Row title={t("settings.speech.mimo.voice")} control={(
                  <Select
                    className={ROW_CONTROL_WIDTH}
                    value={settings.mimo.voice}
                    options={MIMO_VOICES.map((value) => ({
                      value, label: value === "mimo_default" ? t("settings.speech.mimo.default") : value,
                    }))}
                    onChange={(voice) => persist({ tts_mimo_voice: voice })}
                  />
                )} />
                <Row stacked title={t("settings.speech.mimo.style")} control={(
                  <Input
                    key={settings.mimo.style}
                    defaultValue={settings.mimo.style}
                    maxLength={200}
                    aria-label={t("settings.speech.mimo.style")}
                    onKeyDown={commitOnEnter}
                    onBlur={(event) => persist({ tts_mimo_style: event.target.value.trim() })}
                  />
                )} />
              </>
            )}
          </SettingsGroup>
        ) : settings.protocol === "unknown" ? (
          <SettingsNotice tone="warn">{t("settings.speech.mimo.unknown")}</SettingsNotice>
        ) : openaiFields}
      </div>
    );
  }

  return (
    <div className="w-full">
      {customInUse && retirementNotice}
      <SettingsGroup label={t("settings.speech.groupPronunciation")}>
        <Row
          title={t("settings.speech.source")}
          hint={t(`settings.speech.sourceShort.${settings.source}`)}
          control={(
            <Select
              className={ROW_CONTROL_WIDTH}
              menuMinWidth={340}
              value={settings.source}
              onChange={(value) => persist({ [SPEECH_SOURCE_SETTING_KEY]: value as SpeechSourceId })}
              options={(["auto", "dictionary", "system", "edge", "custom"] as const).map((value) => ({
                value,
                label: t(`settings.speech.sourceOption.${value}`),
                description: t(`settings.speech.sourceHint.${value}`),
              }))}
            />
          )}
        />
        <Row
          title={t("settings.speech.accent")}
          hint={accentHint()}
          control={(
            <Segmented
              label={t("settings.speech.accent")}
              value={settings.accent}
              onChange={(value) => persist({ [SPEECH_ACCENT_SETTING_KEY]: value as SpeechAccent })}
              options={[
                { value: "us", label: t("settings.speech.accentOption.us") },
                { value: "uk", label: t("settings.speech.accentOption.uk") },
              ]}
            />
          )}
        />
        <div className="settings-row settings-stack py-3 md:py-2.5">
          <Slider
            min={SPEECH_RATE_RANGE.min}
            max={SPEECH_RATE_RANGE.max}
            step={SPEECH_RATE_RANGE.step}
            value={rate}
            onChange={setRate}
            // Tabbing onto the slider ends a "change" too: only a new value is saved.
            onChangeEnd={(value) => { if (value !== settings.rate) persist({ [SPEECH_RATE_SETTING_KEY]: String(value) }); }}
            label={t("settings.speech.rate")}
            displayValue={`${formatRate(rate)}x`}
          />
          {/* The presets as ticks under the track: one tap each, at the place
              on the track they stand for. */}
          <div className="relative mt-1 h-5 touch:mt-0 touch:h-9">
            {SPEECH_RATE_PRESETS.map((preset) => {
              const at = (preset - SPEECH_RATE_RANGE.min) / (SPEECH_RATE_RANGE.max - SPEECH_RATE_RANGE.min);
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={rate === preset}
                  onClick={() => {
                    setRate(preset);
                    persist({ [SPEECH_RATE_SETTING_KEY]: String(preset) });
                  }}
                  style={{ left: `${at * 100}%`, transform: `translateX(-${at * 100}%)` }}
                  className={`absolute top-0 inline-flex cursor-pointer items-center justify-center rounded px-0.5 text-caption tabular-nums hover:text-text-primary touch:h-9 touch:min-w-9 touch:px-1.5 ${
                    rate === preset ? "font-medium text-accent-text" : "text-text-muted"
                  }`}
                >
                  {formatRate(preset)}x
                </button>
              );
            })}
          </div>
          <p className="settings-hint mt-1">{t("settings.speech.rateShort")}</p>
        </div>
      </SettingsGroup>

      <SettingsGroup label={t("settings.speech.custom.section")}>
        <button
          type="button"
          onClick={() => setCustomOpen(true)}
          className={`${SETTINGS_ROW} group w-full cursor-pointer text-left`}
        >
          <span className="settings-title max-md:flex-[1_1_10rem]">{t("settings.speech.custom.section")}</span>
          <span
            className={`flex shrink-0 items-center gap-1 text-body group-hover:text-text-primary ${
              !customConfigured && settings.source === "custom" ? "text-warning" : "text-text-muted"
            }`}
          >
            {customStatus}
            <ChevronRight size={16} />
          </span>
          <span className="settings-hint">{t("settings.speech.custom.rowHint")}</span>
        </button>
      </SettingsGroup>

      <SettingsGroup label={t("settings.speech.groupCache")} footnote={t("settings.speech.privacyNote")}>
        {!isMimo && <Row
          title={t("settings.speech.custom.cachePassages")}
          hint={t("settings.speech.custom.cachePassagesShort")}
          control={(
            <Toggle
              checked={custom.cachePassages}
              label={t("settings.speech.custom.cachePassages")}
              onChange={(checked) => {
                setCustom((current) => ({ ...current, cachePassages: checked }));
                persist({ [SPEECH_CUSTOM_CACHE_PASSAGES_KEY]: String(checked) });
              }}
            />
          )}
        />}
        <Row
          title={t("settings.speech.cache")}
          hint={cache
            ? t("settings.speech.cacheSummary", {
                entries: cache.entries,
                size: formatBytes(cache.bytes),
                limit: formatBytes(cache.limitBytes),
              })
            : t("settings.speech.cacheHint")}
          control={(
            <Button
              variant="secondary"
              size="sm"
              disabled={clearing || !cache || cache.entries === 0}
              onClick={() => {
                setClearing(true);
                invoke<SpeechCacheStats>("speech_cache_clear")
                  .then((next) => {
                    setCache(next);
                    showSavedToast(t("settings.speech.cacheCleared"));
                  })
                  .catch((error) => console.error("Failed to clear speech cache:", error))
                  .finally(() => setClearing(false));
              }}
            >
              {clearing ? <Spinner size="sm" fallback={<Trash2 size={14} />} /> : <Trash2 size={14} />}
              {t("settings.speech.cacheClear")}
            </Button>
          )}
        />
      </SettingsGroup>
    </div>
  );
}
