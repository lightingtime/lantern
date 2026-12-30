import { useSyncExternalStore } from "react";
import { getSettingsPresence, subscribeSettingsPresence, type SettingsPresence } from "../components/settings-open";

/** Whether settings is up in this window, for cards that must not cover it or be covered by it. */
export function useSettingsPresence(): SettingsPresence {
  return useSyncExternalStore(subscribeSettingsPresence, getSettingsPresence);
}
