import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Activity, AlertCircle, Check, ChevronRight } from "../icons.ts";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import DetailedHint from "../ui/DetailedHint";
import SettingsLoadFailed from "./SettingsLoadFailed";
import DisclosureSummary from "../ui/Disclosure";
import Input from "../ui/Input";
import Toggle from "../ui/Toggle";
import Row, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { openSettings } from "../settings-open";
import { serviceNameFrom } from "./ai-names";
import { formatYuan, modelDisplayName } from "./ai-prices";
import { compactTokens, needsUnit, tokenScaleFor } from "./auto-analysis";
import {
  estimateLibraryIndexCost,
  profilesNeedingCredentialCheck,
  shouldNudgeBackgroundModel,
  type ContextLineCredentialCandidate,
} from "./auto-analysis-cost";
import { useSettings } from "../../hooks/useSettings";
import { platform } from "../../services/platform";
import { logIgnoredError } from "../../utils/logIgnoredError";
import { useKeyCommit } from "../../hooks/useKeyCommit";
import { cleanApiKey, cleanText } from "../../utils/cleanInput";
import { useContextLineProgress, resumeContextLines } from "../../hooks/useContextLineProgress";
import AskBookList from "./AskBookList";
import { askSwitchDisabled, askHintKind, askSwitchKind, servicesForSearch, type AskBook } from "./ask-book";
import { CONTEXT_LINES_SETTING_KEY, contextLinesEnabled } from "./context-lines";
import { visibleCounters, type IndexProgress, type SummaryCounters } from "../index-state";
import {
  deriveLibraryIndexRow,
  failedBookIds,
  isAlreadyRunning,
  notReadyStatus,
  overallFraction,
  runningBook,
  visibleChunkCount,
  type BatchBookStatus,
  type BatchIndexProgress,
  type LibraryIndexNeeds,
} from "./library-index";
import Spinner from "../ui/Spinner";
import ProgressBar from "../ui/ProgressBar";

interface VectorAvailability {
  available: boolean;
  reason: string | null;
  dimensions?: number | null;
  model?: string | null;
  serviceId?: string | null;
}

interface EmbeddingProbeResult {
  ok: boolean;
  dimensions: number;
  latencyMs: number;
  error?: string | null;
}

export interface EmbeddingCandidateProfile {
  id: string;
  label: string;
  provider: string;
  auth_mode: string;
  base_url: string | null;
  model: string;
  enabled: boolean;
  priority: number;
}

export interface ReusableEmbeddingSource {
  profileId: string;
  provider: string;
  label: string;
  baseUrl: string | null;
  endpoint: string;
  suggestedModel: string;
  keyless: boolean;
  autoKeyReuse: boolean;
}

export type EmbeddingBannerMode = "reusing" | "offer_reuse" | "explicit_ready" | "manual";

const PROVIDER_DEFAULT_BASE_URL: Record<string, string> = {
  openai: "https://api.openai.com",
  ollama: "http://localhost:11434",
  lmstudio: "http://localhost:1234",
};

/**
 * Derive an OpenAI-compatible `/embeddings` endpoint from a chat service base
 * URL, matching `ai::compat_endpoint` in Rust (`src-tauri/src/ai/mod.rs`).
 */
export function compatEmbeddingEndpoint(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (!base) return "";
  if (base.endsWith("/embeddings")) return base;
  for (const suffix of ["/chat/completions", "/responses"]) {
    if (base.endsWith(suffix)) {
      return `${base.slice(0, -suffix.length)}/embeddings`;
    }
  }
  if (/\/v\d+$/i.test(base) || /\/openai$/i.test(base)) {
    return `${base}/embeddings`;
  }
  return `${base}/v1/embeddings`;
}

/**
 * Find the highest-priority enabled AI profile that can serve embeddings from
 * the same origin (OpenAI / OpenAI-compatible relay / Ollama / LM Studio).
 */
export function findReusableEmbeddingSource(
  profiles: readonly EmbeddingCandidateProfile[],
): ReusableEmbeddingSource | null {
  const ordered = [...profiles]
    .filter((profile) => profile.enabled)
    .sort((left, right) => left.priority - right.priority);
  for (const profile of ordered) {
    const provider = profile.provider.trim().toLowerCase();
    const authMode = profile.auth_mode.trim().toLowerCase();
    const rawBase = profile.base_url?.trim() || PROVIDER_DEFAULT_BASE_URL[provider] || "";
    if (!rawBase) continue;
    if ((provider === "openai" || provider === "custom") && authMode === "api_key") {
      return {
        profileId: profile.id,
        provider,
        label: profile.label,
        baseUrl: profile.base_url,
        endpoint: compatEmbeddingEndpoint(rawBase),
        suggestedModel: "text-embedding-3-small",
        keyless: false,
        autoKeyReuse: true,
      };
    }
    if (provider === "ollama" || provider === "lmstudio") {
      return {
        profileId: profile.id,
        provider,
        label: profile.label,
        baseUrl: profile.base_url,
        endpoint: compatEmbeddingEndpoint(rawBase),
        suggestedModel: provider === "ollama" ? "nomic-embed-text" : "text-embedding-3-small",
        keyless: true,
        autoKeyReuse: false,
      };
    }
  }
  return null;
}

/**
 * Decide how to present the embedding configuration area:
 * - `reusing`: backend is already reusing the active AI service automatically.
 * - `offer_reuse`: a compatible AI service exists and can be reused in one click.
 * - `explicit_ready`: an explicit standalone endpoint is configured and working.
 * - `manual`: no reusable source or explicit probe needs manual input.
 */
export function resolveEmbeddingBannerMode({
  configuredExplicitly,
  available,
  reusable,
}: {
  configuredExplicitly: boolean;
  available: boolean;
  reusable: ReusableEmbeddingSource | null;
}): EmbeddingBannerMode {
  if (!configuredExplicitly && available) return "reusing";
  if (!configuredExplicitly && reusable != null) return "offer_reuse";
  if (configuredExplicitly && available) return "explicit_ready";
  return "manual";
}

/**
 * Index MOBI / AZW3 books from the EPUB converted on this computer
 * (`grounding::source::INDEX_CONVERTED_BOOKS_KEY`). Off unless `"true"`:
 * it changes what a discussion can cite for those books.
 */
const CONVERTED_BOOKS_KEY = "ai_index_converted_books";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The retrieval model, kept separate from the chat models it has nothing to do
 * with. The endpoint and model name are persisted by the Rust side when a probe
 * succeeds, so there is nothing to save from here.
 */
export default function EmbeddingSettings() {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const { settings, loading: settingsLoading, loaded, failed, refresh: refreshSettings, save: saveSetting } = useSettings();
  const [availability, setAvailability] = useState<VectorAvailability>({
    available: false,
    reason: "requires_compatible_provider",
  });
  const [profiles, setProfiles] = useState<EmbeddingCandidateProfile[]>([]);
  const [credentials, setCredentials] = useState<ContextLineCredentialCandidate[]>([]);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [customFormOpen, setCustomFormOpen] = useState(false);
  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  // What a field held when it was focused: leaving it unchanged tests nothing.
  const focusedValueRef = useRef("");
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<EmbeddingProbeResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { progress, refresh: refreshProgress } = useContextLineProgress();
  const [resuming, setResuming] = useState(false);
  const [needs, setNeeds] = useState<LibraryIndexNeeds | null>(null);
  const [batch, setBatch] = useState<BatchIndexProgress | null>(null);
  const [bookProgress, setBookProgress] = useState<IndexProgress | null>(null);
  const [bookSummary, setBookSummary] = useState<SummaryCounters | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [askBooks, setAskBooks] = useState<AskBook[]>([]);
  // Turning the switch on asks the service first, which can take a moment.
  const [switching, setSwitching] = useState(false);
  const [refused, setRefused] = useState(false);
  const askOn = settings.ai_vector_retrieval === "true";
  const contextLinesOn = contextLinesEnabled(settings);
  const contextLinesRunning = progress?.running === true;
  const contextLinesPartial = !contextLinesRunning && !!progress && progress.failed > 0;

  const refreshAvailability = useCallback(async () => {
    const next = await invoke<VectorAvailability>("ai_vector_retrieval_status");
    setAvailability(next);
  }, []);

  // The service was set up anew: an earlier refusal says nothing about it.
  const serviceChanged = useCallback(async () => {
    setRefused(false);
    await refreshAvailability();
  }, [refreshAvailability]);

  useEffect(() => {
    void refreshAvailability().catch(() => {
      setAvailability({ available: false, reason: "requires_compatible_provider" });
    });
  }, [refreshAvailability]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      try {
        const list = await invoke<EmbeddingCandidateProfile[]>("ai_list_profiles");
        const toCheck = profilesNeedingCredentialCheck(list);
        const credLists = toCheck.length > 0
          ? await Promise.all(
              toCheck.map((profile) =>
                invoke<ContextLineCredentialCandidate[]>("ai_list_credentials", { profileId: profile.id })
                  .catch(() => [] as ContextLineCredentialCandidate[]),
              ),
            )
          : [];
        if (!disposed) {
          setCredentials(credLists.flat());
          setProfiles(list);
          setProfilesLoaded(true);
        }
      } catch {
        if (!disposed) {
          setCredentials([]);
          setProfilesLoaded(true);
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [settings.ai_background_profile_id]);

  const refreshAskBooks = useCallback(async () => {
    setAskBooks(await invoke<AskBook[]>("ai_ask_books"));
  }, []);
  useEffect(() => {
    if (askOn) void refreshAskBooks().catch((nextError) => logIgnoredError("settings.ask-books", nextError));
  }, [askOn, availability, refreshAskBooks]);
  const preparing = askOn && askBooks.some((book) => book.state === "preparing");
  useEffect(() => {
    if (!preparing) return;
    const timer = window.setInterval(() => {
      void refreshAskBooks().catch((nextError) => logIgnoredError("settings.ask-books", nextError));
    }, 3000);
    return () => window.clearInterval(timer);
  }, [preparing, refreshAskBooks]);

  // Calibre on this computer: the converted-books switch indexes the EPUB a
  // conversion made, so without Calibre there is nothing for it to do.
  const [canConvert, setCanConvert] = useState(false);
  useEffect(() => {
    if (!platform.hasFormatConvert) return;
    let disposed = false;
    invoke<boolean>("book_conversion_available")
      .then((available) => {
        if (!disposed) setCanConvert(available);
      })
      .catch((nextError) => logIgnoredError("settings.book-conversion-available", nextError));
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    setEndpoint(settings.ai_embedding_endpoint || "http://localhost:11434/v1/embeddings");
    setModel(settings.ai_embedding_model || "text-embedding-3-small");
  }, [settings.ai_embedding_endpoint, settings.ai_embedding_model]);

  const refreshNeeds = useCallback(async () => {
    setNeeds(await invoke<LibraryIndexNeeds>("ai_books_needing_index"));
  }, []);

  const readBatchStatus = useCallback(async () => {
    setBatch((await invoke<BatchIndexProgress | null>("ai_index_all_books_status")) ?? null);
  }, []);

  // The row's own copy invites the reader to close settings and let the run
  // carry on, so on the way back in the last snapshot is the only thing that
  // knows what happened — including a run that finished an hour ago with two
  // books broken. Rendering nothing here would be the bug.
  useEffect(() => {
    void readBatchStatus().catch(() => {});
  }, [readBatchStatus]);

  // Re-read once a probe makes the model available: the count behind a
  // disabled button was taken while nothing could be indexed.
  useEffect(() => {
    void refreshNeeds().catch(() => setNeeds(null));
  }, [refreshNeeds, availability.available]);

  useEffect(() => {
    let disposed = false;
    let stop: UnlistenFn | undefined;
    listen<BatchIndexProgress>("ai-index-all-progress", (event) => {
      if (disposed) return;
      setBatch(event.payload);
      if (event.payload.state !== "running") {
        setBookProgress(null);
        setBookSummary(null);
        void refreshNeeds().catch(() => {});
      }
    })
      .then((off) => {
        if (disposed) off();
        else stop = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      stop?.();
    };
  }, [refreshNeeds]);

  const activeBookId = runningBook(batch)?.bookId ?? null;

  // The inner layer. Without it a single large book leaves one book-shaped
  // step of the overall bar standing still for minutes, which is the exact
  // complaint this row exists to answer.
  useEffect(() => {
    setBookProgress(null);
    setBookSummary(null);
    if (!activeBookId) return;
    let disposed = false;
    const stops: UnlistenFn[] = [];
    const track = (pending: Promise<UnlistenFn>) => {
      pending
        .then((off) => {
          if (disposed) off();
          else stops.push(off);
        })
        .catch(() => {});
    };
    track(
      listen<IndexProgress>(`ai-index-progress-${activeBookId}`, (event) => {
        if (!disposed) setBookProgress(event.payload);
      }),
    );
    track(
      listen<SummaryCounters>(`ai-summary-progress-${activeBookId}`, (event) => {
        if (!disposed) setBookSummary(event.payload);
      }),
    );
    return () => {
      disposed = true;
      for (const off of stops) off();
    };
  }, [activeBookId]);

  /** `undefined` means "everything that needs work"; ids mean exactly those. */
  const startBatch = async (bookIds?: string[]) => {
    setBatchBusy(true);
    setBatchError(null);
    try {
      await invoke("ai_index_all_books", { bookIds: bookIds ?? null });
    } catch (nextError) {
      setBatchError(isAlreadyRunning(nextError) ? t("settings.ai.batchAlreadyRunning") : errorText(nextError));
      // Whatever is actually running outranks what this press assumed.
      await readBatchStatus().catch(() => {});
    } finally {
      setBatchBusy(false);
    }
  };

  const stopBatch = async () => {
    setBatchError(null);
    try {
      await invoke("ai_stop_index_all_books");
    } catch (nextError) {
      setBatchError(errorText(nextError));
    }
  };

  const toggleAskBook = async (enabled: boolean) => {
    setError(null);
    setRefused(false);
    setSwitching(true);
    try {
      if (enabled && askKind === "local" && reusable) {
        // A local service says which vectors it makes only when asked; a
        // probe that answers is also what stores it.
        const result = await invoke<EmbeddingProbeResult>("ai_embedding_probe", {
          endpoint: reusable.endpoint,
          model: reusable.suggestedModel,
          apiKey: null,
        });
        if (!result.ok) throw new Error(result.error ?? "AI_EMBEDDING_SOURCE_UNAVAILABLE");
      }
      await invoke("set_ai_vector_retrieval", { enabled });
      await saveSetting("ai_vector_retrieval", enabled ? "true" : "false");
      if (enabled) await invoke("ai_prepare_opened_book", { bookId: null });
    } catch (nextError) {
      // The row says so in the reader's words; the service's own go to the log.
      logIgnoredError("settings.ask-book-switch", nextError);
      if (enabled) setRefused(true);
      else setError(errorText(nextError));
    } finally {
      await refreshAvailability().catch(() => {});
      setSwitching(false);
    }
    // The run registers a moment after the call that starts it returns.
    if (enabled) window.setTimeout(() => void refreshAskBooks().catch(() => {}), 1200);
  };

  const toggleContextLines = async (enabled: boolean) => {
    setError(null);
    try {
      await saveSetting(CONTEXT_LINES_SETTING_KEY, enabled ? "true" : "false");
    } catch (nextError) {
      setError(errorText(nextError));
    }
  };

  const toggleConvertedBooks = async (enabled: boolean) => {
    setError(null);
    try {
      await saveSetting(CONVERTED_BOOKS_KEY, enabled ? "true" : "false");
      // The books already in the library were recorded as unreadable, and
      // nothing else looks at them again: ask the index to, either way.
      await invoke("ai_reindex_converted_books");
      await refreshNeeds();
    } catch (nextError) {
      setError(errorText(nextError));
    }
  };

  const resume = async () => {
    if (!progress) return;
    setResuming(true);
    try {
      await resumeContextLines(progress.book_id);
      await refreshProgress();
    } finally {
      setResuming(false);
    }
  };

  // The probe is also the save: a configuration that answers is kept. So it
  // runs on its own once the fields are filled in — when a key is pasted,
  // when the address or model is changed and left — and the button is only
  // for trying again.
  const testEmbedding = async (changed: { endpoint?: string; model?: string; key?: string } = {}) => {
    const nextEndpoint = cleanText(changed.endpoint ?? endpoint);
    const nextModel = cleanText(changed.model ?? model);
    const nextKey = changed.key ?? cleanApiKey(apiKey);
    if (!nextEndpoint || !nextModel) return;
    setTesting(true);
    setError(null);
    try {
      const result = await invoke<EmbeddingProbeResult>("ai_embedding_probe", {
        endpoint: nextEndpoint,
        model: nextModel,
        apiKey: nextKey || null,
      });
      setProbe(result);
      if (result.ok) {
        // Never keep the key in component state once it has been accepted.
        setApiKey("");
        await serviceChanged();
      }
    } catch (nextError) {
      setProbe(null);
      setError(errorText(nextError));
    } finally {
      setTesting(false);
    }
  };

  const keyCommit = useKeyCommit(setApiKey, (key) => testEmbedding({ key }));

  const configuredExplicitly = settings.ai_embedding_configured === "true";
  const enabledProfiles = servicesForSearch(profiles, availability.serviceId);
  const reusable = findReusableEmbeddingSource(enabledProfiles);
  const reusableName = reusable
    ? serviceNameFrom(reusable.label, reusable.provider, reusable.baseUrl, t)
    : null;
  const bannerMode = resolveEmbeddingBannerMode({
    configuredExplicitly,
    available: availability.available,
    reusable,
  });
  const askKind = askSwitchKind({
    available: availability.available,
    reason: availability.reason,
    explicit: configuredExplicitly,
    enabledProfileIds: enabledProfiles.map((profile) => profile.id),
    reusable,
  });
  const hintKind = askHintKind(askKind, refused);
  const askHint = (() => {
    if (!profilesLoaded) return undefined;
    if (hintKind === "none") return t("settings.askBook.hint.none");
    const first = enabledProfiles[0];
    const name = hintKind === "unsupported" && first
      ? serviceNameFrom(first.label, first.provider, first.base_url, t)
      : configuredExplicitly ? null : reusableName;
    const usable = hintKind === "ready" || hintKind === "local";
    if (switching) return name ? t("settings.askBook.hint.asking", { name }) : t("settings.askBook.hint.askingOwn");
    if (usable) return name ? t("settings.askBook.hint.ready", { name }) : t("settings.askBook.hint.readyOwn");
    if (hintKind === "unsupported") return t("settings.askBook.hint.unsupported", { name });
    if (hintKind === "noKey") return t("settings.askBook.hint.noKey", { name });
    return name ? t("settings.askBook.hint.failing", { name }) : t("settings.askBook.hint.failingOwn");
  })();
  const showManualFormOpen = customFormOpen || bannerMode === "manual" || probe?.ok === false;

  const reuseExistingService = async (candidate: ReusableEmbeddingSource) => {
    setError(null);
    if (candidate.keyless) {
      setEndpoint(candidate.endpoint);
      setModel(candidate.suggestedModel);
      setApiKey("");
      const nextEndpoint = cleanText(candidate.endpoint);
      const nextModel = cleanText(candidate.suggestedModel);
      setTesting(true);
      try {
        const result = await invoke<EmbeddingProbeResult>("ai_embedding_probe", {
          endpoint: nextEndpoint,
          model: nextModel,
          apiKey: null,
        });
        setProbe(result);
        if (result.ok) {
          await serviceChanged();
        } else {
          setCustomFormOpen(true);
        }
      } catch (nextError) {
        setProbe(null);
        setError(errorText(nextError));
        setCustomFormOpen(true);
      } finally {
        setTesting(false);
      }
      return;
    }
    setEndpoint(candidate.endpoint);
    setModel(candidate.suggestedModel);
    if (configuredExplicitly) {
      try {
        await saveSetting("ai_embedding_configured", "false");
        await serviceChanged();
      } catch (nextError) {
        setError(errorText(nextError));
      }
      return;
    }
    setCustomFormOpen(true);
  };

  const switchToAutoReuse = async () => {
    setError(null);
    setProbe(null);
    try {
      await saveSetting("ai_embedding_configured", "false");
      await serviceChanged();
      setCustomFormOpen(false);
    } catch (nextError) {
      setError(errorText(nextError));
    }
  };

  const manualDisclosureLabel = bannerMode === "reusing" || bannerMode === "offer_reuse"
    ? (isZh ? "改用独立搜索模型（自定义地址与密钥）" : "Use a separate search model (custom URL & key)")
    : (isZh ? "编辑独立搜索模型配置" : "Edit standalone search model");

  const reusingMessage = (() => {
    const modelName = availability.model || "text-embedding-3-small";
    const dims = availability.dimensions;
    const detail = dims ? `${modelName} · ${dims}` : modelName;
    if (isZh) {
      return reusableName
        ? `已自动复用「${reusableName}」的端点与密钥（${detail}），无需重复填写。`
        : `已自动复用当前 AI 服务的端点与密钥（${detail}），无需重复填写。`;
    }
    return reusableName
      ? `Reusing ${reusableName}'s endpoint and key automatically (${detail}) — no duplicate setup needed.`
      : `Reusing your active AI service automatically (${detail}) — no duplicate setup needed.`;
  })();

  const offerReuseMessage = (() => {
    if (!reusable || !reusableName) return "";
    if (reusable.keyless) {
      return isZh
        ? `检测到已配置本机服务「${reusableName}」，可一键复用其地址，无需重复填写。`
        : `Detected local service ${reusableName}. Reuse its endpoint in one click.`;
    }
    return isZh
      ? `检测到已配置「${reusableName}」，可一键填入同源端点，无需重复查找地址。`
      : `Detected ${reusableName}. Fill its compatible embeddings endpoint in one click.`;
  })();

  const explicitReadyMessage = (() => {
    const base = t("settings.ai.embeddingAvailable", {
      dimensions: probe?.dimensions ?? availability.dimensions,
      latency: probe?.latencyMs ?? "-",
    });
    const activeModel = availability.model || cleanText(model);
    return activeModel ? `${activeModel} · ${base}` : base;
  })();

  const row = deriveLibraryIndexRow({ available: availability.available, needs, batch });
  const innerCounters =
    bookProgress?.state === "running" ? visibleCounters(bookProgress, bookSummary) : null;
  const fraction = row.kind === "running" ? overallFraction(row, innerCounters) : null;
  const batchBooks = row.kind === "running" || row.kind === "finished" ? row.books : null;
  const showBackgroundNudge = !settingsLoading && profilesLoaded && shouldNudgeBackgroundModel({
    profiles,
    backgroundProfileId: settings.ai_background_profile_id,
    contextLinesEnabled: contextLinesOn,
    credentials,
  });

  const batchCostBookCount =
    row.kind === "idle" && row.pending > 0
      ? row.pending
      : row.kind === "finished"
        ? row.failed
        : 0;
  const batchCost = !settingsLoading && profilesLoaded && batchCostBookCount > 0
    ? estimateLibraryIndexCost({
        bookCount: batchCostBookCount,
        profiles,
        backgroundProfileId: settings.ai_background_profile_id,
        contextLinesEnabled: contextLinesOn,
        credentials,
      })
    : null;
  const batchCostLine = (() => {
    if (!batchCost) return null;
    if (batchCost.kind === "local") {
      return t("settings.ai.batchCostLocal", { count: batchCost.bookCount });
    }
    if (batchCost.kind === "yuan") {
      return t("settings.ai.batchCostYuan", {
        count: batchCost.bookCount,
        yuan: formatYuan(batchCost.yuan),
        model: modelDisplayName(batchCost.model),
      });
    }
    if (batchCost.kind === "tokens") {
      const scale = tokenScaleFor(i18n.language);
      const tokenText = needsUnit(batchCost.tokens, scale)
        ? t(`settings.autoAnalysis.tokens.${scale}`, { amount: compactTokens(batchCost.tokens, scale) })
        : t("settings.autoAnalysis.tokens.plain", { amount: compactTokens(batchCost.tokens, scale) });
      return t("settings.ai.batchCostTokens", {
        count: batchCost.bookCount,
        tokens: tokenText,
        model: modelDisplayName(batchCost.model),
      });
    }
    return t("settings.ai.batchCostNeedsBackground");
  })();

  const batchHint = () => {
    switch (row.kind) {
      case "unavailable":
        return t("settings.ai.batchUnavailable");
      case "idle":
        return row.pending > 0 ? t("settings.ai.batchIdle") : t("settings.ai.batchAllReady");
      case "running":
        return row.current > 0
          ? t("settings.ai.batchRunning", { current: row.current, total: row.total })
          : t("settings.ai.batchStarting");
      case "finished":
        return t(row.cancelled ? "settings.ai.batchStopped" : "settings.ai.batchFinished", {
          done: row.done,
          failed: row.failed,
        });
    }
  };

  const batchAction = () => {
    if (row.kind === "running") {
      // Outlined rather than filled: stopping is the smaller of the two things
      // on offer here, and near-instant, so it needs no weight to be found.
      return (
        <button
          type="button"
          onClick={() => void stopBatch()}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border px-2.5 text-body font-medium text-danger-text transition-colors hover:bg-bg-input touch:h-11"
        >
          {t("settings.ai.batchStop")}
        </button>
      );
    }
    if (row.kind === "finished") {
      return (
        <Button size="sm" onClick={() => void startBatch(failedBookIds(batch))} disabled={batchBusy}>
          {batchBusy && <Spinner size="sm" />}
          {t("settings.ai.batchRetry")}
        </Button>
      );
    }
    if (row.kind === "idle" && row.pending > 0) {
      return (
        <Button size="sm" onClick={() => void startBatch()} disabled={batchBusy}>
          {batchBusy && <Spinner size="sm" />}
          {t("settings.ai.batchBuildCount", { count: row.pending })}
        </Button>
      );
    }
    return (
      <Button size="sm" variant="secondary" disabled>
        {t("settings.ai.batchBuild")}
      </Button>
    );
  };

  const manualFormFields = (
    <>
      <Row
        stacked
        title={t("settings.ai.embeddingEndpoint")}
        control={(
          <Input
            value={endpoint}
            onChange={(event) => setEndpoint(event.target.value)}
            onFocus={(event) => { focusedValueRef.current = event.currentTarget.value; }}
            onBlur={(event) => {
              const next = cleanText(event.currentTarget.value);
              setEndpoint(next);
              if (next !== cleanText(focusedValueRef.current)) void testEmbedding({ endpoint: next });
            }}
            placeholder="http://localhost:11434/v1/embeddings"
          />
        )}
      />
      <Row
        stacked
        title={t("settings.ai.embeddingModel")}
        control={(
          <Input
            value={model}
            onChange={(event) => setModel(event.target.value)}
            onFocus={(event) => { focusedValueRef.current = event.currentTarget.value; }}
            onBlur={(event) => {
              const next = cleanText(event.currentTarget.value);
              setModel(next);
              if (next !== cleanText(focusedValueRef.current)) void testEmbedding({ model: next });
            }}
            placeholder="text-embedding-3-small"
          />
        )}
      />
      <Row
        stacked
        title={t("settings.ai.embeddingKey")}
        control={(
          <div className="flex items-center gap-2">
            <Input
              className="min-w-0 flex-1"
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              {...keyCommit}
              placeholder={t("settings.ai.embeddingKeyPlaceholder")}
            />
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void testEmbedding()}
              disabled={testing || !cleanText(endpoint) || !cleanText(model)}
            >
              {testing ? <Spinner size="md" fallback={<Activity size={14} />} /> : <Activity size={14} />}
              {t("settings.ai.embeddingTest")}
            </Button>
          </div>
        )}
      >
        {(probe || availability.available) && (
          <p className={`text-caption ${probe?.ok === false ? "text-danger-text" : "text-success-text"}`}>
            {probe?.ok === false
              ? t("settings.ai.embeddingFailed")
              : t("settings.ai.embeddingAvailable", {
                  dimensions: probe?.dimensions ?? availability.dimensions,
                  latency: probe?.latencyMs ?? "-",
                })}
          </p>
        )}
      </Row>
    </>
  );

  // This page reads for itself. Without that read the fields hold defaults, and
  // a passing test would save them over the stored address and model.
  if (!loaded) {
    return failed ? <SettingsLoadFailed busy={settingsLoading} onRetry={() => void refreshSettings()} /> : null;
  }

  return (
    <div className="pb-6">
      <SettingsGroup>
        <Row
          title={t("settings.askBook.switch")}
          hint={askHint}
          control={(
            <Toggle
              checked={askOn}
              onChange={(enabled) => void toggleAskBook(enabled)}
              disabled={switching || !profilesLoaded || askSwitchDisabled(askOn, askKind)}
              label={t("settings.askBook.switch")}
            />
          )}
        />
      </SettingsGroup>

      {askOn && <AskBookList books={askBooks} />}

      {/* Everything a run is made of. The switch above needs none of it. */}
      <details className="group/more mt-4" data-ask-book-more="">
        <summary className="inline-flex cursor-pointer list-none items-center gap-1 px-1 py-1 text-caption text-text-secondary hover:text-text-primary touch:min-h-11 [&::-webkit-details-marker]:hidden">
          {t("settings.askBook.more")}
          <ChevronRight size={12} aria-hidden="true" className="shrink-0 transition-transform duration-[var(--motion-instant)] group-open/more:rotate-90 motion-reduce:transition-none" />
        </summary>
        <div className="mt-3">
      <SettingsGroup
        label={t("settings.ai.embeddingTitle")}
        footnote={<DetailedHint hint={t("settings.ai.embeddingHint")} detail={t("settings.ai.embeddingDetail")} />}
      >
        {bannerMode === "reusing" && (
          <SettingsNotice tone="ok" className="max-md:flex-wrap">
            <span className="text-caption leading-5 text-text-secondary" data-embedding-reuse="auto">
              {reusingMessage}
            </span>
          </SettingsNotice>
        )}

        {bannerMode === "offer_reuse" && reusable && (
          <SettingsNotice
            tone="accent"
            className="max-md:flex-wrap"
            action={(
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void reuseExistingService(reusable)}
                disabled={testing}
              >
                {testing && <Spinner size="sm" />}
                {isZh ? "一键复用" : "Reuse now"}
              </Button>
            )}
          >
            <span className="text-caption leading-5 text-text-secondary" data-embedding-reuse="offer">
              {offerReuseMessage}
            </span>
          </SettingsNotice>
        )}

        {bannerMode === "explicit_ready" && (
          <SettingsNotice
            tone="ok"
            className="max-md:flex-wrap"
            action={reusable?.autoKeyReuse ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void switchToAutoReuse()}
                disabled={testing}
              >
                {isZh ? "改用已有 AI 服务" : "Reuse AI service"}
              </Button>
            ) : undefined}
          >
            <span className="text-caption leading-5 text-text-secondary" data-embedding-reuse="explicit">
              {explicitReadyMessage}
            </span>
          </SettingsNotice>
        )}

        {bannerMode === "manual" ? (
          manualFormFields
        ) : (
          <details
            className="group"
            open={showManualFormOpen}
            onToggle={(event) => setCustomFormOpen(event.currentTarget.open)}
            data-embedding-custom-disclosure=""
          >
            <DisclosureSummary className="px-1 py-2 text-caption text-text-secondary hover:text-text-primary">
              {manualDisclosureLabel}
            </DisclosureSummary>
            <div className="mt-1">{manualFormFields}</div>
          </details>
        )}
      </SettingsGroup>

      <div className="settings-group">
      {/* Not tied to the switch above: the sentence also feeds the full-text
          index, which works with no search model at all. */}
      <div className="settings-row py-3">
        <div className="flex min-h-[38px] items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h4 className="text-body font-medium text-text-primary">{t("settings.ai.contextLines")}</h4>
            <DetailedHint
              className="mt-0.5"
              hint={t("settings.ai.contextLinesHint")}
              detail={t("settings.ai.contextLinesDetail")}
            />
          </div>
          <Toggle
            checked={contextLinesOn}
            onChange={(enabled) => void toggleContextLines(enabled)}
            label={t("settings.ai.contextLines")}
          />
        </div>
        {showBackgroundNudge && (
          <SettingsNotice
            tone="accent"
            className="mt-2.5 mb-0! max-md:flex-wrap"
            action={(
              <Button
                variant="secondary"
                size="sm"
                onClick={() => openSettings({ section: "services", view: "models" })}
              >
                {t("settings.ai.contextLinesChooseBackground")}
              </Button>
            )}
          >
            <span className="text-caption leading-5 text-text-primary" data-context-lines-background-nudge="">
              {t("settings.ai.contextLinesNeedsBackground")}
            </span>
          </SettingsNotice>
        )}
        {contextLinesRunning && progress && (
          <>
            <p className="mt-1.5 text-caption text-text-muted">
              {t("settings.ai.contextLinesRunning", { book: progress.book_title })}
            </p>
            <div className="mt-1.5 flex max-w-[210px] items-center gap-2">
              <ProgressBar
                className="flex-1"
                value={progress.total > 0 ? progress.done / progress.total : null}
                label={t("settings.ai.contextLinesRunning", { book: progress.book_title })}
              />
              {progress.total > 0 && (
                <span className="shrink-0 text-caption tabular-nums text-text-muted">
                  {t("settings.ai.contextLinesProgress", { done: progress.done, total: progress.total })}
                </span>
              )}
            </div>
          </>
        )}
        {contextLinesPartial && progress && (
          <div className="mt-2 flex items-start gap-2 rounded-md bg-bg-muted px-2.5 py-2">
            <p className="min-w-0 flex-1 text-caption leading-[1.55] text-text-secondary">
              {t("settings.ai.contextLinesPartial", { book: progress.book_title, count: progress.failed })}
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              onClick={() => void resume()}
              disabled={resuming}
            >
              {resuming && <Spinner size="sm" />}
              {t("settings.ai.contextLinesResume")}
            </Button>
          </div>
        )}
      </div>

      {/* Hidden where Calibre is not found, unless it is already on: then it
          stays so it can be turned off. */}
      {platform.hasFormatConvert && (canConvert || settings[CONVERTED_BOOKS_KEY] === "true") && (
        <Row
          title={t("settings.ai.convertedBooks")}
          hint={t("settings.ai.convertedBooksHint")}
          control={(
            <Toggle
              checked={settings[CONVERTED_BOOKS_KEY] === "true"}
              onChange={(enabled) => void toggleConvertedBooks(enabled)}
              label={t("settings.ai.convertedBooks")}
            />
          )}
        />
      )}

      {/* The whole library at once, last on the page: everything above it is
          what a run needs configured, and this is the one control that spends
          the model. */}
      <div className="settings-row py-3">
        <div className="flex min-h-[67px] items-center justify-between gap-4 max-sm:flex-wrap">
          <div className="min-w-0 flex-1">
            <h4 className="text-body font-medium text-text-primary">{t("settings.ai.batchTitle")}</h4>
            <p className="mt-0.5 max-w-[400px] text-caption leading-[1.55] text-text-muted">{batchHint()}</p>
            {batchCostLine && (
              <p
                className="mt-1 max-w-[400px] text-caption leading-[1.55] text-text-secondary"
                data-batch-cost-estimate=""
              >
                {batchCostLine}
              </p>
            )}
          </div>
          {batchAction()}
        </div>

        {row.kind === "running" && (
          <ProgressBar
            className="mt-1"
            value={fraction}
            label={t("settings.ai.batchProgress")}
          />
        )}

        {batchBooks && batchBooks.length > 0 && (
          <ul aria-label={t("settings.ai.batchBookList")} className="mt-3 rounded-md bg-bg-surface">
            {batchBooks.map((book) => (
              <BatchBookRow
                key={book.bookId}
                book={book}
                phase={book.state === "running" ? bookProgress : null}
                counters={book.state === "running" ? innerCounters : null}
              />
            ))}
          </ul>
        )}

        {batchError && <p className="mt-2 text-caption text-danger-text">{batchError}</p>}
      </div>
      </div>
        </div>
      </details>

      {error && <p className="mt-3 text-caption text-danger-text">{error}</p>}
    </div>
  );
}

const NOT_READY_KEYS: Record<string, string> = {
  missing: "settings.ai.batchBookNotReady.missing",
  unsupported: "settings.ai.batchBookNotReady.unsupported",
  building: "settings.ai.batchBookNotReady.building",
  failed: "settings.ai.batchBookNotReady.failed",
};

/**
 * One book in the batch. A failure is shown in the reader's own words; the
 * provider's string is kept on the title attribute, where it can be read
 * without being the thing the row says.
 */
function BatchBookRow({
  book,
  phase,
  counters,
}: {
  book: BatchBookStatus;
  phase: IndexProgress | null;
  counters: { done: number; total: number } | null;
}) {
  const { t } = useTranslation();
  const notReady = notReadyStatus(book.message);
  const failureText = notReady && NOT_READY_KEYS[notReady] ? t(NOT_READY_KEYS[notReady]) : t("settings.ai.batchBookFailed");
  const phaseLabel = phase ? t(`indexManager.phase.${phase.phase}`) : null;

  const status = () => {
    switch (book.state) {
      case "done":
        return { text: t("settings.ai.batchBookDone"), tone: "text-success-text" };
      case "failed":
        return { text: failureText, tone: "text-danger-text" };
      case "running":
        return {
          text:
            phaseLabel && counters
              ? t("settings.ai.batchBookProgress", { phase: phaseLabel, done: counters.done, total: counters.total })
              : (phaseLabel ?? t("settings.ai.batchBookRunning")),
          tone: "text-accent-text",
        };
      default:
        return { text: t("settings.ai.batchBookPending"), tone: "text-text-muted" };
    }
  };

  const { text, tone } = status();
  const chunks = visibleChunkCount(book);

  return (
    <li className="flex items-center gap-2.5 border-b border-border-light px-3 py-2.5 text-body last:border-b-0">
      <span className="flex w-4 shrink-0 justify-center">
        {book.state === "done" && <Check size={14} className="text-success-text" />}
        {book.state === "failed" && <AlertCircle size={14} className="text-danger-text" />}
        {book.state === "running" && <Spinner size="sm" className="text-accent-text" />}
      </span>
      <span className="min-w-0 flex-1 truncate text-text-primary">{book.title}</span>
      {/* Muted and to the left of a fixed-width verdict, so the counts line up
          down the column and can be compared at a glance without any of them
          competing with the verdict itself. A book that came back with twelve
          chunks next to neighbours in the thousands is the one thing this
          number exists to make visible. */}
      {chunks != null && (
        <span className="shrink-0 text-caption tabular-nums text-text-muted">
          {t("settings.ai.batchBookChunks", { count: chunks })}
        </span>
      )}
      <span className={`shrink-0 text-caption tabular-nums ${tone}`} title={book.state === "failed" ? book.message : undefined}>
        {text}
      </span>
    </li>
  );
}
