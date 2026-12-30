/**
 * Unified preset mapping and bilingual copy for Lantern's reading-aid settings
 * (`设置 › 阅读 › 阅读辅助`, `PassiveVocabSettings`, and `MarkerStyleSettings`).
 *
 * Keeps 100% backward compatibility with every existing persisted settings key:
 * no new schema keys are introduced, and every preset compiles down to the
 * canonical keys that the reader and auto-analysis engine already read.
 */
import {
  MARKER_VISIBILITY_SETTING_KEY,
  resolveMarkerVisibility,
  type MarkerVisibility,
} from "../mark-palette.ts";
import {
  PASSIVE_VOCAB_DEFAULT_LIMIT,
  parsePassiveVocabSettings,
  type PassiveVocabSettings,
} from "../passive-vocab.ts";
import { parsePreglossDensity, type PreglossDensity } from "../pregloss.ts";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY } from "../sentence-gloss.ts";
import {
  DEFAULT_WEAVE_MODE,
  WEAVE_DEFAULT_PERCENT,
  WEAVE_IMMERSIVE_PERCENT,
  parseWeaveMode,
  parseWeavePercent,
  parseWeaveStyle,
  type WeaveMode,
  type WeaveStyle,
} from "../weave.ts";

export type EnglishAidPreset = "light" | "balanced" | "thorough";
export type WeavePreset = "subtle" | "moderate" | "rich";

export const ENGLISH_AID_PRESETS = ["light", "balanced", "thorough"] as const satisfies readonly EnglishAidPreset[];
export const WEAVE_PRESETS = ["subtle", "moderate", "rich"] as const satisfies readonly WeavePreset[];

const PREGLOSS_ENABLED_KEY = "auto_analysis_enabled_pregloss";
const PREGLOSS_DENSITY_KEY = "pregloss_density";
const WEAVE_ENABLED_KEY = "auto_analysis_enabled_weave";
const WEAVE_MODE_KEY = "weave_mode";
const WEAVE_MAX_PERCENT_KEY = "weave_max_percent";
const WEAVE_SENTENCES_KEY = "weave_sentences";
const WEAVE_HINT_KEY = "weave_hint";

export const AUTO_HIGHLIGHT_LOOKUP_WORDS_KEY = "auto_highlight_lookup_words";
export const LOOKUP_MARKERS_NEVER_FADE_KEY = "lookup_markers_never_fade";

export interface EnglishAidState {
  passiveVocab: PassiveVocabSettings;
  preglossEnabled: boolean;
  preglossDensity: PreglossDensity;
  sentenceGlossEnabled: boolean;
  markerVisibility: MarkerVisibility;
  lookupNeverFade: boolean;
  autoHighlightLookupWords: boolean;
}

export interface EnglishAidMutation {
  /** Plain `settings` rows to persist via `saveBulk` + reading-assistance event. */
  settings: Record<string, string>;
  /** Auto-analysis job switches to update via `setAutoAnalysisJobEnabled`. */
  jobs: {
    pregloss?: boolean;
    sentence_gloss?: boolean;
  };
}

export interface WeaveAidState {
  enabled: boolean;
  mode: WeaveMode;
  percent: number;
  percentExplicit: boolean;
  style: WeaveStyle;
}

function aidEnabled(value: string | undefined): boolean {
  return value !== "false";
}

/** Parse all persisted keys that make up the English reading-aid mental model. */
export function parseEnglishAidState(settings: Record<string, string | undefined>): EnglishAidState {
  return {
    passiveVocab: parsePassiveVocabSettings(settings as Record<string, string>),
    preglossEnabled: aidEnabled(settings[PREGLOSS_ENABLED_KEY]),
    preglossDensity: parsePreglossDensity(settings[PREGLOSS_DENSITY_KEY]),
    sentenceGlossEnabled: aidEnabled(settings[SENTENCE_GLOSS_ENABLED_SETTING_KEY]),
    markerVisibility: resolveMarkerVisibility(settings),
    lookupNeverFade: settings[LOOKUP_MARKERS_NEVER_FADE_KEY] === "true",
    autoHighlightLookupWords: settings[AUTO_HIGHLIGHT_LOOKUP_WORDS_KEY] !== "false",
  };
}

/**
 * Whether Card 1's master switch reads as on. Without a connected AI service,
 * the AI-backed chapter jobs stay parked so only local saved-word glosses count.
 */
export function isEnglishAidMasterEnabled(
  state: EnglishAidState,
  aiConfigured: boolean | null,
): boolean {
  return state.passiveVocab.enabled
    || (aiConfigured !== false && (state.preglossEnabled || state.sentenceGlossEnabled));
}

/** Map the underlying persisted values to the closest 3-stop intensity preset. */
export function detectEnglishAidPreset(state: EnglishAidState): EnglishAidPreset {
  if (state.preglossDensity === "fewer" || (!state.sentenceGlossEnabled && state.passiveVocab.limit <= 2)) {
    return "light";
  }
  if (state.preglossDensity === "more" || (state.lookupNeverFade && state.passiveVocab.limit >= 5)) {
    return "thorough";
  }
  return "balanced";
}

/**
 * Compile a 3-stop English reading-aid preset into canonical persisted keys.
 * Never introduces new schema keys.
 */
export function buildEnglishAidPresetMutation(
  preset: EnglishAidPreset,
  options: { includeAiJobs?: boolean } = {},
): EnglishAidMutation {
  const includeAiJobs = options.includeAiJobs !== false;
  if (preset === "light") {
    return {
      settings: {
        passive_vocab_enabled: "true",
        passive_vocab_limit: "2",
        [PREGLOSS_DENSITY_KEY]: "fewer",
        [MARKER_VISIBILITY_SETTING_KEY.showLookupMarkers]: "true",
        [MARKER_VISIBILITY_SETTING_KEY.showNewVocabMarkers]: "true",
        [MARKER_VISIBILITY_SETTING_KEY.showLearningMarkers]: "false",
        [LOOKUP_MARKERS_NEVER_FADE_KEY]: "false",
      },
      jobs: includeAiJobs ? { pregloss: true, sentence_gloss: false } : {},
    };
  }
  if (preset === "thorough") {
    return {
      settings: {
        passive_vocab_enabled: "true",
        passive_vocab_limit: "5",
        [PREGLOSS_DENSITY_KEY]: "more",
        [MARKER_VISIBILITY_SETTING_KEY.showLookupMarkers]: "true",
        [MARKER_VISIBILITY_SETTING_KEY.showNewVocabMarkers]: "true",
        [MARKER_VISIBILITY_SETTING_KEY.showLearningMarkers]: "true",
        [LOOKUP_MARKERS_NEVER_FADE_KEY]: "true",
      },
      jobs: includeAiJobs ? { pregloss: true, sentence_gloss: true } : {},
    };
  }
  return {
    settings: {
      passive_vocab_enabled: "true",
      passive_vocab_limit: String(PASSIVE_VOCAB_DEFAULT_LIMIT),
      [PREGLOSS_DENSITY_KEY]: "standard",
      [MARKER_VISIBILITY_SETTING_KEY.showLookupMarkers]: "true",
      [MARKER_VISIBILITY_SETTING_KEY.showNewVocabMarkers]: "true",
      [MARKER_VISIBILITY_SETTING_KEY.showLearningMarkers]: "true",
      [LOOKUP_MARKERS_NEVER_FADE_KEY]: "false",
    },
    jobs: includeAiJobs ? { pregloss: true, sentence_gloss: true } : {},
  };
}

/**
 * Toggle the English reading-aid master switch without overwriting the reader's
 * fine-tuned density, style, or per-screen limit.
 */
export function buildEnglishAidMasterMutation(
  enabled: boolean,
  currentPreset: EnglishAidPreset,
  options: { includeAiJobs?: boolean } = {},
): EnglishAidMutation {
  const includeAiJobs = options.includeAiJobs !== false;
  if (!enabled) {
    return {
      settings: { passive_vocab_enabled: "false" },
      jobs: includeAiJobs ? { pregloss: false, sentence_gloss: false } : {},
    };
  }
  return {
    settings: { passive_vocab_enabled: "true" },
    jobs: includeAiJobs ? { pregloss: true, sentence_gloss: currentPreset !== "light" } : {},
  };
}

/** Parse all persisted keys that make up Chinese-book English weave. */
export function parseWeaveAidState(settings: Record<string, string | undefined>): WeaveAidState {
  return {
    enabled: aidEnabled(settings[WEAVE_ENABLED_KEY]),
    mode: parseWeaveMode(settings[WEAVE_MODE_KEY]),
    percent: parseWeavePercent(settings[WEAVE_MAX_PERCENT_KEY], settings[WEAVE_MODE_KEY]),
    percentExplicit: settings[WEAVE_MAX_PERCENT_KEY] !== undefined,
    style: parseWeaveStyle(settings[WEAVE_SENTENCES_KEY], settings[WEAVE_HINT_KEY]),
  };
}

/** Map the underlying weave settings to the closest 3-stop density preset. */
export function detectWeavePreset(state: Pick<WeaveAidState, "percent" | "style">): WeavePreset {
  if (state.percent <= 12 || (!state.style.sentences && state.percent <= 15)) {
    return "subtle";
  }
  if (state.percent >= WEAVE_IMMERSIVE_PERCENT) {
    return "rich";
  }
  return "moderate";
}

/**
 * Compile a 3-stop Chinese-book weave density preset into canonical settings
 * keys, leaving orthogonal hint-timing (`weave_hint`) untouched.
 */
export function buildWeavePresetSettings(preset: WeavePreset): Record<string, string> {
  if (preset === "subtle") {
    return {
      [WEAVE_MAX_PERCENT_KEY]: "10",
      [WEAVE_MODE_KEY]: "consolidate",
      [WEAVE_SENTENCES_KEY]: "false",
    };
  }
  return {
    [WEAVE_MAX_PERCENT_KEY]: preset === "rich" ? "35" : String(WEAVE_DEFAULT_PERCENT),
    [WEAVE_MODE_KEY]: DEFAULT_WEAVE_MODE,
    [WEAVE_SENTENCES_KEY]: "true",
  };
}

/** The highlighted density is approximate. Only describe the preset if it still matches. */
export function weaveDensityHint(
  preset: WeavePreset,
  state: Pick<WeaveAidState, "mode" | "percent" | "style">,
) {
  const settings = buildWeavePresetSettings(preset);
  if (
    settings[WEAVE_MAX_PERCENT_KEY] === String(state.percent)
    && settings[WEAVE_MODE_KEY] === state.mode
    && settings[WEAVE_SENTENCES_KEY] === String(state.style.sentences)
  ) return "preset";
  return state.style.sentences
    ? "settings.reading.weave.withSentences"
    : "settings.reading.weave.wordsOnly";
}

export interface VocabAidCopy {
  englishCardLabel: string;
  englishMasterTitle: string;
  englishMasterHint: string;
  englishPresetTitle: string;
  englishPresetLabels: Record<EnglishAidPreset, string>;
  englishPresetHints: Record<EnglishAidPreset, string>;
  englishFootnote: string;
  fineTuneLabel: string;
  glossStyleSuffix: string;
  glossStyleHint: string;
  markerStyleLinkTitle: string;
  markerStyleLinkHint: string;
  markerStyleLinkValue: string;
  vocabMarksChipTitle: string;
  vocabMarksChipHint: string;
  weaveCardLabel: string;
  weaveMasterTitle: string;
  weaveMasterHint: string;
  weavePresetTitle: string;
  weavePresetLabels: Record<WeavePreset, string>;
  weavePresetHints: Record<WeavePreset, string>;
  weaveFootnote: string;
  passiveFineTuneLabel: string;
  markersUnifiedNotice: string;
  markersOpenAidsAction: string;
  markersVisibilityDisclosure: string;
  markersAdvancedDisclosure: string;
}

/**
 * Bookish bilingual copy for the unified reading-aid controls.
 * Every `.settings-hint` entry stays within <= 18 zh / <= 45 en characters so
 * single-line desktop hints never overflow `harness/settings-hints.ts`.
 */
export function vocabAidCopy(language: string | undefined): VocabAidCopy {
  const isZh = (language || "").toLowerCase().startsWith("zh");
  if (isZh) {
    return {
      englishCardLabel: "英文阅读助读",
      englishMasterTitle: "英文阅读助读",
      englishMasterHint: "难词短注、长难句译文与生词标记",
      englishPresetTitle: "助读强度",
      englishPresetLabels: {
        light: "克制",
        balanced: "均衡",
        thorough: "充分",
      },
      englishPresetHints: {
        light: "仅留少量词注，生词渐隐不打扰",
        balanced: "难词短注配长难句译文，熟词渐隐",
        thorough: "更多词注与难句译文，保留查词标记",
      },
      englishFootnote: "难词预注与长难句译文按章生成，结果留在本地",
      fineTuneLabel: "展开细调",
      glossStyleSuffix: "样式与预览",
      glossStyleHint: "词上方或页边栏，附实时效果预览",
      markerStyleLinkTitle: "标记颜色与下划线样式",
      markerStyleLinkHint: "前往正文标记调整颜色与透明度",
      markerStyleLinkValue: "正文标记",
      vocabMarksChipTitle: "正文词汇标记",
      vocabMarksChipHint: "点选要在正文中显示的词汇标记",
      weaveCardLabel: "中文穿插阅读",
      weaveMasterTitle: "中文书穿插英文词",
      weaveMasterHint: "读中文书时自然穿插少量英文",
      weavePresetTitle: "穿插密度",
      weavePresetLabels: {
        subtle: "少量点缀",
        moderate: "适中",
        rich: "密集",
      },
      weavePresetHints: {
        subtle: "上限 10%，只换熟悉的词",
        moderate: "上限 20%，可换词和整句",
        rich: "上限 35%，可换词和整句",
      },
      weaveFootnote: "按章生成替换方案，结果留在本地",
      passiveFineTuneLabel: "展开细调：每屏数量与渐隐阶段",
      markersUnifiedNotice: "生词提示强度与渐隐已在阅读辅助统一管理",
      markersOpenAidsAction: "前往阅读辅助",
      markersVisibilityDisclosure: "展开细调：显示哪些词汇标记",
      markersAdvancedDisclosure: "更多标记选项（字重、词形范围）",
    };
  }
  return {
    englishCardLabel: "English reading aids",
    englishMasterTitle: "English reading aids",
    englishMasterHint: "Word glosses, sentence help, vocab marks",
    englishPresetTitle: "Aid intensity",
    englishPresetLabels: {
      light: "Light",
      balanced: "Balanced",
      thorough: "Thorough",
    },
    englishPresetHints: {
      light: "Few word glosses; marks fade quietly",
      balanced: "Glosses and sentence help; marks fade",
      thorough: "More glosses; lookup marks stay visible",
    },
    englishFootnote: "Chapter glosses and translations stay on this device",
    fineTuneLabel: "Fine-tune details",
    glossStyleSuffix: "style & preview",
    glossStyleHint: "Above word or margin, with live preview",
    markerStyleLinkTitle: "Marker colour & style",
    markerStyleLinkHint: "Adjust colours and opacity in Markers",
    markerStyleLinkValue: "Markers",
    vocabMarksChipTitle: "Vocabulary marks in text",
    vocabMarksChipHint: "Choose which vocabulary marks appear",
    weaveCardLabel: "Chinese book English weave",
    weaveMasterTitle: "Weave English into Chinese books",
    weaveMasterHint: "Sprinkle English into Chinese books",
    weavePresetTitle: "Weave density",
    weavePresetLabels: {
      subtle: "Subtle",
      moderate: "Moderate",
      rich: "Rich",
    },
    weavePresetHints: {
      subtle: "Up to 10%, familiar words only",
      moderate: "Up to 20%, words and whole sentences",
      rich: "Up to 35%, words and whole sentences",
    },
    weaveFootnote: "Prepared once per chapter; results stay local",
    passiveFineTuneLabel: "Fine-tune: per-screen limit & stages",
    markersUnifiedNotice: "Vocab aid intensity and fading live in Reading aids",
    markersOpenAidsAction: "Reading aids",
    markersVisibilityDisclosure: "Fine-tune: vocabulary mark visibility",
    markersAdvancedDisclosure: "More options (layout, word scope)",
  };
}
