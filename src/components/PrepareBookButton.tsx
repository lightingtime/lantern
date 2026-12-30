import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { ChevronDown } from "./icons";
import { pushKeyLayer } from "./layer-stack";
import { isNodeInside, useOutsideDismiss } from "./outside-dismiss";
import PrepareBookSubmenu, { PREPARE_SUBMENU_WIDTH } from "./PrepareBookSubmenu";
import { Presence, presencePortal } from "./presence";
import Button from "./ui/Button";
import { useAnchoredPlacement } from "./use-anchored-placement";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import type { ChapterChoice } from "../hooks/useShelfAutoStatus";
import type { PrepareMenu } from "../utils/prepareRows";

interface Props {
  bookId: string;
  menu: PrepareMenu;
  choice: ChapterChoice | null;
}

/** 「整理这本书」 in a toolbar: the button, and the menu every book has. */
export default function PrepareBookButton({ bookId, menu, choice }: Props) {
  const { t } = useTranslation();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    setAnchor(null);
    buttonRef.current?.focus();
  };
  return (
    <>
      <Button
        ref={buttonRef}
        variant="ghost"
        size="toolbar"
        className="text-text-secondary"
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        onClick={(event) => (anchor ? close() : setAnchor(event.currentTarget.getBoundingClientRect()))}
      >
        {t("bookMenu.prepareBook")}
        <ChevronDown size={12} aria-hidden="true" />
      </Button>
      <Presence>{anchor && (
        <PrepareMenuPanel
          bookId={bookId}
          choice={choice}
          anchor={anchor}
          button={buttonRef}
          onClose={close}
          menu={{
            ...menu,
            onPrepare: (chapters) => { close(); menu.onPrepare(chapters); },
            onChoose: (found) => { close(); menu.onChoose(found); },
          }}
        />
      )}</Presence>
    </>
  );
}

function PrepareMenuPanel({ bookId, menu, choice, anchor, button, onClose }: Props & {
  anchor: DOMRect;
  button: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const touch = useCoarsePointer();
  const ref = useRef<HTMLDivElement>(null);
  useAnchoredPlacement(ref, anchor, { gap: 6, growFromAnchor: true });
  useOutsideDismiss({
    open: true,
    contains: (target) => isNodeInside(ref.current, target) || isNodeInside(button.current, target),
    onDismiss: onClose,
  });
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });
  useEffect(() => {
    const leave = () => closeRef.current();
    const popLayer = pushKeyLayer({ onEscape: leave });
    // The button moves with the window's width.
    window.addEventListener("resize", leave);
    // So that Tab goes into the menu, which stands at the end of the page.
    ref.current?.focus();
    return () => {
      popLayer();
      window.removeEventListener("resize", leave);
    };
  }, []);

  return presencePortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={t("bookMenu.prepareBook")}
      tabIndex={-1}
      className="motion-pop surface-menu menu-dense fixed z-(--layer-popover) outline-none"
      style={{ width: PREPARE_SUBMENU_WIDTH }}
    >
      <PrepareBookSubmenu bookId={bookId} menu={menu} choice={choice} touch={touch} onClose={onClose} />
    </div>,
    document.body,
  );
}
