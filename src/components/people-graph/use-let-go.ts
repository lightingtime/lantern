import { createContext, useContext, type RefObject } from "react";
import { trapTabKey } from "../focus-trap";
import { useKeyLayer } from "../use-key-layer";

/** What Escape closes before it lets go of anybody: the sentence open under the graph. */
export const EscapeFirst = createContext<(() => void) | null>(null);

/** While somebody is selected, Escape lets go of them before it closes the panel around the graph. */
export function useLetGo(selected: boolean, stage: RefObject<HTMLElement | null>, letGo: () => void) {
  const first = useContext(EscapeFirst);
  useKeyLayer(selected, {
    onEscape: first ?? letGo,
    // On a phone the graph stands in a sheet, which keeps the keyboard inside.
    onTab: (event) => {
      const sheet = stage.current?.closest<HTMLElement>("[aria-modal='true']");
      if (sheet) trapTabKey(event, sheet);
    },
  });
}
