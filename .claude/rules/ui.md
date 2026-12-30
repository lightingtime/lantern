---
paths:
  - "src/**"
  - "scripts/check-type-scale.mjs"
  - "scripts/check-color-scheme.mjs"
  - "scripts/check-settings-selection.mjs"
---

# UI rules

- Font sizes come from the eight-step type scale only (`text-micro` 11, `text-caption` 12, `text-body` 13, `text-callout` 14, `text-subhead` 16, `text-title` 18, `text-headline` 22, `text-display` 26; defined in `src/index.css`). No `text-[Npx]` and no `text-xs`…`text-3xl`; a sentence is never smaller than `text-caption`. `scripts/check-type-scale.mjs` (in `npm run lint`) enforces it; a real exception carries a `type-scale-exempt: <why>` comment. See `docs/impls/type-scale.md`.
- Settings rows are `SettingsRow` (`settings/SettingsRow.tsx`: title, hint, control; renders `SETTINGS_ROW` from `settings/types.ts`). Two layers: title and one control, then the hint spanning the row — 44px with a title alone, about 62 with a hint, 73px on a phone. On desktop and phone alike consecutive rows group into one rounded block (`.settings-pane .settings-row` in `index.css`), on the settings scope's grounds (`.settings-scope`: light page, deeper blocks; see `docs/design/ui.md#grounds`); a custom row joins by carrying the `settings-row` class; don't hand-draw dividers. The rules, one line each (`docs/impls/settings-redesign.md`):
  - **S1 Selection is tone, never an outline.** Single choice of 2–5 short options: `Segmented`; more or longer: `Select`; multiple: `Chip`; tabs: `Segmented`. No `border-accent` / `ring-accent` for selection (`scripts/check-settings-selection.mjs`); a colour swatch is the one exception.
  - **S2 A hint is one line in every language** (desktop: ~36 Chinese / 75 Latin characters), under the title and control, no full stop. Skip it when the title says it; option meanings go in the `Select` options; principles go in `DetailedHint`. `npm run smoke:ci` fails a hint that overflows.
  - **S3 Three control widths, right-aligned:** switch, stepper, `ROW_CONTROL_WIDTH` (180) for selects and fields. Buttons take their text width. One control per row; one that does not fit stacks under the title (`SettingsRow stacked`).
  - **S4 Every row lives in a block:** `SettingsGroup` gives an optional small heading and a one-line footnote; ≤ 6 rows a block. Tinted strips (`SettingsNotice`) are for state and warnings only.
  - **S5 Over 12 rows, split the page into tabs.** No subtitle under a pane's title.
- Light and dark are scopes, not just the root's `.dark`: a subtree can wear `scheme-light` / `scheme-dark` (the reader's shell does, after its paper). Any variable that differs in the dark sheet goes in `.dark, .scheme-dark` and, at its light value, in `.scheme-light`; component CSS uses `@variant dark`, not `.dark …`; a portal out of a scope carries it with `schemeScopeOf()`. Text is WCAG AA in both sheets: text on an accent/danger fill is `text-on-accent` / `text-on-danger`, accent text is `text-accent-text`, content never takes `text-text-placeholder`. `scripts/check-color-scheme.mjs` (lint) and the `contrast` smoke check (whole app + reader) enforce it. See `docs/impls/color-scheme-scope.md`.
