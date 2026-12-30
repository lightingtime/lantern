import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";
import { CJK_UNICODE_RANGE } from "./builtin-fonts.ts";
import { customCjkFontFamily, customFontFamily, setCustomReaderFonts } from "./reader-settings.ts";

export interface CustomFontRecord {
  id: string;
  family_name: string;
  format: string;
  file_size: number;
  file_path: string;
  created_at: number;
  /**
   * Whether the font file exists on this device yet. Fonts sync: the catalog
   * row travels through the event log and the file replicates separately, so a
   * font can be known-but-not-yet-downloaded. Older backends omit this field,
   * hence the `!== false` checks — absent means available.
   */
  file_available?: boolean;
}

let loadedCustomFonts: CustomFontRecord[] = [];
let latestLoad: Promise<CustomFontRecord[]> | null = null;

/**
 * Emit `@font-face` only for fonts whose bytes are actually here. A rule
 * pointing at a file that has not downloaded yet would fail to load and, worse,
 * make the family name look defined — the reader would render nothing rather
 * than falling back to a real face.
 *
 * The font stays *selected* either way. Availability gates rendering, not
 * selection: see the note on `installCustomFontFaces`.
 */
export function customFontFaceCss(records: CustomFontRecord[] = loadedCustomFonts) {
  return records.filter((font) => font.file_available !== false).map((font) => {
    const source = `src: url("${convertFileSrc(font.file_path)}"); font-display: swap;`;
    return `@font-face { font-family: ${customFontFamily(font.id)}; ${source} }\n`
      + `@font-face { font-family: ${customCjkFontFamily(font.id)}; ${source} unicode-range: ${CJK_UNICODE_RANGE}; }`;
  }).join("\n");
}

/** Install local font faces into a Foliate chapter document. */
export function installCustomFontFacesInDocument(doc: Document, records: CustomFontRecord[] = loadedCustomFonts) {
  const styleId = "lantern-custom-font-faces";
  let style = doc.getElementById(styleId) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement("style");
    style.id = styleId;
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  style.textContent = customFontFaceCss(records);
}

/**
 * The `custom-font-faces-loaded` detail carries the **whole catalog**, not just
 * the loadable subset. Listeners treat it as the set of fonts that still exist,
 * and one of them downgrades a selected `custom-` font to "system" when it is
 * missing from that set. Now that fonts sync, "the file has not arrived yet" is
 * a normal transient state rather than a deletion — filtering it out here would
 * silently reset the user's font choice while a download was in flight. Keep the
 * full list: availability is expressed by `file_available`, not by omission.
 */
export function installCustomFontFaces(records: CustomFontRecord[]) {
  // A pushed catalog supersedes every read already in flight.
  latestLoad = Promise.resolve(records);
  loadedCustomFonts = records;
  setCustomReaderFonts(records);
  const styleId = "lantern-custom-font-faces";
  let style = document.getElementById(styleId) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = styleId;
    document.head.appendChild(style);
  }
  style.textContent = customFontFaceCss(records);
  window.dispatchEvent(new CustomEvent("custom-font-faces-loaded", { detail: records }));
}

export async function loadCustomFonts() {
  const load = invoke<CustomFontRecord[]>("list_custom_fonts").then((records) => {
    // Opening the picker can start a second read before startup finishes.
    if (load !== latestLoad) return loadedCustomFonts;
    if (JSON.stringify(loadedCustomFonts) === JSON.stringify(records)) return loadedCustomFonts;
    installCustomFontFaces(records);
    return records;
  });
  latestLoad = load;
  load.catch(() => { if (latestLoad === load) latestLoad = null; });
  return load;
}

function subscribeToFonts(refresh: () => void) {
  window.addEventListener("custom-font-faces-loaded", refresh);
  return () => window.removeEventListener("custom-font-faces-loaded", refresh);
}

const getFontCatalog = () => loadedCustomFonts;

export function useCustomFonts(open: boolean) {
  // Replay signals changes to available files. A catalog row alone can arrive
  // without a signal, so check once when the picker opens as well.
  useEffect(() => {
    if (open) void loadCustomFonts().catch((error) => console.error("Failed to load custom fonts:", error));
  }, [open]);
  return useSyncExternalStore(subscribeToFonts, getFontCatalog, getFontCatalog);
}

/** Reuse the latest catalog or pending read instead of re-reading on every book open. */
export function customFontsLoaded(): Promise<CustomFontRecord[]> {
  return latestLoad ?? loadCustomFonts();
}
