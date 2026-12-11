// Explicit extension: the unit tests import this module through Node's ESM
// loader, which does not do extensionless relative resolution the way Vite does.
import { cjkFonts, fonts } from "./reader-settings.ts";

/**
 * 中文字体下拉的选项。
 *
 * 字体链本身由 `reader-settings.ts` 的 `cjkFonts` 定义（那里管的是 CSS
 * family 串和 `unicode-range` 隔离）；这里只管它在界面上叫什么。分开是因为
 * 字体链没有语言之分，标签有——`system` 在中文界面叫「系统宋体」，在英文
 * 界面叫 System Serif，而 family 串两边一模一样。
 *
 * 标签按 id 查 i18n key，查不到就退回 `cjkFonts` 自带的英文 label。这样
 * 以后往 `cjkFonts` 里加一款字体，界面立刻能选，只是暂时显示英文名，而不是
 * 崩掉或者显示一个空行。
 *
 * Imported fonts are appended after the built-in choices. They carry no
 * translation of their own — the family name read out of the file is the only
 * label there is — and `fonts` is the live array `setCustomReaderFonts`
 * splices, so a font imported while this panel is open shows up on the next
 * render without a reload.
 */
export function getReaderCjkFontOptions(
  t: (key: string, options?: Record<string, unknown>) => string,
): { value: string; label: string }[] {
  const builtin = cjkFonts.map((font) => {
    const key = `readerSettings.cjkFontNames.${font.id}`;
    const translated = t(key);
    return { value: font.id, label: translated === key ? font.label : translated };
  });
  const imported = fonts
    .filter((font) => font.group === "custom")
    .map((font) => ({ value: font.id, label: font.label }));
  return [...builtin, ...imported];
}
