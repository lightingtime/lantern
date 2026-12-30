import { useTranslation } from "react-i18next";

import type { ChapterChooser } from "../hooks/usePrepareBook";
import { TypedRange } from "./PrepareBookSubmenu";
import BottomSheet from "./ui/BottomSheet";

/** 「选择章节…」 on a phone: the two numbers, above the keyboard. */
export default function PrepareRangeSheet({ chooser }: { chooser: ChapterChooser }) {
  const { t } = useTranslation();
  const { asked, open, close, start } = chooser;
  return (
    <BottomSheet
      open={open}
      onClose={close}
      title={t(asked?.choice.pages ? "bookMenu.choosePages" : "bookMenu.chooseChapters")}
    >
      {asked && <TypedRange choice={asked.choice} onPrepare={start} inSheet />}
    </BottomSheet>
  );
}
