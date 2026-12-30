import { invoke } from "@tauri-apps/api/core";

const pending = new Map<string, Promise<unknown>>();

/**
 * `get_book_ai_state`, shared by callers that ask in the same turn (the AI
 * panel and its retrieval status line, as a book opens). A later call reads
 * again, so a refresh never joins an older answer.
 */
export function readBookAiState<T>(bookId: string): Promise<T> {
  let read = pending.get(bookId);
  if (!read) {
    read = invoke("get_book_ai_state", { bookId });
    pending.set(bookId, read);
    void Promise.resolve().then(() => pending.delete(bookId));
  }
  return read as Promise<T>;
}
