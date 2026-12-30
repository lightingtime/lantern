import { useTranslation } from "react-i18next";
import { Presence } from "../../components/presence";
import Toast from "../../components/ui/Toast";
import Button from "../../components/ui/Button";
import { RefreshCw, X } from "../../components/icons.ts";
import type { PeerPosition } from "./usePeerProgress";

interface Props {
  peer: PeerPosition | null;
  onJump: () => void;
  onStay: () => void;
}

/**
 * "Another device read on to 42%" with a way there and a way to stay. The
 * same toast row as the update prompt (`UpdateToast`): the primary button for
 * the action, a quiet close for "stay here". It waits for an answer rather
 * than timing out, because the page here is not saved until it gets one.
 */
export default function PeerProgressNotice({ peer, onJump, onStay }: Props) {
  const { t } = useTranslation();
  return (
    <Presence>{peer && (
      <Toast icon={<RefreshCw size={14} className="shrink-0 text-accent-text" />}>
        <span className="flex items-center gap-3">
          <span className="flex-1 whitespace-nowrap">{t("reader.otherDeviceAhead.line", { progress: peer.progress })}</span>
          <Button type="button" size="toolbar" onClick={onJump}>
            {t("reader.otherDeviceAhead.jump")}
          </Button>
          <Button
            type="button"
            variant="icon"
            size="toolbar"
            onClick={onStay}
            aria-label={t("reader.otherDeviceAhead.stay")}
            title={t("reader.otherDeviceAhead.stay")}
          >
            <X size={14} />
          </Button>
        </span>
      </Toast>
    )}</Presence>
  );
}
