import { useTranslation } from "react-i18next";
import BookSourcesSettings from "./BookSourcesSettings";
import LibrarySyncSettings from "./LibrarySyncSettings";
import CloudDriveSyncSettings from "./CloudDriveSyncSettings";
import LibraryBackupSection from "./LibraryBackupSection";
import LibraryDriveSettings from "./LibraryDriveSettings";
import AiConfigSyncSection from "./AiConfigSyncSection";
import { SyncStatusSettingsBlock } from "../SyncStatus";
import { libraryDriveOffered } from "../library-drive";
import { platform } from "../../services/platform";
import type { SettingsProps } from "./types";

/**
 * 书库与同步 — where books come from (websites, a WebDAV drive), then two blocks: 「同步」 keeps this
 * device the same as the others (iCloud, a cloud drive, the AI services with
 * them), 「备份」 keeps a copy or moves the library as a file. Each channel this
 * platform offers has its own switch (macOS and iOS: both; Windows: the drive).
 */
export default function LibrarySettings(props: SettingsProps) {
  const { t } = useTranslation();

  return (
    <div>
      <h3 className="mb-1 text-callout font-semibold text-text-primary">{t("settings.library.sourcesGroupHeader")}</h3>
      <BookSourcesSettings {...props} />
      {libraryDriveOffered() && <LibraryDriveSettings />}

      {/* One switch per channel this platform offers. On an Apple device
          both show, iCloud first; Windows has the cloud drive alone
          (docs/impls/sync-channel-switches.md). */}
      {platform.syncChannels.length > 0 && (
        <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">
          {t("settings.library.syncGroupHeader")}
        </h3>
      )}
      {platform.syncChannels.includes("icloud") && <LibrarySyncSettings {...props} />}
      {/* The AI services' switch is the drive switch's next sibling, so the two
          join into one block while the drive has nothing to show between them. */}
      <div className={platform.syncChannels.length > 1 ? "mt-6" : undefined}>
        {platform.syncChannels.includes("webdav") && (
          <CloudDriveSyncSettings switchRow={platform.syncChannels.length > 1} />
        )}
        <AiConfigSyncSection />
      </div>
      {/* One 立即同步 for every channel, and how the last sync went. */}
      <SyncStatusSettingsBlock />

      {/* A copy in a folder the user picks, and export / import as one file.
          Desktop only (Windows included): both need the native file dialogs. */}
      {platform.hasFileReveal && (
        <>
          <h3 className="mt-12 mb-1 text-callout font-semibold text-text-primary">{t("settings.library.backupGroupHeader")}</h3>
          <LibraryBackupSection />
        </>
      )}
    </div>
  );
}
