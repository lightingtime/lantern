import { useEffect, useRef } from "react";
import { pushKeyLayer, type KeyLayer } from "./layer-stack";

/**
 * A key layer (`layer-stack.ts`) for as long as `open` stays true. The handlers
 * are read when a key arrives, so a parent that passes a new arrow on every
 * render does not lift this layer back over a menu opened on top of it.
 */
export function useKeyLayer(open: boolean, layer: KeyLayer): void {
  const layerRef = useRef(layer);
  useEffect(() => {
    layerRef.current = layer;
  });
  useEffect(() => {
    if (!open) return;
    return pushKeyLayer({
      onEscape: () => layerRef.current.onEscape(),
      onTab: (event) => layerRef.current.onTab?.(event),
    });
  }, [open]);
}
