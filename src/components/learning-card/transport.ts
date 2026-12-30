import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createUuid } from "../../utils/randomUuid";
import type { CardTransport } from "./requests";

/** The app's own bridge, for `askCard`. */
export const cardTransport: CardTransport = {
  invoke,
  listen: (event, onChunk) => listen(event, ({ payload }) => onChunk(payload as Parameters<typeof onChunk>[0])),
  createId: createUuid,
};
