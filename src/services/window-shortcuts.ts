import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { platform } from "./platform.ts";

// A focused book has its own document. Its key events never bubble to the shell.
export function handleWindowShortcut(event: KeyboardEvent): boolean {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.defaultPrevented || event.isComposing) {
    return false;
  }
  if (platform.needsEditHistoryShortcuts && (event.code === "KeyZ" || event.code === "KeyY")) {
    // GTK 3 used to send Undo/Redo to the focused WebKit document. Keep the
    // native editing history and let the default binding run if there is none.
    const target = event.target as HTMLElement | null;
    if (!target || !(target.isContentEditable || target.matches?.("input, textarea"))) return false;
    if (!target.ownerDocument.execCommand(event.code === "KeyZ" ? "undo" : "redo")) return false;
  } else if (platform.handlesMinimizeShortcut && event.code === "KeyM") {
    if (!event.repeat) {
      void getCurrentWebviewWindow().minimize().catch((error) => console.warn("minimize failed", error));
    }
  } else {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  return true;
}
