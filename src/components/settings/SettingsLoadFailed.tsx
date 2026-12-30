import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import { SettingsNotice } from "./SettingsRow";

/** In place of rows that have no read value to show: says so and offers to read again. */
export default function SettingsLoadFailed({ busy, onRetry }: { busy: boolean; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsNotice
      tone="danger"
      action={(
        <Button variant="secondary" size="sm" disabled={busy} onClick={onRetry}>
          {t("common.retry")}
        </Button>
      )}
    >
      {t("settings.loadFailed")}
    </SettingsNotice>
  );
}
