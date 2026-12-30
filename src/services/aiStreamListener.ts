import type { UnlistenFn } from "@tauri-apps/api/event";

export async function attachListenerUnlessCancelled(
  pending: Promise<UnlistenFn>,
  isCancelled: () => boolean,
  attach: (unlisten: UnlistenFn) => void,
): Promise<boolean> {
  const unlisten = await pending;
  if (isCancelled()) {
    unlisten();
    return false;
  }
  attach(unlisten);
  return true;
}
