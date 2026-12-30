import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useSettings } from "../hooks/useSettings";
import { openAiSettings } from "../utils/openAiSettings";
import { deriveBookIndexNotice, type IndexDetails, type IndexProgress } from "./index-state";
import { contextLinesEnabled } from "./settings/context-lines";
import {
  deriveIndexOptimizeProgress,
  profilesNeedingCredentialCheck,
  shouldNudgeBackgroundModel,
  type ContextLineCredentialCandidate,
  type ContextLineProfileCandidate,
} from "./settings/auto-analysis-cost";
import ProgressBar from "./ui/ProgressBar";
import { readBookAiState } from "../services/book-ai-state";

interface AiPanelRetrievalStatusProps {
  active: boolean;
  bookId?: string;
  onOpenIndex: () => void;
}

interface BookAiIndexState {
  indexStatus: IndexDetails["status"];
}

interface IndexReadyEvent {
  status: IndexDetails["status"];
}

/**
 * Slim status strip inside the AI discussion panel:
 * 1. Local text-index readiness (`missing` / `building` / `failed` /
 *    `unsupported`) so the reader knows when whole-book retrieval is not ready
 *    and can start indexing in one tap.
 * 2. P3 background search-index optimization progress (`ai-index-progress-{bookId}`
 *    for `context` / `embed` phases), clickable to open the index manager.
 * 3. P2 light nudge when the reader only has cloud AI profiles configured and
 *    has not chosen a background model yet (never falls back to the main chat
 *    model silently).
 *
 * Returns `null` when none apply so it takes zero space and never crowds
 * the message stream.
 */
export default function AiPanelRetrievalStatus({
  active,
  bookId,
  onOpenIndex,
}: AiPanelRetrievalStatusProps) {
  const { t } = useTranslation();
  const { settings, loading: settingsLoading } = useSettings();
  const [profiles, setProfiles] = useState<ContextLineProfileCandidate[] | null>(null);
  const [credentials, setCredentials] = useState<ContextLineCredentialCandidate[]>([]);
  const [indexProgress, setIndexProgress] = useState<IndexProgress | null>(null);
  const [indexStatus, setIndexStatus] = useState<IndexDetails["status"] | undefined>(undefined);
  const [startingIndex, setStartingIndex] = useState(false);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    void (async () => {
      try {
        const list = await invoke<ContextLineProfileCandidate[]>("ai_list_profiles");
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
        }
      } catch {
        if (!disposed) {
          setCredentials([]);
          setProfiles([]);
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, [active, settings.ai_background_profile_id]);

  useEffect(() => {
    setIndexProgress(null);
    setIndexStatus(undefined);
    setStartingIndex(false);
    if (!bookId) return;
    let disposed = false;
    const stops: UnlistenFn[] = [];
    const track = (pending: Promise<UnlistenFn>) => {
      pending
        .then((unlisten) => {
          if (disposed) unlisten();
          else stops.push(unlisten);
        })
        .catch(() => {});
    };
    const refreshStatus = () => {
      readBookAiState<BookAiIndexState>(bookId)
        .then((next) => {
          if (!disposed) setIndexStatus(next.indexStatus);
        })
        .catch(() => {});
    };
    refreshStatus();
    track(listen<IndexProgress>(`ai-index-progress-${bookId}`, (event) => {
      if (disposed) return;
      const next = event.payload;
      setIndexProgress(next.state === "running" ? next : null);
      if (next.state !== "running") {
        setStartingIndex(false);
        refreshStatus();
      }
    }));
    track(listen<IndexReadyEvent>(`ai-index-ready-${bookId}`, (event) => {
      if (disposed) return;
      setIndexStatus(event.payload.status);
      if (event.payload.status !== "building") setStartingIndex(false);
    }));
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, [bookId, active]);

  useEffect(() => {
    if (indexStatus === "ready" || indexStatus === "building" || indexStatus === "unsupported") {
      setStartingIndex(false);
    }
  }, [indexStatus]);

  const handleBuildIndex = () => {
    if (!bookId) {
      onOpenIndex();
      return;
    }
    setStartingIndex(true);
    invoke("ai_update_book_index", { bookId }).catch(() => {
      setStartingIndex(false);
      onOpenIndex();
    });
  };

  const indexOptimize = deriveIndexOptimizeProgress(indexProgress);
  const effectiveIndexStatus = startingIndex ? "building" : indexStatus;
  const indexNotice = deriveBookIndexNotice(effectiveIndexStatus, indexProgress);
  const showBackgroundNudge = !settingsLoading && shouldNudgeBackgroundModel({
    profiles,
    backgroundProfileId: settings.ai_background_profile_id,
    contextLinesEnabled: contextLinesEnabled(settings),
    credentials,
  });

  if (!indexOptimize && !indexNotice && !showBackgroundNudge) return null;

  return (
    <div className="flex shrink-0 flex-col gap-1.5 px-4 pb-1.5">
      {indexNotice === "building" && (
        <div role="status" data-ai-index-status="building">
          <button
            type="button"
            onClick={onOpenIndex}
            className="w-full cursor-pointer text-left text-caption text-text-muted transition-colors hover:text-text-secondary"
          >
            <span className="block truncate">{t("ai.indexStatus.building")}</span>
            <ProgressBar
              className="mt-1 w-full"
              value={null}
              label={t("ai.indexStatus.building")}
            />
          </button>
        </div>
      )}
      {(indexNotice === "missing" || indexNotice === "failed") && (
        <p
          role="status"
          data-ai-index-status={indexNotice}
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-caption text-text-muted"
        >
          <span className="min-w-0">
            {t(indexNotice === "failed" ? "ai.indexStatus.failed" : "ai.indexStatus.missing")}
          </span>
          <button
            type="button"
            onClick={handleBuildIndex}
            disabled={startingIndex}
            className="shrink-0 cursor-pointer font-medium text-accent-text hover:opacity-75 disabled:cursor-default disabled:opacity-50"
          >
            {t(indexNotice === "failed" ? "ai.indexStatus.retryAction" : "ai.indexStatus.buildAction")}
          </button>
        </p>
      )}
      {indexNotice === "unsupported" && (
        <p
          role="status"
          data-ai-index-status="unsupported"
          className="text-caption text-text-muted"
        >
          {t("ai.indexStatus.unsupported")}
        </p>
      )}
      {indexOptimize && (
        <div role="status" data-ai-index-progress={indexOptimize.phase}>
          <button
            type="button"
            onClick={onOpenIndex}
            className="w-full cursor-pointer text-left text-caption text-text-muted transition-colors hover:text-text-secondary"
          >
            <span className="flex items-center justify-between gap-2">
              <span className="min-w-0 truncate">
                {t("ai.indexOptimizing", { phase: t(`indexManager.phase.${indexOptimize.phase}`) })}
              </span>
              {indexOptimize.total > 0 && (
                <span className="shrink-0 tabular-nums">
                  {indexOptimize.done}/{indexOptimize.total}
                </span>
              )}
            </span>
            <ProgressBar
              className="mt-1 w-full"
              value={indexOptimize.fraction}
              label={t("ai.indexOptimizing", { phase: t(`indexManager.phase.${indexOptimize.phase}`) })}
            />
          </button>
        </div>
      )}
      {showBackgroundNudge && (
        <p
          role="status"
          data-ai-background-nudge=""
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-caption text-text-muted"
        >
          <span className="min-w-0">{t("ai.backgroundModelNudge")}</span>
          <button
            type="button"
            onClick={() => void openAiSettings()}
            className="shrink-0 cursor-pointer font-medium text-accent-text hover:opacity-75"
          >
            {t("ai.backgroundModelNudgeAction")}
          </button>
        </p>
      )}
    </div>
  );
}
