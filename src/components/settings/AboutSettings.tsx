import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  Github,
  BookText,
  Scale,
  ExternalLink,
  Bug,
  Database,
} from "../icons.ts";
import LanternLogo from "../LanternLogo";
import { platform as platformCaps, platformLabel } from "../../services/platform";
import { useUpdater } from "../../hooks/useUpdater";
import Button from "../ui/Button";
import SettingsRow from "./SettingsRow";
import Spinner from "../ui/Spinner";
import ProgressBar from "../ui/ProgressBar";

const CURRENT_REPOSITORY_URL = "https://github.com/OA-Creation/lantern";
const CURRENT_RELEASES_URL = `${CURRENT_REPOSITORY_URL}/releases`;
const CURRENT_ISSUES_URL = `${CURRENT_REPOSITORY_URL}/issues`;
const CURRENT_DOCS_URL = `${CURRENT_REPOSITORY_URL}#readme`;
// The word-frequency table ships under CC BY 3.0, which requires naming the
// source. This row is that attribution, not a nicety.
const WORD_FREQUENCY_SOURCE_URL = "https://github.com/orgtre/google-books-ngram-frequency";

interface BuildInfo {
  version: string;
  /** Set in a test build only: its name, as the Dock and Finder show it. */
  test_build?: string | null;
  repository: string;
}

export default function AboutSettings() {
  const { t } = useTranslation();
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null);
  const platform = platformLabel();
  // Windows has no app menu, so this row is the only manual "check for
  // updates" entry point it gets — and it has to be able to finish the job,
  // not just report that there is one. It shares the whole lifecycle with the
  // toast rather than running a check of its own, so the two can never give
  // different answers, and a download started here keeps going if the reader
  // closes Settings.
  const { state: update, check, download, install } = useUpdater();

  useEffect(() => {
    invoke<BuildInfo>("app_build_info").then(setBuildInfo).catch(() => setBuildInfo(null));
  }, []);

  const open = (url: string) => {
    openUrl(url).catch(() => {});
  };

  // What the row says, and what its one button does about it. Derived rather
  // than stored: the row has no state of its own to fall out of step with.
  const updateAction =
    update.kind === "ready" ? "restart" : update.kind === "available" ? "update" : "check";
  const updateBusy =
    update.kind === "checking" || update.kind === "downloading" || update.kind === "installing";
  const updateHint = (() => {
    switch (update.kind) {
      case "checking":
        return t("update.toast.checking");
      case "upToDate":
        return t("update.toast.upToDate");
      case "available":
        return t("update.toast.available", { version: update.version });
      case "downloading":
        return update.progress === null
          ? t("update.toast.downloadingIndeterminate")
          : t("update.toast.downloading", { progress: update.progress });
      case "ready":
        return t("update.toast.ready", { version: update.version });
      case "installing":
        return t("update.toast.installing");
      case "error":
        return t("update.toast.error");
      default:
        return t("settings.about.checkForUpdatesHint");
    }
  })();

  return (
    // Normal block flow (not `flex-col`) so `.settings-row + .settings-row`'s
    // upward box-shadow paints in the background layer under the preceding row's
    // text instead of atomically painting on top of its bottom descenders.
    <div className="min-h-full pb-2">
      {/* Identity */}
      <div className="flex flex-col items-center gap-3 pt-4 pb-6">
        {/* design-exempt: the app's logo, not an icon */}
        <LanternLogo size={56} className="rounded-2xl" />
        <span className="text-headline font-semibold text-text-primary tracking-[0.5px]">
          Lantern{buildInfo?.test_build ? ` ${buildInfo.test_build}` : ""}
        </span>
        <div className="flex items-center gap-2">
          <span className="bg-bg-page dark:bg-bg-input text-text-secondary text-caption font-mono px-2 py-0.5 rounded-lg">
            v{buildInfo?.version ?? "..."}
          </span>
          {platform && (
            <span className="bg-bg-page dark:bg-bg-input text-text-secondary text-caption font-mono px-2 py-0.5 rounded-lg">
              {platform}
            </span>
          )}
        </div>
      </div>

      {/* Check for Updates — sits right under the version badge above, since
          that's the number it's answering. The Mac menu bar carries the same
          manual check (Lantern → Check for Updates…); this is that entry
          point for every platform, Windows included. Built with SettingsRow
          so the hint spans the row cleanly with descender-safe line-height. */}
      {platformCaps.hasUpdater && (
        <SettingsRow
          title={t("settings.about.checkForUpdates")}
          hint={updateHint}
          control={(
            <Button
              variant={updateAction === "check" ? "secondary" : "primary"}
              size="sm"
              className="shrink-0 justify-center gap-1.5"
              disabled={updateBusy}
              onClick={() => {
                if (updateAction === "restart") void install();
                else if (updateAction === "update") void download();
                else void check(true);
              }}
            >
              {updateBusy && <Spinner size="md" />}
              {updateAction === "restart"
                ? t("update.toast.restartNow")
                : updateAction === "update"
                  ? platformCaps.hasInAppInstall
                    ? t("update.toast.update")
                    : t("update.toast.downloadInstaller")
                  : t("settings.about.checkForUpdatesButton")}
            </Button>
          )}
        >
          {/* The bar is the only place this row can show progress; the
              button is busy saying what happens next. */}
          {update.kind === "downloading" && (
            <ProgressBar
              className="settings-row-extra mt-2 w-full max-w-[220px]"
              delay={0}
              value={update.progress === null ? null : update.progress / 100}
              label={t("update.toast.downloadingIndeterminate")}
            />
          )}
        </SettingsRow>
      )}

      <p className="text-caption font-semibold text-text-muted tracking-[0.6px] mt-4 mb-1">
        {t("settings.about.currentVersion").toUpperCase()}
      </p>
      <button
        type="button"
        onClick={() => open(buildInfo?.repository ?? CURRENT_REPOSITORY_URL)}
        className="settings-row group flex w-full items-center justify-between h-[57px] md:h-[54px] cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <Github size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.repository")}</span>
        </div>
        <ExternalLink size={14} className="text-text-muted" />
      </button>

      <button
        type="button"
        onClick={() => open(CURRENT_RELEASES_URL)}
        className="settings-row group flex w-full items-center justify-between h-[57px] md:h-[54px] cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <BookText size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.releases")}</span>
        </div>
        <ExternalLink size={14} className="text-text-muted" />
      </button>

      <button
        type="button"
        onClick={() => open(CURRENT_ISSUES_URL)}
        className="settings-row group flex w-full items-center justify-between h-[57px] md:h-[54px] cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <Bug size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.issues")}</span>
        </div>
        <ExternalLink size={14} className="text-text-muted" />
      </button>
      <button
        type="button"
        onClick={() => open(CURRENT_DOCS_URL)}
        className="settings-row group flex w-full items-center justify-between h-[57px] md:h-[54px] cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <BookText size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.documentation")}</span>
        </div>
        <ExternalLink size={14} className="text-text-muted" />
      </button>
      <div className="settings-row flex items-center justify-between h-[57px] md:h-[54px]">
        <div className="flex items-center gap-3">
          <Scale size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.license")}</span>
        </div>
        <span className="text-caption text-text-muted">MIT</span>
      </div>

      <p className="text-caption font-semibold text-text-muted tracking-[0.6px] mt-4 mb-1">
        {t("settings.about.dataSources").toUpperCase()}
      </p>
      <button
        type="button"
        onClick={() => open(WORD_FREQUENCY_SOURCE_URL)}
        className="settings-row group flex w-full items-center justify-between h-[57px] md:h-[54px] cursor-pointer"
      >
        <div className="flex items-center gap-3">
          <Database size={16} className="text-text-muted" />
          <span className="text-callout text-text-primary tracking-[-0.15px]">{t("settings.about.wordFrequency")}</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-caption text-text-muted">CC BY 3.0 · Google Books Ngram</span>
          <ExternalLink size={14} className="text-text-muted" />
        </div>
      </button>
    </div>
  );
}
