import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertCircle, Plus } from "../icons.ts";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Spinner from "../ui/Spinner";
import { SettingsGroup, SettingsSubPageHeader } from "./SettingsRow";
import { SettingsStackContext } from "./settings-stack";
import AiServiceRows, { type ServiceStatus } from "./AiServiceRows";
import AiModelRows from "./AiModelRows";
import { modelDisplayName } from "./ai-prices";
import {
  modelToRecheck,
  serviceDefaultName,
  serviceName,
  serviceProblem,
  serviceProblemFoundAt,
  serviceSite,
  type AiService,
} from "./ai-service-view";
import AiModelDetail from "./AiModelDetail";
import ConnectionResult from "./ConnectionResult";
import { checkFailureLine } from "./check-failure";
import { enqueueByKey } from "../../utils/write-queue";
import AiServiceDetail from "./AiServiceDetail";
import AiRoleRows, { AI_ROLES_MANUAL_KEY, autoAssignRoleUpdates } from "./AiRoleRows";
import AddModelDialog, { type AddModelStart } from "./AddModelDialog";
import type { AddModelTarget, NewServiceKind } from "./ai-add-target";
import { takeConnectRequest } from "../settings-open";
import ConnectServiceFlow, { type ConnectStep } from "./ConnectServiceFlow";
import { useServiceDraft } from "./useServiceDraft";
import { type AiConnectionTestResult, type AiCredential, type AiEffortHints, type AiProfile, type OAuthStatus } from "./ai-profile";
import { inferOfflineEffortHints } from "./ai-reasoning";
import { flatOrder, groupServices, serviceKeyOf } from "./ai-services";
import { isUsableHere, roleRoute } from "./role-route";
import { AI_ROLES, ROLE_SETTING_KEY } from "./ai-roles";
import type { AiRole } from "./ai-roles";
import { isLocalModelServerProvider } from "./aiPresets";
import { isProfileConfigComplete } from "./ai-draft-profiles";
import MissingKeyNotice from "./MissingKeyNotice";
import ModelCheckNotice from "./ModelCheckNotice";
import { missingKeyState, wantsMissingKeyNotice, type MissingKeyPeer } from "./missing-key";
import type { SettingsProps } from "./types";
import { platform } from "../../services/platform";
import { getAllSettings, useSettings } from "../../hooks/useSettings";
import { useModelChecks } from "../../hooks/useModelChecks";
import { modelNoticeFor } from "../../utils/modelCheck";
import { rechargePageKey, rechargeUrlFor } from "../../utils/aiFailure";
import { useRetryOnReturn } from "../../hooks/useRetryOnReturn";
import { cleanText } from "../../utils/cleanInput";
import { announceAiConfigChange } from "../onboarding/ai-configured";
import AutoAnalysisIntro from "../onboarding/AutoAnalysisIntro";
import BackgroundStartCard from "./BackgroundStartCard";
import {
  AUTO_ANALYSIS_INTRO_KEY,
  AUTO_ANALYSIS_INTRO_PENDING,
  isAutoAnalysisIntroPending,
  shouldIntroduceAutoAnalysis,
} from "../onboarding/onboarding-state";

interface AiSettingsProps extends SettingsProps {
  onSaveRef?: (save: (() => void) | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  /** A service's or a model's page reports its way back, so Escape and the edge swipe go up one. */
  onSubPageChange?: (back: (() => void) | null) => void;
}

/** What a render function gives, in its own spaced block, or nothing. */
function Shown({ render, resultOf }: { render: () => ReactNode; resultOf?: string }) {
  const node = render();
  return node ? <div className="mb-3" data-ai-model-result={resultOf}>{node}</div> : null;
}

/** As much of `sync_status` as the missing-key notice reads. */
interface SyncStatusPeers {
  peers: MissingKeyPeer[];
}

/** Shared so an unopened model does not remount its field on every render. */

/** The settings that point at a model; a deleted model is cleared from each. */
const PROFILE_CHOICE_KEYS = [
  "ai_reading_profile_id",
  "ai_lookup_profile_id",
  "ai_background_profile_id",
  "ai_summary_profile_id",
  "quiz_ai_profile_id",
] as const;

const PROFILE_CONFIG_KEYS = [
  "label",
  "provider",
  "auth_mode",
  "base_url",
  "api_mode",
  "model",
  "temperature",
  "reasoning_effort",
  "reasoning_effort_all_features",
  "keep_alive",
] as const;

function sameProfileConfig(left: AiProfile | undefined, right: AiProfile | undefined): boolean {
  if (!left || !right) return false;
  return PROFILE_CONFIG_KEYS.every((key) => left[key] === right[key]);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function updateOne<T extends { id: string }>(items: T[], id: string, patch: Partial<T>): T[] {
  return items.map((item) => item.id === id ? { ...item, ...patch } : item);
}

/**
 * A top-up page as the reader typed it, made into an address 「去充值」 can
 * open: an address without its scheme gets `https://`; one with another
 * scheme is not a web page and is refused (`null`). Empty means the default.
 */
function rechargePageInput(value: string): string | null {
  const page = cleanText(value);
  if (!page) return "";
  if (/^https?:\/\//i.test(page)) return page;
  if (/^[a-z][a-z0-9+.-]*:/i.test(page)) return null;
  return `https://${page}`;
}

/** The new service a draft row stands for, written as soon as there is a key to list models with. */
/**
 * 模型 (12-06, second batch H1b): the models this reader has, grouped by the
 * service each comes from and in the order Lantern falls back through them;
 * which one each of the three jobs uses; then what syncs and how often each
 * job ran. How the assistant answers lives on the 讨论 tab.
 */
export default function AiSettings({ showSavedToast, onSaveRef, onDirtyChange, onSubPageChange }: AiSettingsProps) {
  const { t } = useTranslation();
  const stack = useContext(SettingsStackContext);
  const stackRef = useRef(stack);
  useLayoutEffect(() => {
    stackRef.current = stack;
  });
  const { settings, save: saveSetting, saveBulk: saveSettings, refresh: refreshSettings } = useSettings();
  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [savedProfiles, setSavedProfiles] = useState<AiProfile[]>([]);
  const [credentials, setCredentials] = useState<Record<string, AiCredential[]>>({});
  const credentialsRef = useRef<Record<string, AiCredential[]>>({});
  useEffect(() => {
    credentialsRef.current = credentials;
  }, [credentials]);
  const { checks: modelChecks, refresh: refreshModelChecks, recheck: recheckModel } = useModelChecks();
  const [effortHints, setEffortHints] = useState<Record<string, AiEffortHints>>({});
  const [testResults, setTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [staleHealthIds, setStaleHealthIds] = useState<Set<string>>(() => new Set());
  const [localExpandedId, setLocalExpandedId] = useState<string | null>(null);
  const [localExpandedServiceKey, setLocalExpandedServiceKey] = useState<string | null>(null);
  // 「换一把密钥」 on a check result: the service whose key field gets the cursor.
  const [localFocusKeyOf, setLocalFocusKeyOf] = useState<string | null>(null);
  // Models just added, waiting for their first check.
  const [toCheck, setToCheck] = useState<string[]>([]);
  const [addStart, setAddStart] = useState<AddModelStart | null>(null);
  // 接入服务 (P2): open, on which step, and where it started.
  const [localConnect, setLocalConnect] = useState<{ kind?: NewServiceKind; query?: string; nonce: number } | null>(null);
  const [localConnectStep, setLocalConnectStep] = useState<ConnectStep>("kind");

  const stackRoute = stack ? stack.subPageRoute : null;
  const expandedServiceKey = stack
    ? (stackRoute?.kind === "aiService" || stackRoute?.kind === "aiModel" ? stackRoute.serviceKey : null)
    : localExpandedServiceKey;
  const expandedId = stack
    ? (stackRoute?.kind === "aiModel" ? stackRoute.profileId : null)
    : localExpandedId;
  const focusKeyOf = stack
    ? (stackRoute?.kind === "aiService" && stackRoute.focusKey ? stackRoute.serviceKey : null)
    : localFocusKeyOf;
  const connect = stack
    ? (stackRoute?.kind === "aiConnect"
      ? { kind: stackRoute.serviceKind, query: stackRoute.query, nonce: stackRoute.nonce }
      : null)
    : localConnect;
  const connectStep: ConnectStep = stack
    ? (stackRoute?.kind === "aiConnect" ? stackRoute.step : "kind")
    : localConnectStep;

  const openServicePage = useCallback((serviceKey: string, title?: string, focusKey = false) => {
    const activeStack = stackRef.current;
    if (activeStack) {
      activeStack.navigateSubPage({ kind: "aiService", serviceKey, title, focusKey });
      return;
    }
    setLocalExpandedId(null);
    setLocalFocusKeyOf(focusKey ? serviceKey : null);
    setLocalExpandedServiceKey(serviceKey);
  }, []);

  const closeServicePage = useCallback(() => {
    const activeStack = stackRef.current;
    if (activeStack) {
      activeStack.navigateSubPage(null);
      return;
    }
    setLocalFocusKeyOf(null);
    setLocalExpandedServiceKey(null);
  }, []);

  const openModelPage = useCallback((serviceKey: string, profileId: string, serviceTitle?: string, title?: string) => {
    const activeStack = stackRef.current;
    if (activeStack) {
      activeStack.navigateSubPage({ kind: "aiModel", serviceKey, serviceTitle, profileId, title });
      return;
    }
    setLocalExpandedServiceKey(serviceKey);
    setLocalExpandedId(profileId);
  }, []);

  const closeModelPage = useCallback(() => {
    const activeStack = stackRef.current;
    if (activeStack) {
      const route = activeStack.subPageRoute;
      if (route?.kind === "aiModel") {
        activeStack.navigateSubPage({
          kind: "aiService",
          serviceKey: route.serviceKey,
          title: route.serviceTitle,
        });
      } else {
        activeStack.navigateSubPage(null);
      }
      return;
    }
    setLocalExpandedId(null);
  }, []);

  const updateConnectStep = useCallback((step: ConnectStep) => {
    const activeStack = stackRef.current;
    if (activeStack) {
      const route = activeStack.subPageRoute;
      if (route?.kind === "aiConnect") {
        activeStack.replaceSubPage({ ...route, step });
      }
      return;
    }
    setLocalConnectStep(step);
  }, []);

  const closeConnect = useCallback(() => {
    const activeStack = stackRef.current;
    if (activeStack) {
      activeStack.navigateSubPage(null);
      return;
    }
    setLocalConnect(null);
  }, []);
  const [addNonce, setAddNonce] = useState(0);
  const [effortRevision, setEffortRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<OAuthStatus>({ connected: false, account_id: null });
  const [oauthLoading, setOauthLoading] = useState(false);
  const [peers, setPeers] = useState<MissingKeyPeer[]>([]);
  const [firstSeenMissing, setFirstSeenMissing] = useState<Record<string, number>>({});
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  // 「重新检测」 on a service a request found a problem with (E2b), by its key.
  const [retestingKey, setRetestingKey] = useState<string | null>(null);
  const [graceNow, setGraceNow] = useState(() => Date.now());
  // Up here at once; stored too, so it is still up after another tab.
  const [introduceHere, setIntroduceHere] = useState(false);
  const introAnsweredRef = useRef(false);
  const introduceAuto = introduceHere || isAutoAnalysisIntroPending(settings);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const profilesRef = useRef<AiProfile[]>([]);
  const savedProfilesRef = useRef<AiProfile[]>([]);
  const { draftId, discard: discardDraft, listModels: listServiceModels, addModels: addServiceModels } = useServiceDraft();
  const saveInFlightRef = useRef<Promise<void> | null>(null);
  const saveRequestedRef = useRef(false);
  const saveNotificationRequestedRef = useRef(false);
  const flushOnUnmountRef = useRef<() => void>(() => {});
  const mountedRef = useRef(false);

  const replaceProfiles = useCallback((next: AiProfile[]) => {
    profilesRef.current = next;
    setProfiles(next);
  }, []);

  const replaceSavedProfiles = useCallback((next: AiProfile[]) => {
    savedProfilesRef.current = next;
    setSavedProfiles(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flushOnUnmountRef.current();
    };
  }, []);

  const dirtyIds = useMemo(() => {
    const saved = new Map(savedProfiles.map((profile) => [profile.id, profile]));
    return new Set(profiles.filter((profile) => !sameProfileConfig(profile, saved.get(profile.id))).map((profile) => profile.id));
  }, [profiles, savedProfiles]);

  const dirtyIdsRef = useRef(dirtyIds);
  useEffect(() => {
    dirtyIdsRef.current = dirtyIds;
  }, [dirtyIds]);

  const validDirtyIds = useMemo(() => new Set(
    profiles
      .filter((profile) => dirtyIds.has(profile.id) && isProfileConfigComplete(profile))
      .map((profile) => profile.id),
  ), [dirtyIds, profiles]);

  const refreshCredentials = useCallback(async (profileId: string) => {
    const next = await invoke<AiCredential[]>("ai_list_credentials", { profileId });
    setCredentials((current) => {
      const updated = { ...current, [profileId]: next };
      credentialsRef.current = updated;
      return updated;
    });
    return next;
  }, []);

  const load = useCallback(async (): Promise<{ profiles: AiProfile[]; credentials: Record<string, AiCredential[]> } | null> => {
    setError(null);
    try {
      const nextProfiles = await invoke<AiProfile[]>("ai_list_profiles");
      const credentialEntries = await Promise.all(
        nextProfiles.map(async (profile) => [
          profile.id,
          await invoke<AiCredential[]>("ai_list_credentials", { profileId: profile.id }),
        ] as const),
      );
      const nextCredentials = Object.fromEntries(credentialEntries);
      replaceProfiles(nextProfiles);
      replaceSavedProfiles(nextProfiles);
      credentialsRef.current = nextCredentials;
      setCredentials(nextCredentials);
      const activeStack = stackRef.current;
      if (activeStack) {
        const route = activeStack.subPageRoute;
        if (
          activeStack.isActive
          && route?.kind === "aiModel"
          && !nextProfiles.some((profile) => profile.id === route.profileId)
        ) {
          activeStack.replaceSubPage({
            kind: "aiService",
            serviceKey: route.serviceKey,
            title: route.serviceTitle,
          });
        }
      } else {
        setLocalExpandedId((current) => current && nextProfiles.some((profile) => profile.id === current) ? current : null);
      }
      try {
        setOauthStatus(await invoke<OAuthStatus>("openai_oauth_status"));
      } catch {
        // OAuth is optional; profile and API-key configuration remain usable.
      }
      return { profiles: nextProfiles, credentials: nextCredentials };
    } catch (nextError) {
      setError(errorText(nextError));
      return null;
    } finally {
      setLoading(false);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh a standby frame when a swipe/pop returns it to active, so edits
  // committed on a deeper live frame show up immediately.
  const prevStackActiveRef = useRef(stack?.isActive ?? true);
  useEffect(() => {
    const isActiveNow = stack?.isActive ?? true;
    const wasActive = prevStackActiveRef.current;
    prevStackActiveRef.current = isActiveNow;
    if (isActiveNow && !wasActive && dirtyIdsRef.current.size === 0) {
      void load();
    }
  }, [load, stack?.isActive]);

  useEffect(() => {
    onDirtyChange?.(dirtyIds.size > 0);
  }, [dirtyIds, onDirtyChange]);

  // The library banner and the reading rows ask again on this. Not while a
  // save is running: a toggle shows its new state before the write is done.
  useEffect(() => {
    if (loading || busyId !== null) return;
    announceAiConfigChange();
  }, [busyId, credentials, loading, savedProfiles]);

  // A request that hit an unsupported level clears it server-side and may have
  // just learned the real ones, so pull both back in.
  useEffect(() => {
    const unlisten = listen("ai-reasoning-effort-cleared", () => {
      setEffortRevision((value) => value + 1);
      if (dirtyIdsRef.current.size === 0) void load();
    });
    return () => {
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [load]);

  // Another device changed a service or key and the sync pass applied it here.
  useEffect(() => {
    const unlisten = listen("ai-config-changed", () => {
      if (dirtyIdsRef.current.size === 0) void load();
    });
    return () => {
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [load]);

  // Effort levels are learned from a rejection; load them for the open model.
  const openProfile = profiles.find((profile) => profile.id === expandedId);
  const openProfileKey = openProfile
    ? `${openProfile.provider}|${openProfile.base_url ?? ""}|${openProfile.model}`
    : "";
  useEffect(() => {
    if (!openProfile) return;
    let active = true;
    invoke<AiEffortHints>("ai_reasoning_effort_options", {
      provider: openProfile.provider,
      baseUrl: openProfile.base_url?.trim() || null,
      model: openProfile.model,
    })
      .then((hints) => {
        if (active) setEffortHints((current) => ({ ...current, [openProfile.id]: hints }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the endpoint identity, not the profile object
  }, [openProfile?.id, openProfileKey, effortRevision]);


  // Up one page: from a model to its service, from a service to the list.
  const pageDepth = connect ? 3 : expandedId != null ? 2 : expandedServiceKey != null ? 1 : 0;
  useEffect(() => {
    if (stack && !stack.isActive) return;
    if (pageDepth === 0) {
      onSubPageChange?.(null);
      return;
    }
    onSubPageChange?.(() => {
      if (pageDepth === 3) {
        if (connectStep === "models") updateConnectStep(connect?.kind === "ollama" || connect?.kind === "lmstudio" ? "kind" : "key");
        else if (connectStep === "key") updateConnectStep("kind");
        else {
          closeConnect();
          discardDraft();
        }
      } else if (pageDepth === 2) closeModelPage();
      else {
        closeServicePage();
      }
    });
  }, [onSubPageChange, pageDepth, connectStep, connect?.kind, discardDraft, stack, updateConnectStep, closeConnect, closeModelPage, closeServicePage]);
  useEffect(() => () => {
    if (!stack || stack.isActive) onSubPageChange?.(null);
  }, [onSubPageChange, stack]);

  const markHealthStale = useCallback((ids: string[]) => {
    setStaleHealthIds((current) => {
      const next = new Set(current);
      for (const id of ids) next.add(id);
      return next;
    });
    setTestResults((current) => {
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    });
  }, []);

  const updateProfile = useCallback((id: string, patch: Partial<AiProfile>) => {
    replaceProfiles(updateOne(profilesRef.current, id, patch));
    if (["provider", "auth_mode", "base_url", "api_mode", "model", "temperature", "reasoning_effort", "keep_alive"].some((key) => key in patch)) {
      markHealthStale([id]);
    }
    setError(null);
  }, [markHealthStale, replaceProfiles]);

  const persistProfile = useCallback(async (profile: AiProfile): Promise<AiProfile> => {
    const saved = await invoke<AiProfile>("ai_update_profile", {
      id: profile.id,
      label: profile.label,
      provider: profile.provider,
      authMode: profile.auth_mode,
      baseUrl: profile.base_url?.trim() || null,
      apiMode: profile.api_mode,
      model: profile.model,
      temperature: profile.temperature,
      reasoningEffort: profile.reasoning_effort?.trim() || null,
      reasoningEffortAllFeatures: profile.reasoning_effort_all_features,
      keepAlive: profile.keep_alive?.trim() || null,
    });
    announceAiConfigChange();
    const nextSavedProfiles = updateOne(savedProfilesRef.current, saved.id, saved);
    savedProfilesRef.current = nextSavedProfiles;
    // A debounced save may resolve after the user has resumed typing. Only
    // replace the draft when it is still the exact revision we persisted.
    if (mountedRef.current) {
      const nextProfiles = profilesRef.current.map((item) => (
        item.id === saved.id && sameProfileConfig(item, profile) ? saved : item
      ));
      replaceProfiles(nextProfiles);
      replaceSavedProfiles(nextSavedProfiles);
    }
    return saved;
  }, [replaceProfiles, replaceSavedProfiles]);

  const saveProfiles = useCallback((notify = true): Promise<void> => {
    saveRequestedRef.current = true;
    saveNotificationRequestedRef.current ||= notify;
    if (saveInFlightRef.current) return saveInFlightRef.current;

    const worker = (async () => {
      let savedAny = false;
      if (mountedRef.current) {
        setSaving(true);
        setError(null);
      }
      try {
        while (saveRequestedRef.current) {
          saveRequestedRef.current = false;
          const savedById = new Map(savedProfilesRef.current.map((profile) => [profile.id, profile]));
          const pending = profilesRef.current.filter((profile) => (
            !sameProfileConfig(profile, savedById.get(profile.id)) && isProfileConfigComplete(profile)
          ));
          for (const profile of pending) {
            await persistProfile(profile);
            savedAny = true;
          }
        }
        if (savedAny && saveNotificationRequestedRef.current && mountedRef.current) {
          showSavedToast(t("settings.ai.savedToast"));
        }
        // The last list read answers for the model just saved: a cache read.
        if (savedAny) void refreshModelChecks();
      } catch (nextError) {
        saveRequestedRef.current = false;
        if (mountedRef.current) setError(errorText(nextError));
      } finally {
        saveNotificationRequestedRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    })();

    saveInFlightRef.current = worker;
    void worker.finally(() => {
      saveInFlightRef.current = null;
    });
    return worker;
  }, [persistProfile, refreshModelChecks, showSavedToast, t]);

  useEffect(() => {
    flushOnUnmountRef.current = () => {
      void saveProfiles(false);
      discardDraft();
    };
  }, [discardDraft, saveProfiles]);

  const requestSave = useCallback(() => {
    void saveProfiles(true);
  }, [saveProfiles]);

  useEffect(() => {
    onSaveRef?.(requestSave);
    return () => onSaveRef?.(null);
  }, [onSaveRef, requestSave]);

  useEffect(() => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    if (loading || saving || validDirtyIds.size === 0) return;
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      void saveProfiles(false);
    }, 600);
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [loading, saveProfiles, saving, validDirtyIds]);

  // The draft row of an open 添加模型 is not a model yet; it never shows.
  const shownProfiles = useMemo(
    () => profiles.filter((profile) => profile.id !== draftId),
    [profiles, draftId],
  );
  const services = useMemo(
    () => groupServices(shownProfiles, (id) => credentials[id] ?? []),
    [shownProfiles, credentials],
  );
  const serviceOfProfile = useMemo(
    () => new Map(services.flatMap((service) => service.profiles.map((profile) => [profile.id, service] as const))),
    [services],
  );
  const computeUsable = useCallback(
    (list: readonly AiProfile[], creds: Record<string, AiCredential[]>) => list.filter((profile) => isUsableHere(
      profile,
      isProfileConfigComplete(profile),
      (creds[profile.id] ?? []).filter((credential) => credential.enabled).length,
      isLocalModelServerProvider(profile.provider),
    )),
    [],
  );
  const autoAssignRoles = useCallback(
    async (nextProfiles: readonly AiProfile[], nextCredentials: Record<string, AiCredential[]>) => {
      const nextUsable = computeUsable(nextProfiles, nextCredentials);
      // Read here, not from `settingsRef`: an unread or failed read looks like
      // "no role chosen" and would overwrite the stored choices.
      const stored = await getAllSettings().catch(() => null);
      if (!stored) return;
      const updates = autoAssignRoleUpdates({
        profiles: nextProfiles,
        usable: nextUsable,
        settings: stored,
      });
      if (Object.keys(updates).length > 0) {
        await saveSettings(updates);
      }
    },
    [computeUsable, saveSettings],
  );
  const usable = useMemo(
    () => computeUsable(shownProfiles, credentials),
    [computeUsable, credentials, shownProfiles],
  );
  const route = useMemo(() => roleRoute({ profiles: shownProfiles, usable, settings }), [settings, shownProfiles, usable]);
  const rolesOf = useCallback((profileId: string): AiRole[] => (
    AI_ROLES.filter((role) => route[role].first?.id === profileId)
  ), [route]);

  /*
   * ── A configuration that arrived without its credential (D-018) ──
   *
   * Mobile only. On a desktop the reader who configured the model is sitting
   * at the machine that has the key. One notice per service: its models share
   * the one key that did not come.
   */
  const missingKeyServices = useMemo(() => (
    platform.isMobile
      ? services.filter((service) => (
          service.profiles[0] != null && wantsMissingKeyNotice(service.profiles[0], service.credentials)
        ))
      : []
  ), [services]);
  // Service keys hold `|`; a line break never appears in one.
  const missingKeyIds = missingKeyServices.map((service) => service.key).join("\n");

  useEffect(() => {
    const ids = missingKeyIds ? missingKeyIds.split("\n") : [];
    setFirstSeenMissing((current) => {
      const next: Record<string, number> = {};
      let changed = Object.keys(current).length !== ids.length;
      for (const id of ids) {
        next[id] = current[id] ?? Date.now();
        if (current[id] == null) changed = true;
      }
      return changed ? next : current;
    });
  }, [missingKeyIds]);

  useEffect(() => {
    if (!missingKeyIds) return;
    let active = true;
    invoke<SyncStatusPeers>("sync_status")
      .then((status) => {
        if (active) setPeers(status.peers ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [missingKeyIds]);

  useEffect(() => {
    if (!missingKeyIds) return;
    const timer = window.setInterval(() => setGraceNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [missingKeyIds]);

  const recheckService = useCallback(async (service: AiService) => {
    setRecheckingId(service.key);
    try {
      await Promise.all(service.profiles.map((profile) => refreshCredentials(profile.id)));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setRecheckingId(null);
    }
  }, [refreshCredentials]);

  /* ── 添加模型 ── */

  const openAdd = useCallback((start: AddModelStart) => {
    discardDraft();
    setAddStart(start);
    setAddNonce((value) => value + 1);
  }, [discardDraft]);

  const closeAdd = useCallback(() => {
    setAddStart(null);
    discardDraft();
  }, [discardDraft]);

  const startConnect = useCallback((kind?: NewServiceKind, query?: string) => {
    discardDraft();
    setAddStart(null);
    const step: ConnectStep = !kind ? "kind" : kind === "ollama" || kind === "lmstudio" ? "models" : "key";
    const activeStack = stackRef.current;
    if (activeStack) {
      activeStack.navigateSubPage({ kind: "aiConnect", serviceKind: kind, query, nonce: Date.now(), step });
      return;
    }
    setLocalConnect({ kind, query, nonce: Date.now() });
    setLocalConnectStep(step);
  }, [discardDraft]);

  // Settings opened to connect a service already picked elsewhere (引导第三步).
  useEffect(() => {
    if (stackRef.current && !stackRef.current.isActive) return;
    const kind = takeConnectRequest();
    if (kind) startConnect(kind);
  }, [startConnect]);

  const addModels = useCallback(async (target: AddModelTarget, models: string[]) => {
    if (models.length === 0) return;
    setError(null);
    try {
      const added = await addServiceModels(target, models);
      setAddStart(null);
      if (stackRef.current?.subPageRoute?.kind === "aiConnect") {
        stackRef.current.navigateSubPage(null);
      } else {
        setLocalConnect(null);
      }
      const loaded = await load();
      if (loaded) await autoAssignRoles(loaded.profiles, loaded.credentials);
      showSavedToast(t("settings.models.added", { count: models.length }));
      // Each new model is checked once, one after another, and says how it
      // went on its own row: nobody has to go and find 测试连接.
      setToCheck(added);
    } catch (nextError) {
      setError(errorText(nextError));
      throw nextError;
    }
  }, [addServiceModels, autoAssignRoles, load, showSavedToast, t]);

  /* ── A service ── */

  const renameService = useCallback(async (service: AiService, label: string) => {
    const ids = service.profiles.map((profile) => profile.id);
    setBusyId(service.key);
    setError(null);
    try {
      await invoke("ai_rename_service", { profileIds: ids, label });
      const relabel = (items: AiProfile[]) => items.map((item) => (ids.includes(item.id) ? { ...item, label } : item));
      replaceProfiles(relabel(profilesRef.current));
      replaceSavedProfiles(relabel(savedProfilesRef.current));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  const setServiceKey = useCallback(async (service: AiService, value: string) => {
    const ids = service.profiles.map((profile) => profile.id);
    setError(null);
    try {
      await invoke("ai_set_service_key", { profileIds: ids, value });
      announceAiConfigChange();
      const refreshed = await Promise.all(ids.map((id) => refreshCredentials(id)));
      const [first] = refreshed;
      const nextCredentials = { ...credentialsRef.current };
      ids.forEach((id, index) => {
        nextCredentials[id] = refreshed[index] ?? [];
      });
      await autoAssignRoles(profilesRef.current, nextCredentials);
      // Services are told apart by their key too: an open one stays open
      // under its new one rather than folding shut on the paste.
      const reopened = serviceKeyOf(service.profiles[0], first ?? []);
      const activeStack = stackRef.current;
      if (activeStack) {
        const route = activeStack.subPageRoute;
        if (route?.kind === "aiService" && route.serviceKey === service.key) {
          activeStack.replaceSubPage({ ...route, serviceKey: reopened });
        }
      } else {
        setLocalExpandedServiceKey((current) => (current === service.key ? reopened : current));
      }
      markHealthStale(ids);
      showSavedToast(t("settings.ai.keyReplaced"));
    } catch (nextError) {
      setError(errorText(nextError));
      throw nextError;
    }
  }, [autoAssignRoles, markHealthStale, refreshCredentials, showSavedToast, t]);

  const changeService = useCallback((service: AiService, patch: Partial<AiProfile>) => {
    for (const profile of service.profiles) updateProfile(profile.id, patch);
  }, [updateProfile]);

  const forgetProfiles = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    replaceProfiles(profilesRef.current.filter((profile) => !gone.has(profile.id)));
    replaceSavedProfiles(savedProfilesRef.current.filter((profile) => !gone.has(profile.id)));
    setCredentials((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id))));
    setTestResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id))));
    const activeStack = stackRef.current;
    if (activeStack) {
      const route = activeStack.subPageRoute;
      if (route?.kind === "aiModel" && gone.has(route.profileId)) {
        activeStack.navigateSubPage({
          kind: "aiService",
          serviceKey: route.serviceKey,
          title: route.serviceTitle,
        });
      }
    } else {
      setLocalExpandedId((current) => (current && gone.has(current) ? null : current));
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  const deleteService = useCallback(async (service: AiService) => {
    const ids = service.profiles.map((profile) => profile.id);
    setBusyId(service.key);
    setError(null);
    try {
      // Also clears every job that was pointed at one of its models.
      await invoke("ai_delete_service", { profileIds: ids });
      announceAiConfigChange();
      forgetProfiles(ids);
      closeServicePage();
      await refreshSettings();
      showSavedToast(t("settings.models.serviceDeleted"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [closeServicePage, forgetProfiles, refreshSettings, showSavedToast, t]);

  /* ── A model ── */

  const deleteProfile = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await invoke("ai_delete_profile", { id });
      announceAiConfigChange();
      forgetProfiles([id]);
      // A choice left pointing at a deleted model goes back to its default.
      for (const key of PROFILE_CHOICE_KEYS) {
        if (settingsRef.current[key] === id) void saveSetting(key, "");
      }
      showSavedToast(t("settings.ai.serviceDeleted"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * The switch a model's notice offers (`ModelCheckNotice`). Where its service
   * already serves the replacement as a model of its own — 添加模型 never adds
   * a model twice — the jobs chosen for this one move to that one and this one
   * goes; otherwise this one takes the new name.
   */
  const switchModel = async (profile: AiProfile, model: string) => {
    const wanted = model.trim().toLowerCase();
    const twin = serviceOfProfile.get(profile.id)?.profiles.find((other) => (
      other.id !== profile.id && other.model.trim().toLowerCase() === wanted
    ));
    if (!twin) {
      updateProfile(profile.id, { model });
      showSavedToast(t("settings.ai.modelCheck.switched", { model }));
      return;
    }
    setBusyId(profile.id);
    setError(null);
    try {
      const moved = Object.fromEntries(
        PROFILE_CHOICE_KEYS.filter((key) => settingsRef.current[key] === profile.id).map((key) => [key, twin.id]),
      );
      if (Object.keys(moved).length > 0) await saveSettings(moved);
      await invoke("ai_delete_profile", { id: profile.id });
      announceAiConfigChange();
      forgetProfiles([profile.id]);
      showSavedToast(t("settings.ai.modelCheck.switched", { model: twin.model }));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  const toggleProfile = async (id: string, enabled: boolean) => {
    const previous = profilesRef.current.find((profile) => profile.id === id)?.enabled ?? !enabled;
    setBusyId(id);
    replaceProfiles(updateOne(profilesRef.current, id, { enabled }));
    replaceSavedProfiles(updateOne(savedProfilesRef.current, id, { enabled }));
    setError(null);
    try {
      await enqueueByKey(`ai-profile:${id}`, () =>
        invoke("ai_set_profile_enabled", { id, enabled }),
      );
      announceAiConfigChange();
      if (enabled) await autoAssignRoles(profilesRef.current, credentialsRef.current);
    } catch (nextError) {
      replaceProfiles(updateOne(profilesRef.current, id, { enabled: previous }));
      replaceSavedProfiles(updateOne(savedProfilesRef.current, id, { enabled: previous }));
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  /** Write the order the grouped list now reads in, top to bottom. */
  const reorder = useCallback(async (next: AiService[]) => {
    const previousProfiles = profilesRef.current;
    const previousSaved = savedProfilesRef.current;
    const ids = flatOrder(next);
    const rank = new Map(ids.map((id, index) => [id, index]));
    const reprioritize = (items: AiProfile[]) => items.map((item) => ({ ...item, priority: rank.get(item.id) ?? item.priority }));
    replaceProfiles(reprioritize(previousProfiles));
    replaceSavedProfiles(reprioritize(previousSaved));
    setBusyId("order");
    setError(null);
    try {
      await enqueueByKey("ai-profiles:order", () =>
        invoke("ai_reorder_profiles", { ids }),
      );
    } catch (nextError) {
      replaceProfiles(previousProfiles);
      replaceSavedProfiles(previousSaved);
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  const dismissAutoIntro = useCallback(() => {
    introAnsweredRef.current = true;
    setIntroduceHere(false);
    void saveSetting(AUTO_ANALYSIS_INTRO_KEY, "true").catch(() => {});
  }, [saveSetting]);

  // Asks the store, not this pane's copy: a copy that failed to load, or is a
  // moment old, must not bring back a disclosure already answered.
  const introduceAutoAnalysis = useCallback(async () => {
    const stored = await getAllSettings().catch(() => null);
    if (!stored || introAnsweredRef.current || !shouldIntroduceAutoAnalysis(stored)) return;
    setIntroduceHere(true);
    if (isAutoAnalysisIntroPending(stored)) return;
    await saveSetting(AUTO_ANALYSIS_INTRO_KEY, AUTO_ANALYSIS_INTRO_PENDING).catch(() => {});
  }, [saveSetting]);

  const testProfile = async (profile: AiProfile) => {
    setTestingId(profile.id);
    setError(null);
    try {
      const latestProfile = profilesRef.current.find((item) => item.id === profile.id) ?? profile;
      const savedProfile = savedProfilesRef.current.find((item) => item.id === profile.id);
      if (!sameProfileConfig(latestProfile, savedProfile) && isProfileConfigComplete(latestProfile)) {
        await saveProfiles(false);
      }
      const tested = profilesRef.current.find((item) => item.id === profile.id) ?? latestProfile;
      const result = await invoke<AiConnectionTestResult>("ai_test_profile", {
        id: tested.id,
        provider: tested.provider,
        authMode: tested.auth_mode,
        baseUrl: tested.base_url?.trim() || null,
        apiMode: tested.api_mode,
        model: tested.model,
        temperature: tested.temperature,
        reasoningEffort: tested.reasoning_effort?.trim() || null,
        keepAlive: tested.keep_alive?.trim() || null,
      });
      setTestResults((current) => ({ ...current, [profile.id]: result }));
      setStaleHealthIds((current) => {
        const next = new Set(current);
        next.delete(profile.id);
        return next;
      });
      try {
        // Every model's health, not only the tested one's: an answer ends a
        // rest its whole service took, for the service's other models too
        // (`recover_service`, E2b).
        const service = serviceOfProfile.get(tested.id);
        const [nextProfiles] = await Promise.all([
          invoke<AiProfile[]>("ai_list_profiles"),
          ...(service?.profiles ?? [tested]).map((item) => refreshCredentials(item.id)),
        ]);
        const health = new Map(nextProfiles.map((item) => [item.id, {
          state: item.state,
          cooldown_until: item.cooldown_until,
          last_error_kind: item.last_error_kind,
          last_used_at: item.last_used_at,
          last_latency_ms: item.last_latency_ms,
        }]));
        const withHealth = (items: AiProfile[]) => items.map((item) => {
          const persisted = health.get(item.id);
          return persisted ? { ...item, ...persisted } : item;
        });
        replaceProfiles(withHealth(profilesRef.current));
        replaceSavedProfiles(withHealth(savedProfilesRef.current));
      } catch (refreshError) {
        setError(errorText(refreshError));
      }
      // The result is written on the model's row (`ConnectionResult`), not
      // in a toast that says 测试失败 beside a tick.
      // A working service can be asked for its model list, which is free; the
      // one read answers for every model the service serves.
      if (result.success) void recheckModel(tested.id);
      // A working service is the first moment there is anything to disclose.
      if (result.success) void introduceAutoAnalysis();
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setTestingId(null);
    }
  };

  // One check at a time, in the order they were added; each result lands on
  // its own row.
  useEffect(() => {
    if (toCheck.length === 0 || testingId != null) return;
    const [next, ...rest] = toCheck;
    setToCheck(rest);
    const profile = profilesRef.current.find((item) => item.id === next);
    if (profile) void testProfile(profile);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the queue or the running check changes
  }, [toCheck, testingId]);

  /** 「重新检测」: one of the service's models asks again; its answer speaks for the service. */
  const retestService = async (service: AiService) => {
    const model = modelToRecheck(service);
    if (!model) return;
    setRetestingKey(service.key);
    try {
      await testProfile(model);
    } finally {
      setRetestingKey(null);
    }
  };

  // Back from topping up a service a request found a problem with: check it
  // once, so its row clears and the background carries on without waiting
  // for the next request to find out (E2b).
  const toppedUpKeyRef = useRef<string | null>(null);
  const armTopUpReturn = useRetryOnReturn(() => {
    const key = toppedUpKeyRef.current;
    toppedUpKeyRef.current = null;
    const service = services.find((item) => item.key === key);
    if (service) void retestService(service);
  });
  const topUp = (service: AiService, url: string) => {
    if (serviceProblemFoundAt(service, serviceProblem(service)) != null) {
      toppedUpKeyRef.current = service.key;
      armTopUpReturn();
    }
    openUrl(url).catch(() => {});
  };
  /**
   * Where 「去充值」 goes: the page the reader chose for the service's address,
   * else the default. None for a ChatGPT sign-in: a plan is not topped up on
   * OpenAI's API billing page.
   */
  const topUpUrlOf = (service: AiService) => (
    service.authMode === "oauth"
      ? null
      : rechargeUrlFor({ provider: service.provider, site: serviceSite(service) }, settings)
  );
  const rechargePageOf = (service: AiService) => {
    const site = serviceSite(service);
    const fallback = site && service.authMode !== "oauth" ? rechargeUrlFor({ provider: service.provider, site }) : null;
    if (!site || !fallback) return null;
    return {
      value: settings[rechargePageKey(site)] ?? "",
      fallback,
      save: async (value: string) => {
        const page = rechargePageInput(value);
        if (page === null) return false;
        await saveSetting(rechargePageKey(site), page);
        return true;
      },
    };
  };

  const loginWithOpenAi = async () => {
    setOauthLoading(true);
    setError(null);
    try {
      const status = await invoke<OAuthStatus>("openai_oauth_login");
      announceAiConfigChange();
      setOauthStatus(status);
      markHealthStale(profilesRef.current.filter((profile) => profile.auth_mode === "oauth").map((profile) => profile.id));
      showSavedToast(t("settings.ai.oauthSuccess"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setOauthLoading(false);
    }
  };

  const logoutFromOpenAi = async () => {
    setOauthLoading(true);
    setError(null);
    try {
      await invoke("openai_oauth_logout");
      announceAiConfigChange();
      setOauthStatus({ connected: false, account_id: null });
      markHealthStale(profilesRef.current.filter((profile) => profile.auth_mode === "oauth").map((profile) => profile.id));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setOauthLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-body text-text-muted">
        <Spinner size="md" />
        {t("settings.ai.loadingServices")}
      </div>
    );
  }

  const busy = saving || busyId != null;
  const addLuna = () => {
    const custom = services.find((service) => service.provider === "custom");
    if (custom) openAdd({ serviceKey: custom.key, query: "luna" });
    else startConnect("custom", "luna");
  };

  // Pages (12-07, 2 号): the services, one service, one of its models. The
  // open service and model are the page; back goes up one.
  const openService = services.find((service) => service.key === expandedServiceKey) ?? null;
  const openModel = expandedId ? shownProfiles.find((profile) => profile.id === expandedId) ?? null : null;
  const openModelService = openModel ? serviceOfProfile.get(openModel.id) ?? null : null;

  const checkFact = (profile: AiProfile): string | null => {
    if (testingId === profile.id) return t("settings.models.check.checking");
    const result = staleHealthIds.has(profile.id) ? undefined : testResults[profile.id];
    if (!result?.success) return null;
    return t("settings.models.check.ok", { seconds: (result.total_ms / 1000).toFixed(1) });
  };
  const failedCheck = (profile: AiProfile) => {
    const result = staleHealthIds.has(profile.id) || testingId === profile.id ? undefined : testResults[profile.id];
    return result && !result.success && result.error_kind ? result : null;
  };
  const renderResult = (profile: AiProfile, service: AiService) => {
    const result = failedCheck(profile);
    if (!result?.error_kind) return null;
    const line = checkFailureLine(
      result.error_kind,
      result,
      { profileId: profile.id, label: profile.label, provider: profile.provider, model: profile.model, site: serviceSite(service) },
      serviceName(service, t),
      settings,
    );
    return (
      <ConnectionResult
        kind={result.error_kind}
        sentence={t(line.key, line.values)}
        report={result}
        action={line.action}
        onAction={(action) => {
          if (action.type === "recharge") topUp(service, action.url);
          else if (action.type === "settings") {
            // The key lives on the service's page.
            openServicePage(service.key, serviceName(service, t), true);
          } else if (action.type === "model") {
            openModelPage(
              service.key,
              profile.id,
              serviceName(service, t),
              profile.model ? modelDisplayName(profile.model) : t("settings.ai.modelNotSet"),
            );
          }
        }}
        onRetry={() => void testProfile(profile)}
        retrying={testingId != null}
      />
    );
  };
  const renderNotice = (profile: AiProfile) => {
    // A model with an edit not yet saved is about to change name.
    const notice = dirtyIds.has(profile.id) ? null : modelNoticeFor(profile, modelChecks[profile.id]);
    return notice ? (
      <ModelCheckNotice
        notice={notice}
        disabled={busy}
        onSwitch={(model) => void switchModel(profile, model)}
        className="!my-0"
      />
    ) : null;
  };
  const statusOf = (service: AiService): ServiceStatus => {
    const problem = serviceProblem(service);
    if (problem) {
      return {
        tone: problem === "noKey" || problem === "keyNotHere" ? "warn" : "danger",
        text: t(`settings.models.problem.${problem}`),
      };
    }
    const count = service.profiles.length;
    if (service.profiles.some((profile) => failedCheck(profile) != null)) {
      return { tone: "danger", text: t("settings.models.status.someFailed") };
    }
    const checked = service.profiles.some((profile) => (
      testResults[profile.id]?.success || profile.last_used_at != null || profile.last_latency_ms != null
    ));
    return checked
      ? { tone: "ok", text: t("settings.models.status.ok", { count }) }
      : { tone: "neutral", text: t("settings.models.status.unchecked", { count }) };
  };
  const checkAll = async (service: AiService) => {
    for (const profile of service.profiles.filter((each) => each.enabled && each.model.trim())) {
      await testProfile(profile);
    }
  };
  const addService = () => startConnect();

  const errorBanner = error ? (
    <div role="alert" className="mb-3 flex items-start gap-2 rounded-item bg-danger-bg px-3 py-2 text-caption leading-5 text-danger-text">
      <AlertCircle size={14} className="mt-0.5 shrink-0" />
      <span className="min-w-0 break-words">{error}</span>
    </div>
  ) : null;

  const addDialog = (
    <AddModelDialog
      key={addNonce}
      open={addStart != null}
      onClose={closeAdd}
      services={services}
      initial={addStart ?? undefined}
      listModels={listServiceModels}
      onAdd={addModels}
    />
  );

  if (connect) {
    return (
      <div data-ai-page="connect-wrap">
        {errorBanner}
        <ConnectServiceFlow
          key={connect.nonce}
          backLabel={t("settings.services.views.models")}
          initialKind={connect.kind}
          initialQuery={connect.query}
          step={connectStep}
          onStep={updateConnectStep}
          onCancel={() => {
            closeConnect();
            discardDraft();
          }}
          listModels={listServiceModels}
          onAdd={addModels}
        />
      </div>
    );
  }

  if (openModel && openModelService) {
    const service = openModelService;
    const profile = openModel;
    return (
      <div className="pb-6 pt-2" data-ai-page="model">
        <SettingsSubPageHeader
          backLabel={serviceName(service, t)}
          title={profile.model ? modelDisplayName(profile.model) : t("settings.ai.modelNotSet")}
          onBack={closeModelPage}
        />
        {errorBanner}
        <Shown render={() => renderNotice(profile)} />
        <Shown render={() => renderResult(profile, service)} resultOf={profile.id} />
        <div className="settings-block px-4 py-3">
          <AiModelDetail
            profile={profile}
            connected={
              isLocalModelServerProvider(profile.provider)
                || (profile.auth_mode === "oauth" ? oauthStatus.connected : service.credentials.length > 0)
            }
            learnedEfforts={effortHints[profile.id] ?? inferOfflineEffortHints(profile.provider, profile.base_url, profile.model)}
            roles={rolesOf(profile.id)}
            testResult={testResults[profile.id]}
            healthStale={staleHealthIds.has(profile.id)}
            hasFallback={usable.some((other) => other.id !== profile.id)}
            testing={testingId === profile.id}
            busy={busy}
            onChange={(patch) => updateProfile(profile.id, patch)}
            onToggleEnabled={(enabled) => void toggleProfile(profile.id, enabled)}
            onTest={() => void testProfile(profile)}
            onDelete={() => void deleteProfile(profile.id)}
          />
        </div>
        {addDialog}
      </div>
    );
  }

  if (openService) {
    const service = openService;
    const checkable = service.profiles.some((profile) => profile.enabled && profile.model.trim());
    return (
      <div className="pb-6 pt-2" data-ai-page="service">
        <SettingsSubPageHeader
          backLabel={t("settings.services.views.models")}
          title={serviceName(service, t)}
          onBack={closeServicePage}
        />
        {errorBanner}
        <div className="settings-block px-4 py-3">
          <AiServiceDetail
            key={service.key}
            service={service}
            name={serviceName(service, t)}
            defaultName={serviceDefaultName(service, t)}
            busy={busy}
            oauthStatus={oauthStatus}
            oauthLoading={oauthLoading}
            topUpUrl={topUpUrlOf(service)}
            rechargePage={rechargePageOf(service)}
            onRename={(label) => renameService(service, label)}
            onChange={(patch) => changeService(service, patch)}
            onSetKey={async (value) => {
              await setServiceKey(service, value);
              // Whether the key works is the next thing to know (E3): one
              // of its models answers for the service.
              const model = service.profiles.find((profile) => profile.enabled && profile.model.trim());
              if (model) void testProfile(model);
            }}
            onAddModel={() => openAdd({ serviceKey: service.key })}
            onDelete={async () => {
              await deleteService(service);
              closeServicePage();
            }}
            onOAuthLogin={() => void loginWithOpenAi()}
            onOAuthLogout={() => void logoutFromOpenAi()}
            onTopUp={(url) => topUp(service, url)}
            focusKey={focusKeyOf === service.key}
          />
        </div>
        <SettingsGroup
          label={t("settings.models.groupModels")}
          action={checkable ? (
            <Button variant="ghost" size="sm" onClick={() => void checkAll(service)} disabled={busy || testingId != null}>
              {testingId != null && <Spinner size="md" />}
              {t("settings.models.checkAll")}
            </Button>
          ) : undefined}
          footnote={service.profiles.length > 1 ? t("settings.models.modelsFootnote") : undefined}
        >
          <AiModelRows
            profiles={service.profiles}
            rolesOf={rolesOf}
            onOpen={(id) => {
              const target = service.profiles.find((each) => each.id === id);
              openModelPage(
                service.key,
                id,
                serviceName(service, t),
                target?.model ? modelDisplayName(target.model) : t("settings.ai.modelNotSet"),
              );
            }}
            checkFact={checkFact}
            renderResult={(profile) => renderResult(profile, service)}
            renderNotice={renderNotice}
            onReorder={(next) => void reorder(services.map((each) => (each.key === service.key ? { ...each, profiles: next } : each)))}
            dragDisabled={busy}
          />
        </SettingsGroup>
        {addDialog}
      </div>
    );
  }

  return (
    <div className="pb-6 pt-2" data-ai-page="services">
      {introduceAuto ? (
        <AutoAnalysisIntro onDone={dismissAutoIntro} />
      ) : null}
      <SettingsGroup
        label={t("settings.models.groupServices")}
        footnote={services.length > 1 ? t("settings.models.modelsFootnote") : undefined}
      >
        {errorBanner}
        {services.length === 0 ? (
          <div className="settings-block flex min-h-36 flex-col items-center justify-center gap-3 px-4 py-6 text-center">
            <div>
              <p className="text-body font-medium text-text-primary">{t("settings.ai.noServices")}</p>
              <p className="mt-1 text-caption text-text-muted">{t("settings.ai.noServicesHint")}</p>
            </div>
            <Button variant="primary" size="sm" onClick={addService} disabled={busy}>
              <Plus size={14} />
              {t("settings.models.addService")}
            </Button>
          </div>
        ) : (
          <AiServiceRows
            services={services}
            statusOf={statusOf}
            onOpen={(key) => {
              const target = services.find((each) => each.key === key);
              openServicePage(key, target ? serviceName(target, t) : undefined, false);
            }}
            onAdd={addService}
            topUpUrl={topUpUrlOf}
            onTopUp={topUp}
            onRecheck={(service) => void retestService(service)}
            recheckingKey={retestingKey}
            onReorder={(next) => void reorder(next)}
            dragDisabled={busy}
          />
        )}
      </SettingsGroup>

      {/* Why a key a service was set up with is not on this device; its page
          has the key field. */}
      {missingKeyServices.map((service) => (
        <MissingKeyNotice
          key={service.key}
          name={serviceName(service, t)}
          state={missingKeyState({
            missing: true,
            pairedSync: platform.syncMethod === "icloud",
            peers,
            observedSince: firstSeenMissing[service.key] ?? graceNow,
            now: graceNow,
          })}
          rechecking={recheckingId === service.key}
          onEnterKey={() => {
            openServicePage(service.key, serviceName(service, t), true);
          }}
          onRecheck={() => void recheckService(service)}
        />
      ))}

      {services.length > 0 && (
        <AiRoleRows
          services={services}
          profiles={shownProfiles}
          usable={usable}
          settings={settings}
          onChoose={(key, value) => {
            if ((Object.values(ROLE_SETTING_KEY) as string[]).includes(key)) {
              void saveSettings({ [key]: value, [AI_ROLES_MANUAL_KEY]: "true" });
            } else {
              void saveSetting(key, value);
            }
          }}
          onAddLuna={addLuna}
        />
      )}
      {services.length > 0 && <BackgroundStartCard />}

      {addDialog}
    </div>
  );
}
