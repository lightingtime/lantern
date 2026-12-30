import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Input from "../ui/Input";
import SettingsRow, { SettingsGroup, SettingsNotice } from "./SettingsRow";
import { useUnsavedForm } from "./unsaved-forms";
import { ROW_CONTROL_WIDTH } from "./types";
import { cleanText } from "../../utils/cleanInput";
import { isPlainHttp } from "../library-drive";
import { libraryDrive, useLibraryDrive } from "../library-drive-store";

/**
 * 网盘书库: the WebDAV address books are added from. Apart from 网盘同步 in
 * everything: its own account, and Lantern only reads there. Once connected,
 * 添一本书 also offers the drive.
 */
export default function LibraryDriveSettings() {
  const { t } = useTranslation();
  const { account, connecting, errorKey } = useLibraryDrive();
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [serverUrl, setServerUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    void libraryDrive.refresh();
    return libraryDrive.forgetError;
  }, []);

  const address = cleanText(serverUrl);
  const plainHttp = isPlainHttp(address);

  const clearForm = () => {
    setServerUrl("");
    setUsername("");
    setPassword("");
  };

  const connect = async () => {
    const connected = await libraryDrive.connect({
      serverUrl: address,
      username: cleanText(username),
      // As typed: a space can be part of a password.
      password,
      // The warning is on screen, above the button, whenever this is true.
      plainHttpAccepted: plainHttp,
    });
    if (connected) clearForm();
    return connected;
  };

  const disconnect = () => {
    setConfirmDisconnect(false);
    void libraryDrive.disconnect();
  };

  const canConnect = !connecting && address !== "";
  // Address, account and password only count together, like the sync sign-in.
  useUnsavedForm(account === null && (address || cleanText(username) || password) ? {
    name: t("libraryDrive.title"),
    // The question covers the warning about http://, so it cannot stand for it.
    canSave: canConnect && !plainHttp,
    saveLabel: t("libraryDrive.connect"),
    save: connect,
    discard: () => {
      // Asked now, not when the question opened: it can start an attempt itself.
      if (libraryDrive.get().connecting) disconnect();
      clearForm();
    },
  } : null);

  // Not known yet: nothing to show, unless the account could not be read.
  if (account === undefined && !errorKey) return null;

  const field = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: { type?: string; autoComplete?: string; inputMode?: "url" } = {},
  ) => (
    <Input
      className={ROW_CONTROL_WIDTH}
      value={value}
      disabled={connecting}
      onChange={(event) => onChange(event.target.value)}
      aria-label={label}
      {...options}
    />
  );

  return (
    <>
      <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">{t("libraryDrive.title")}</h3>
      <SettingsGroup footnote={t("libraryDrive.footnote")}>
        {errorKey && (
          <SettingsNotice
            tone="danger"
            action={account === undefined && (
              <Button variant="secondary" size="sm" onClick={() => void libraryDrive.refresh()}>
                {t("libraryDrive.retry")}
              </Button>
            )}
          >
            <p className="text-body">{t(errorKey)}</p>
          </SettingsNotice>
        )}
        {account && (
          <SettingsRow
            title={t("libraryDrive.connected")}
            hint={[account.username, account.server_url].filter(Boolean).join(" · ")}
            control={
              confirmDisconnect ? (
                <div className="flex shrink-0 gap-2">
                  <Button variant="ghost" size="sm" onClick={() => setConfirmDisconnect(false)}>
                    {t("libraryDrive.cancel")}
                  </Button>
                  <Button variant="primary" size="sm" onClick={disconnect}>
                    {t("libraryDrive.disconnectConfirm")}
                  </Button>
                </div>
              ) : (
                <Button variant="secondary" size="sm" onClick={() => setConfirmDisconnect(true)}>
                  {t("libraryDrive.disconnect")}
                </Button>
              )
            }
          >
            {confirmDisconnect && <p className="settings-hint">{t("libraryDrive.disconnectHint")}</p>}
          </SettingsRow>
        )}
        {account === null && (
          <>
            <SettingsRow
              title={t("libraryDrive.address")}
              hint={t("libraryDrive.addressHint")}
              control={field(t("libraryDrive.address"), serverUrl, setServerUrl, { inputMode: "url" })}
            />
            <SettingsRow
              title={t("libraryDrive.username")}
              control={field(t("libraryDrive.username"), username, setUsername, { autoComplete: "username" })}
            />
            <SettingsRow
              title={t("libraryDrive.password")}
              control={field(t("libraryDrive.password"), password, setPassword, {
                type: "password",
                autoComplete: "current-password",
              })}
            />
            {plainHttp && (
              <SettingsNotice tone="warn">
                <p className="text-body">{t("libraryDrive.plainHttp")}</p>
              </SettingsNotice>
            )}
            <SettingsRow
              title={t("libraryDrive.connectTitle")}
              control={
                <div className="flex shrink-0 gap-2">
                  {connecting && (
                    <Button variant="ghost" size="sm" onClick={disconnect}>
                      {t("libraryDrive.cancel")}
                    </Button>
                  )}
                  <Button variant="primary" size="sm" disabled={!canConnect} onClick={() => void connect()}>
                    {t(connecting ? "libraryDrive.connecting" : "libraryDrive.connect")}
                  </Button>
                </div>
              }
            />
          </>
        )}
      </SettingsGroup>
    </>
  );
}
