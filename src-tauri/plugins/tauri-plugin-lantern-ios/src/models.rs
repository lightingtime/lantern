use serde::{Deserialize, Serialize};

// ── N1 · Core lifecycle, theme, overlay suppression, pinch & inspection ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum ChromeMode {
    #[default]
    Home,
    Details,
    Flashcards,
    Settings,
    /// Reader route (`/reader/*`): hides all non-reader chrome layers and
    /// disables the 120 Hz shelf/drawer gesture channel; keeps zero glass while
    /// the reader menu is hidden and shows native reader Liquid Glass only when
    /// explicitly raised.
    Reader,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetChromeModePayload {
    pub mode: ChromeMode,
    #[serde(default)]
    pub animated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColorScheme {
    Light,
    Dark,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetThemePayload {
    pub scheme: ColorScheme,
    pub accent_hex: String,
    pub surface_hex: String,
    pub text_primary_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SetOverlaySuppressionPayload {
    #[serde(default)]
    pub suppressed_top: bool,
    #[serde(default)]
    pub suppressed_bottom: bool,
    #[serde(default)]
    pub suppressed_tabs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPinchEnabledPayload {
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub enum SizeClass {
    #[default]
    Compact,
    Regular,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeBarSnapshot {
    pub visible: bool,
    pub alpha: f64,
    pub height: f64,
    pub frame: ChromeRect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChromeMetrics {
    pub safe_top: f64,
    pub safe_right: f64,
    pub safe_bottom: f64,
    pub safe_left: f64,
    pub top_bar_clearance: f64,
    pub tab_bar_clearance: f64,
    pub toolbar_clearance: f64,
    pub ipad_top_bar_clearance: f64,
    pub settings_top_bar_clearance: f64,
    pub keyboard_height: f64,
    pub size_class: SizeClass,
    #[serde(default)]
    pub liquid_glass_active: bool,
    #[serde(default)]
    pub reduce_transparency: bool,
    #[serde(default)]
    pub glass_tier: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeChromeInspection {
    pub mode: ChromeMode,
    pub load_count: u32,
    pub liquid_glass_active: bool,
    pub reduce_transparency: bool,
    pub glass_tier: String,
    pub size_class: SizeClass,
    pub pinch_enabled: bool,
    pub overlay_suppressed_top: bool,
    pub overlay_suppressed_bottom: bool,
    pub overlay_suppressed_tabs: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay_reason: Option<String>,
    #[serde(default)]
    pub loaded_modules: Vec<String>,
    pub metrics: ChromeMetrics,
    pub tab_bar: ChromeBarSnapshot,
    pub nav_bar: ChromeBarSnapshot,
    pub toolbar: ChromeBarSnapshot,
    pub settings_nav_bar: ChromeBarSnapshot,
    pub ipad_accessory: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_chrome_visible: bool,
    #[serde(default)]
    pub reader_top_bar: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_bottom_bar: ChromeBarSnapshot,
    #[serde(default)]
    pub reader_sheet_visible: bool,
    pub reader_zero_glass_enforced: bool,
}

// ── N2 · Native TabBar + UISearchTab shell ───────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabBarItemPayload {
    pub id: String,
    pub title: String,
    pub sf_symbol: String,
    #[serde(default)]
    pub badge_dot: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub badge_count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTabBarPayload {
    pub visible: bool,
    pub active_id: String,
    pub items: Vec<TabBarItemPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_placeholder: Option<String>,
    #[serde(default)]
    pub minimize_on_scroll: bool,
}

// ── N3 · Native Context Menu (with cover preview) & System Alert ─────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuNodePayload {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub destructive: bool,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub inline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<MenuNodePayload>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentContextMenuPayload {
    pub request_id: String,
    pub anchor_rect: ChromeRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub nodes: Vec<MenuNodePayload>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AlertActionStyle {
    Default,
    Cancel,
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertActionPayload {
    pub id: String,
    pub title: String,
    pub style: AlertActionStyle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertTextFieldPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_action_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentAlertPayload {
    pub request_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub actions: Vec<AlertActionPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_field: Option<AlertTextFieldPayload>,
}

// ── N4 · Native Top Navigation Bar ───────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavItemPayload {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub badge_dot: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub prominent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<Vec<MenuNodePayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accessibility_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncNavBarPayload {
    pub visible: bool,
    pub collapsed: bool,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub leading: Option<Vec<NavItemPayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trailing: Option<Vec<NavItemPayload>>,
}

// ── N5 · Native Bottom Toolbar ───────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BottomToolbarKind {
    ProminentCta,
    ArrangeBar,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBottomToolbarPayload {
    pub visible: bool,
    pub kind: BottomToolbarKind,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sf_symbol: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

// ── N7 · Native UISearchTab Results ──────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRowPayload {
    pub id: String,
    pub group: String,
    pub sf_symbol: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_start: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_len: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub is_serif: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSectionPayload {
    pub id: String,
    pub title: String,
    pub rows: Vec<SearchRowPayload>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSearchResultsPayload {
    pub query: String,
    pub sections: Vec<SearchSectionPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub empty_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub footer_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActivateSearchTabPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_query: Option<String>,
}

// ── N8 · Native Settings Navigation Bar ──────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettingsNavBarPayload {
    pub visible: bool,
    pub current_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_title: Option<String>,
    pub show_back: bool,
    pub show_close_to_home: bool,
    #[serde(default)]
    pub previous_show_close_to_home: bool,
    #[serde(default)]
    pub is_from_drawer_first_level: bool,
}

// ── N9 · iPadOS 26 Top Floating Chrome ───────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IpadSyncState {
    Idle,
    Syncing,
    Ok,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncIpadChromePayload {
    pub visible: bool,
    pub sync_state: IpadSyncState,
    pub show_sync: bool,
    pub avatar_initials: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_view_menu: Option<Vec<MenuNodePayload>>,
    pub show_import: bool,
}

// ── Reader Native Chrome (Top Bar + Bottom Tray) ─────────────────────────

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderScrubberTickPayload {
    pub fraction: f64,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderChromeActionPayload {
    pub id: String,
    pub label: String,
    pub sf_symbol: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderPdfZoomPayload {
    pub label: String,
    #[serde(default)]
    pub is_fit: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReaderChromePayload {
    pub visible: bool,
    #[serde(default = "default_true")]
    pub animated: bool,
    #[serde(default)]
    pub book_title: String,
    #[serde(default)]
    pub location_label: String,
    #[serde(default)]
    pub back_label: String,
    #[serde(default)]
    pub ai_label: String,
    #[serde(default)]
    pub ai_active: bool,
    #[serde(default)]
    pub supports_scrubber: bool,
    #[serde(default)]
    pub progress: f64,
    #[serde(default)]
    pub readout_text: String,
    #[serde(default)]
    pub readout_interactive: bool,
    #[serde(default)]
    pub readout_accessibility_label: String,
    #[serde(default)]
    pub scrubber_ticks: Vec<ReaderScrubberTickPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pdf_zoom: Option<ReaderPdfZoomPayload>,
    #[serde(default)]
    pub actions: Vec<ReaderChromeActionPayload>,
}

// ── Reader Native Panels (TOC Sheet, Aa Typography Sheet, AI Header) ─────

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderTocItemPayload {
    pub title: String,
    pub page: i32,
    pub depth: i32,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub has_children: bool,
    #[serde(default)]
    pub expanded: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReaderTocSheetPayload {
    pub open: bool,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub count_label: String,
    #[serde(default)]
    pub book_title: String,
    #[serde(default)]
    pub chapter_title: String,
    #[serde(default)]
    pub progress_text: String,
    #[serde(default)]
    pub progress_fraction: f64,
    #[serde(default)]
    pub current_page: i32,
    #[serde(default)]
    pub items: Vec<ReaderTocItemPayload>,
    #[serde(default)]
    pub close_label: String,
    #[serde(default)]
    pub empty_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderSelectOptionPayload {
    pub value: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default)]
    pub disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderThemeOptionPayload {
    pub id: String,
    pub label: String,
    pub fill_hex: String,
    #[serde(default)]
    pub is_dark: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReaderTypographySheetPayload {
    pub open: bool,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub close_label: String,
    #[serde(default)]
    pub has_book_id: bool,
    #[serde(default)]
    pub only_this_book: bool,
    #[serde(default)]
    pub only_this_book_label: String,
    #[serde(default)]
    pub only_this_book_hint: String,
    #[serde(default)]
    pub supports_continuous_scroll: bool,
    #[serde(default)]
    pub supports_reflow_settings: bool,
    #[serde(default)]
    pub supports_word_markers: bool,
    #[serde(default)]
    pub reading_mode: String,
    #[serde(default)]
    pub reading_mode_label: String,
    #[serde(default)]
    pub page_turning_label: String,
    #[serde(default)]
    pub scrolling_label: String,
    #[serde(default)]
    pub show_page_columns: bool,
    #[serde(default)]
    pub page_columns: i32,
    #[serde(default)]
    pub page_layout_label: String,
    #[serde(default)]
    pub single_page_label: String,
    #[serde(default)]
    pub two_pages_label: String,
    #[serde(default)]
    pub single_page_hint: String,
    #[serde(default)]
    pub flow_menu_label: String,
    #[serde(default)]
    pub flow_menu_value: String,
    #[serde(default)]
    pub flow_menu_options: Vec<ReaderSelectOptionPayload>,
    #[serde(default)]
    pub font_size: i32,
    #[serde(default)]
    pub font_size_min: i32,
    #[serde(default)]
    pub font_size_max: i32,
    #[serde(default)]
    pub font_size_step: i32,
    #[serde(default)]
    pub theme: String,
    #[serde(default)]
    pub themes: Vec<ReaderThemeOptionPayload>,
    #[serde(default)]
    pub font_section_label: String,
    #[serde(default)]
    pub latin_font_label: String,
    #[serde(default)]
    pub latin_font: String,
    #[serde(default)]
    pub latin_font_options: Vec<ReaderSelectOptionPayload>,
    #[serde(default)]
    pub cjk_font_label: String,
    #[serde(default)]
    pub cjk_font: String,
    #[serde(default)]
    pub cjk_font_options: Vec<ReaderSelectOptionPayload>,
    #[serde(default)]
    pub layout_section_label: String,
    #[serde(default)]
    pub line_spacing_label: String,
    #[serde(default)]
    pub line_spacing_auto: bool,
    #[serde(default)]
    pub line_spacing_value: f64,
    #[serde(default)]
    pub line_spacing_auto_label: String,
    #[serde(default)]
    pub line_spacing_auto_hint: String,
    #[serde(default)]
    pub char_spacing_label: String,
    #[serde(default)]
    pub char_spacing: i32,
    #[serde(default)]
    pub word_spacing_label: String,
    #[serde(default)]
    pub word_spacing: i32,
    #[serde(default)]
    pub margins_label: String,
    #[serde(default)]
    pub margins: i32,
    #[serde(default)]
    pub paragraph_section_label: String,
    #[serde(default)]
    pub justify_label: String,
    #[serde(default)]
    pub justify_hint: String,
    #[serde(default)]
    pub text_justification: bool,
    #[serde(default)]
    pub paragraph_spacing_label: String,
    #[serde(default)]
    pub paragraph_spacing: String,
    #[serde(default)]
    pub paragraph_spacing_options: Vec<ReaderSelectOptionPayload>,
    #[serde(default)]
    pub first_line_indent_label: String,
    #[serde(default)]
    pub first_line_indent_hint: String,
    #[serde(default)]
    pub first_line_indent: bool,
    #[serde(default)]
    pub paragraph_exclusive_hint: String,
    #[serde(default)]
    pub word_markers_section_label: String,
    #[serde(default)]
    pub lookup_markers_label: String,
    #[serde(default)]
    pub show_lookup_markers: bool,
    #[serde(default)]
    pub new_vocab_markers_label: String,
    #[serde(default)]
    pub show_new_vocab_markers: bool,
    #[serde(default)]
    pub learning_markers_label: String,
    #[serde(default)]
    pub show_learning_markers: bool,
    #[serde(default)]
    pub learning_section_label: String,
    #[serde(default)]
    pub passive_vocab_label: String,
    #[serde(default)]
    pub passive_vocab_hint: String,
    #[serde(default)]
    pub passive_vocab_enabled: bool,
    #[serde(default)]
    pub passive_vocab_available: bool,
    #[serde(default)]
    pub passive_vocab_settings_label: String,
    #[serde(default)]
    pub chapter_end_hint_label: String,
    #[serde(default)]
    pub chapter_end_hint_desc: String,
    #[serde(default)]
    pub chapter_end_review_hint: bool,
    #[serde(default)]
    pub override_count: i32,
    #[serde(default)]
    pub override_section_label: String,
    #[serde(default)]
    pub override_manage_hint: String,
    #[serde(default)]
    pub promote_label: String,
    #[serde(default)]
    pub can_promote: bool,
    #[serde(default)]
    pub restore_all_label: String,
    #[serde(default)]
    pub can_restore: bool,
    #[serde(default)]
    pub scope_busy: bool,
    #[serde(default)]
    pub undo_label: String,
    #[serde(default)]
    pub undo_button_label: String,
    #[serde(default)]
    pub can_clear_lookup_marks: bool,
    #[serde(default)]
    pub clear_lookup_marks_label: String,
    #[serde(default)]
    pub clear_lookup_marks_confirm: String,
    #[serde(default)]
    pub clear_lookup_marks_action_label: String,
    #[serde(default)]
    pub cancel_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReaderAiChatItemPayload {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: String,
    #[serde(default)]
    pub active: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReaderAiHeaderPayload {
    pub open: bool,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub titling: bool,
    #[serde(default)]
    pub titling_label: String,
    #[serde(default)]
    pub new_chat_label: String,
    #[serde(default)]
    pub more_label: String,
    #[serde(default)]
    pub close_label: String,
    #[serde(default)]
    pub chats: Vec<ReaderAiChatItemPayload>,
    #[serde(default)]
    pub no_chats_label: String,
    #[serde(default)]
    pub delete_chat_label: String,
    #[serde(default)]
    pub can_rename: bool,
    #[serde(default)]
    pub rename_label: String,
    #[serde(default)]
    pub rename_confirm_label: String,
    #[serde(default)]
    pub cancel_label: String,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub scope_label: String,
    #[serde(default)]
    pub scope_options: Vec<ReaderSelectOptionPayload>,
    #[serde(default)]
    pub spoiler_guard_label: String,
    #[serde(default)]
    pub spoiler_guard_enabled: bool,
    #[serde(default)]
    pub can_prepare_overview: bool,
    #[serde(default)]
    pub prepare_overview_label: String,
    #[serde(default)]
    pub prepare_overview_disabled: bool,
    #[serde(default)]
    pub index_manager_label: String,
    #[serde(default)]
    pub can_open_index: bool,
    #[serde(default)]
    pub show_close_button: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ReaderSearchHitPayload {
    pub cfi: String,
    pub chapter: String,
    pub pre: String,
    pub match_text: String,
    pub post: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncReaderSearchSheetPayload {
    pub open: bool,
    pub focus_token: u32,
    pub title: String,
    pub placeholder: String,
    pub close_label: String,
    pub query: String,
    pub scope: String,
    pub scope_book_label: String,
    pub scope_highlights_label: String,
    pub scope_vocab_label: String,
    pub status_text: String,
    pub is_searching: bool,
    pub progress: f64,
    pub empty_text: String,
    pub no_results_text: String,
    pub active_cfi: String,
    pub hits: Vec<ReaderSearchHitPayload>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresentShareSheetPayload {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_rect: Option<ChromeRect>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn n1_core_payloads_round_trip_in_camel_case() {
        let mode: SetChromeModePayload =
            serde_json::from_str(r#"{"mode":"reader","animated":false}"#).unwrap();
        assert_eq!(mode.mode, ChromeMode::Reader);
        assert!(!mode.animated);

        let theme = SetThemePayload {
            scheme: ColorScheme::Dark,
            accent_hex: "#7c5cff".into(),
            surface_hex: "#1c1c1e".into(),
            text_primary_hex: "#f5f5f7".into(),
        };
        let encoded = serde_json::to_value(&theme).unwrap();
        assert_eq!(encoded["accentHex"], "#7c5cff");
        assert_eq!(encoded["surfaceHex"], "#1c1c1e");
        assert_eq!(encoded["textPrimaryHex"], "#f5f5f7");
        assert_eq!(
            serde_json::from_value::<SetThemePayload>(encoded).unwrap(),
            theme
        );

        let suppression: SetOverlaySuppressionPayload = serde_json::from_str(
            r#"{"suppressedTop":true,"suppressedBottom":true,"suppressedTabs":true,"reason":"bottom-sheet"}"#,
        )
        .unwrap();
        assert!(suppression.suppressed_top && suppression.suppressed_tabs);
        assert_eq!(suppression.reason.as_deref(), Some("bottom-sheet"));
    }

    #[test]
    fn n2_to_n9_frozen_wire_payloads_deserialize_cleanly() {
        let tab_bar: SyncTabBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "activeId": "all",
              "items": [{"id":"all","title":"书架","sfSymbol":"books.vertical","badgeDot":false}],
              "searchTitle": "搜索",
              "searchPlaceholder": "搜索书架、生词、笔记",
              "minimizeOnScroll": true
            }"#,
        )
        .unwrap();
        assert_eq!(tab_bar.items.len(), 1);
        assert!(tab_bar.minimize_on_scroll);

        let menu: PresentContextMenuPayload = serde_json::from_str(
            r#"{
              "requestId": "req-1",
              "anchorRect": {"x":16,"y":120,"width":110,"height":160},
              "coverPath": "/tmp/cover.jpg",
              "nodes": [
                {"id":"collections","title":"加入合集","children":[{"id":"col-1","title":"经典","checked":true}]},
                {"id":"delete","title":"删除","destructive":true}
              ]
            }"#,
        )
        .unwrap();
        assert_eq!(menu.nodes.len(), 2);
        assert!(menu.nodes[1].destructive);

        let alert: PresentAlertPayload = serde_json::from_str(
            r#"{
              "requestId": "req-2",
              "title": "新建合集",
              "actions": [
                {"id":"cancel","title":"取消","style":"cancel"},
                {"id":"create","title":"创建","style":"default"}
              ],
              "textField": {"placeholder":"合集名称","submitActionId":"create"}
            }"#,
        )
        .unwrap();
        assert_eq!(alert.actions.len(), 2);

        let nav: SyncNavBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "collapsed": false,
              "title": "书架",
              "trailing": [{"id":"more","sfSymbol":"ellipsis","menu":[{"id":"sort-recent","title":"最近阅读","checked":true}]}]
            }"#,
        )
        .unwrap();
        assert_eq!(nav.trailing.unwrap()[0].menu.as_ref().unwrap().len(), 1);

        let toolbar: SyncBottomToolbarPayload = serde_json::from_str(
            r#"{"visible":true,"kind":"prominentCta","label":"继续阅读","sfSymbol":"book.fill"}"#,
        )
        .unwrap();
        assert_eq!(toolbar.kind, BottomToolbarKind::ProminentCta);

        let search: SyncSearchResultsPayload = serde_json::from_str(
            r#"{
              "query": "pride",
              "sections": [{
                "id": "books",
                "title": "书籍",
                "rows": [{"id":"book:1","group":"book","sfSymbol":"book","title":"Pride and Prejudice","matchStart":0,"matchLen":5,"isSerif":true}]
              }]
            }"#,
        )
        .unwrap();
        assert_eq!(search.sections[0].rows[0].match_len, Some(5));

        let settings: SyncSettingsNavBarPayload = serde_json::from_str(
            r#"{
              "visible": true,
              "currentTitle": "阅读偏好",
              "previousTitle": "设置",
              "showBack": true,
              "showCloseToHome": true,
              "previousShowCloseToHome": false,
              "isFromDrawerFirstLevel": false
            }"#,
        )
        .unwrap();
        assert_eq!(settings.previous_title.as_deref(), Some("设置"));

        let ipad: SyncIpadChromePayload = serde_json::from_str(
            r#"{
              "visible": true,
              "syncState": "ok",
              "showSync": true,
              "avatarInitials": "M",
              "showImport": true
            }"#,
        )
        .unwrap();
        assert_eq!(ipad.sync_state, IpadSyncState::Ok);

        let reader: SyncReaderChromePayload = serde_json::from_str(
            r#"{
              "visible": true,
              "animated": true,
              "bookTitle": "Pride and Prejudice",
              "locationLabel": "Chapter 1",
              "backLabel": "返回书架",
              "aiLabel": "AI 助手",
              "aiActive": false,
              "supportsScrubber": true,
              "progress": 24.5,
              "readoutText": "本章剩余 3 页 · 24%",
              "readoutInteractive": true,
              "readoutAccessibilityLabel": "切换进度显示",
              "scrubberTicks": [{"fraction": 0.0, "label": "Chapter 1"}],
              "actions": [{"id": "contents", "label": "目录", "sfSymbol": "list.bullet", "active": false, "disabled": false}]
            }"#,
        )
        .unwrap();
        assert!(reader.visible);
        assert!(reader.supports_scrubber);
        assert_eq!(reader.actions.len(), 1);

        let toc: SyncReaderTocSheetPayload = serde_json::from_str(
            r#"{
              "open": true,
              "title": "目录",
              "countLabel": "61 章",
              "bookTitle": "Pride and Prejudice",
              "chapterTitle": "Chapter I",
              "progressText": "Book 6%",
              "progressFraction": 0.06,
              "currentPage": 1,
              "items": [{"title": "Chapter I", "page": 1, "depth": 0, "hasChildren": false, "expanded": false}]
            }"#,
        )
        .unwrap();
        assert!(toc.open);
        assert_eq!(toc.items.len(), 1);

        let typo: SyncReaderTypographySheetPayload = serde_json::from_str(
            r#"{
              "open": true,
              "title": "排版",
              "readingMode": "paginated",
              "fontSize": 18,
              "theme": "paper",
              "lineSpacingAuto": true,
              "lineSpacingValue": 1.7
            }"#,
        )
        .unwrap();
        assert!(typo.open);
        assert_eq!(typo.font_size, 18);

        let ai_header: SyncReaderAiHeaderPayload = serde_json::from_str(
            r#"{
              "open": true,
              "title": "New Chat",
              "scope": "auto",
              "chats": [{"id": "c1", "title": "Chapter I notes", "active": true}],
              "showCloseButton": true
            }"#,
        )
        .unwrap();
        assert!(ai_header.open);
        assert_eq!(ai_header.chats.len(), 1);
    }

    #[test]
    fn typography_preserves_imported_font_groups_and_ungrouped_options() {
        let sheet: SyncReaderTypographySheetPayload = serde_json::from_value(serde_json::json!({
            "open": true,
            "cjkFont": "custom-a",
            "cjkFontOptions": [
                {"value": "system", "label": "System Serif"},
                {"value": "custom-a", "label": "WenKai", "group": "Imported fonts"}
            ]
        }))
        .unwrap();
        let json = serde_json::to_value(sheet).unwrap();
        let options = &json["cjkFontOptions"];
        assert!(options[0].get("group").is_none());
        assert_eq!(options[1]["group"], "Imported fonts");
        assert_eq!(options[1]["value"], json["cjkFont"]);
    }

    #[test]
    fn reader_search_sheet_payload_round_trips_in_camel_case() {
        let search: SyncReaderSearchSheetPayload = serde_json::from_str(
            r#"{
              "open": true,
              "focusToken": 2,
              "title": "搜索",
              "placeholder": "在书中搜索…",
              "closeLabel": "关闭",
              "query": "Bennet",
              "scope": "highlights",
              "scopeBookLabel": "全书",
              "scopeHighlightsLabel": "我的划线",
              "scopeVocabLabel": "生词",
              "statusText": "1 个结果",
              "isSearching": false,
              "progress": 1.0,
              "emptyText": "输入内容以搜索本书。",
              "noResultsText": "未找到“Bennet”的结果。",
              "activeCfi": "epubcfi(/6/14!/4/2/3:10)",
              "hits": [{
                "cfi": "epubcfi(/6/14!/4/2/3:10)",
                "chapter": "Chapter I.",
                "pre": "Mr. ",
                "matchText": "Bennet",
                "post": " replied"
              }]
            }"#,
        )
        .unwrap();
        assert!(search.open);
        assert_eq!(search.focus_token, 2);
        assert_eq!(search.scope, "highlights");
        assert_eq!(search.hits.len(), 1);
        assert_eq!(search.hits[0].match_text, "Bennet");
        let encoded = serde_json::to_value(&search).unwrap();
        assert_eq!(encoded["hits"][0]["matchText"], "Bennet");
        assert_eq!(encoded["scopeHighlightsLabel"], "我的划线");
    }

    #[test]
    fn present_share_sheet_payload_round_trips_in_camel_case() {
        let payload: PresentShareSheetPayload = serde_json::from_str(
            r#"{
              "text": "During the whole of a dull, dark, and soundless day",
              "anchorRect": {"x": 40, "y": 320, "width": 260, "height": 44}
            }"#,
        )
        .unwrap();
        assert_eq!(
            payload.text,
            "During the whole of a dull, dark, and soundless day"
        );
        let rect = payload.anchor_rect.unwrap();
        assert_eq!(rect.x, 40.0);
        assert_eq!(rect.y, 320.0);
        let encoded = serde_json::to_value(&payload).unwrap();
        assert_eq!(encoded["anchorRect"]["width"], 260.0);

        let minimal: PresentShareSheetPayload =
            serde_json::from_str(r#"{"text":"Hello"}"#).unwrap();
        assert_eq!(minimal.text, "Hello");
        assert!(minimal.anchor_rect.is_none());
    }
}
