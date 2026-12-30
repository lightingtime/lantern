import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  __nativeReaderPanelsTestHooks,
  buildNativeTocSheetPayload,
  buildVisibleTocItems,
  closeAllNativeReaderPanelsImmediate,
  syncNativeReaderAiHeader,
  syncNativeReaderTocSheet,
  syncNativeReaderTypographySheet,
} from "../src/services/native-ios-chrome/reader-panels.ts";
import { resolveSheetSurface } from "../src/components/ui/bottom-sheet-drag.ts";

const ROOT = resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(resolve(ROOT, rel), "utf8");

describe("native-reader-panels TOC tree builder & transport", () => {
  it("flattens nested chapters according to expandedPages and tracks hasChildren/expanded", () => {
    const chapters = [
      { title: "Part I", page: 1, depth: 0 },
      { title: "Chapter 1", page: 2, depth: 1 },
      { title: "Section 1.1", page: 3, depth: 2 },
      { title: "Chapter 2", page: 4, depth: 1 },
      { title: "Part II", page: 5, depth: 0 },
    ];

    const collapsed = buildVisibleTocItems(chapters, new Set());
    assert.deepEqual(
      collapsed.map((c) => ({ page: c.page, hasChildren: c.hasChildren, expanded: c.expanded })),
      [
        { page: 1, hasChildren: true, expanded: false },
        { page: 5, hasChildren: false, expanded: false },
      ],
    );

    const partOneExpanded = buildVisibleTocItems(chapters, new Set([1]));
    assert.deepEqual(
      partOneExpanded.map((c) => ({ page: c.page, hasChildren: c.hasChildren, expanded: c.expanded })),
      [
        { page: 1, hasChildren: true, expanded: true },
        { page: 2, hasChildren: true, expanded: false },
        { page: 4, hasChildren: false, expanded: false },
        { page: 5, hasChildren: false, expanded: false },
      ],
    );

    const deepExpanded = buildVisibleTocItems(chapters, new Set([1, 2]));
    assert.equal(deepExpanded.length, 5);
    assert.equal(deepExpanded[2].page, 3);
    assert.equal(deepExpanded[2].depth, 2);
  });

  it("clamps progress fraction, drops items when closed, and deduplicates identical syncs", async () => {
    const sent: Array<{ command: string; payload: unknown }> = [];
    __nativeReaderPanelsTestHooks.reset();
    __nativeReaderPanelsTestHooks.setTransportOverride(async (command, payload) => {
      sent.push({ command, payload });
    });

    try {
      const closed = buildNativeTocSheetPayload({
        open: false,
        title: "目录",
        countLabel: "2 章",
        bookTitle: "Pride and Prejudice",
        chapterTitle: "Chapter I",
        progressText: "Book 6%",
        progressFraction: 1.5,
        currentPage: 1,
        chapters: [{ title: "Chapter I", page: 1, depth: 0 }],
        expandedPages: new Set(),
        closeLabel: "关闭",
        emptyLabel: "",
      });
      assert.equal(closed.progressFraction, 1);
      assert.deepEqual(closed.items, []);

      await syncNativeReaderTocSheet(closed);
      await syncNativeReaderTocSheet(closed);
      assert.equal(sent.length, 1);

      const open = buildNativeTocSheetPayload({
        open: true,
        title: "目录",
        countLabel: "1 章",
        bookTitle: "Pride and Prejudice",
        chapterTitle: "Chapter I",
        progressText: "Book 6%",
        progressFraction: -0.2,
        currentPage: 1,
        chapters: [{ title: "Chapter I", page: 1, depth: 0 }],
        expandedPages: new Set(),
        closeLabel: "关闭",
        emptyLabel: "",
      });
      assert.equal(open.progressFraction, 0);
      assert.equal(open.items.length, 1);

      await syncNativeReaderTocSheet(open);
      assert.equal(sent.length, 2);

      const typoBase = {
        open: true,
        title: "排版",
        closeLabel: "关闭",
        hasBookId: true,
        onlyThisBook: false,
        onlyThisBookLabel: "只对这本书生效",
        onlyThisBookHint: "全局",
        supportsContinuousScroll: true,
        supportsReflowSettings: true,
        supportsWordMarkers: true,
        readingMode: "paginated" as const,
        readingModeLabel: "阅读模式",
        pageTurningLabel: "翻页",
        scrollingLabel: "滚动",
        showPageColumns: false,
        pageColumns: 1 as const,
        pageLayoutLabel: "页面",
        singlePageLabel: "单页",
        twoPagesLabel: "双页",
        singlePageHint: "",
        flowMenuLabel: "翻页动画",
        flowMenuValue: "slide",
        flowMenuOptions: [],
        fontSize: 18,
        fontSizeMin: 12,
        fontSizeMax: 48,
        fontSizeStep: 1,
        theme: "paper",
        themes: [],
        fontSectionLabel: "字体",
        latinFontLabel: "西文",
        latinFont: "literata",
        latinFontOptions: [],
        cjkFontLabel: "中文",
        cjkFont: "system",
        cjkFontOptions: [],
        layoutSectionLabel: "排版",
        lineSpacingLabel: "行距",
        lineSpacingAuto: true,
        lineSpacingValue: 1.7,
        lineSpacingAutoLabel: "自动",
        lineSpacingAutoHint: "",
        charSpacingLabel: "字距",
        charSpacing: 0,
        wordSpacingLabel: "词距",
        wordSpacing: 0,
        marginsLabel: "边距",
        margins: 10,
        paragraphSectionLabel: "段落",
        justifyLabel: "两端对齐",
        justifyHint: "",
        textJustification: false,
        paragraphSpacingLabel: "段距",
        paragraphSpacing: "original",
        paragraphSpacingOptions: [],
        firstLineIndentLabel: "首行缩进",
        firstLineIndentHint: "",
        firstLineIndent: false,
        paragraphExclusiveHint: "",
        wordMarkersSectionLabel: "词标",
        lookupMarkersLabel: "查词",
        showLookupMarkers: true,
        newVocabMarkersLabel: "生词",
        showNewVocabMarkers: true,
        learningMarkersLabel: "学习中",
        showLearningMarkers: true,
        learningSectionLabel: "学习",
        passiveVocabLabel: "无感背词",
        passiveVocabHint: "",
        passiveVocabEnabled: false,
        passiveVocabAvailable: false,
        passiveVocabSettingsLabel: "",
        chapterEndHintLabel: "章末回顾",
        chapterEndHintDesc: "",
        chapterEndReviewHint: true,
        overrideCount: 0,
        overrideSectionLabel: "",
        overrideManageHint: "",
        promoteLabel: "",
        canPromote: false,
        restoreAllLabel: "",
        canRestore: false,
        scopeBusy: false,
        undoLabel: "",
        undoButtonLabel: "撤回",
        canClearLookupMarks: false,
        clearLookupMarksLabel: "",
        clearLookupMarksConfirm: "",
        clearLookupMarksActionLabel: "",
        cancelLabel: "取消",
      };
      await syncNativeReaderTypographySheet(typoBase);
      await syncNativeReaderTypographySheet(typoBase);
      assert.equal(sent.length, 3);

      const aiBase = {
        open: true,
        title: "New Chat",
        titling: false,
        titlingLabel: "",
        newChatLabel: "New Chat",
        moreLabel: "More",
        closeLabel: "Close",
        chats: [],
        noChatsLabel: "None",
        deleteChatLabel: "Delete",
        canRename: false,
        renameLabel: "Rename",
        renameConfirmLabel: "Save",
        cancelLabel: "Cancel",
        scope: "auto",
        scopeLabel: "Scope",
        scopeOptions: [],
        spoilerGuardLabel: "Spoiler Guard",
        spoilerGuardEnabled: true,
        canPrepareOverview: false,
        prepareOverviewLabel: "",
        prepareOverviewDisabled: true,
        indexManagerLabel: "Index",
        canOpenIndex: true,
        showCloseButton: true,
      };
      await syncNativeReaderAiHeader(aiBase);
      await syncNativeReaderAiHeader(aiBase);
      assert.equal(sent.length, 4);

      closeAllNativeReaderPanelsImmediate();
      assert.equal(sent.length, 7);
      assert.deepEqual(
        sent.slice(4).map((e) => e.command),
        ["sync_reader_toc_sheet", "sync_reader_typography_sheet", "sync_reader_ai_header"],
      );
    } finally {
      __nativeReaderPanelsTestHooks.reset();
    }
  });

  it("allows reader frosted sheets only when native iOS/iPadOS chrome is active", () => {
    assert.equal(resolveSheetSurface({ inline: true, inReaderHost: true, allowReaderFrost: false }), "solid");
    assert.equal(resolveSheetSurface({ inline: false, inReaderHost: true, allowReaderFrost: false }), "solid");
    assert.equal(resolveSheetSurface({ inline: true, inReaderHost: true, allowReaderFrost: true }), "frosted");
    assert.equal(resolveSheetSurface({ inline: false, inReaderHost: true, allowReaderFrost: true }), "frosted");
    assert.equal(resolveSheetSurface({ inline: false, inReaderHost: false, allowReaderFrost: false }), "frosted");
  });
});

describe("native-reader-panels Swift, Rust, and Reader wiring invariants", () => {
  it("implements NativeReaderPanelsModule with native TOC sheet, undimmed Aa sheet, and 120 Hz AI Liquid Glass header", () => {
    const swift = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeReaderPanelsModule.swift",
    );
    const coordinator = read(
      "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeChromeCoordinator.swift",
    );

    assert.match(coordinator, /"NativeReaderPanelsModule"/);
    assert.match(swift, /@objc\(NativeReaderPanelsModule\)/);
    assert.match(swift, /UISheetPresentationControllerDelegate/);
    assert.match(swift, /largestUndimmedDetentIdentifier = \.medium/);
    assert.match(swift, /lanternReaderSheet/);
    assert.match(swift, /LanternGlyphs\.aiMarkImage/);
    assert.match(swift, /@objc public func syncReaderTocSheet\(_ invoke: Invoke\)/);
    assert.match(swift, /@objc public func syncReaderTypographySheet\(_ invoke: Invoke\)/);
    assert.match(swift, /@objc public func syncReaderAiHeader\(_ invoke: Invoke\)/);
    assert.match(swift, /try plugin\.trigger\("readerTocAction"/);
    assert.match(swift, /try plugin\.trigger\("readerSettingsAction"/);
    assert.match(swift, /try plugin\.trigger\(\s*"readerAiHeaderAction"/);
  });

  it("gives every native reader sheet the look of the book's paper, whatever the phone's own appearance", () => {
    const sources = "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources";
    const panels = read(`${sources}/NativeReaderPanelsModule.swift`);
    const sheets = [panels, read(`${sources}/NativeReaderSearchModule.swift`)]
      .flatMap((swift) => [...swift.matchAll(/final class (\w+SheetVC):\s*(\w+)([\s\S]*?)\n}\n/g)]);
    assert.deepEqual(
      sheets.map(([, name]) => name),
      ["NativeReaderTocSheetVC", "NativeReaderTypographySheetVC", "NativeReaderSearchSheetVC"],
    );
    for (const [, name, base, body] of sheets) {
      assert.equal(base, "ReaderSheetViewController", name);
      assert.match(body, /applySheetBackdrop\(in: self[^\n]*\n\s*applySheetContainerStyle\(\)/, name);
      assert.doesNotMatch(body, /var themeScheme|view\.backgroundColor =/, name);
    }
    const base = panels.match(/class ReaderSheetViewController: UIViewController \{[\s\S]*?\n}\n/)?.[0] ?? "";
    assert.match(base, /viewWillAppear[\s\S]*applySheetContainerStyle\(\)[\s\S]*viewDidAppear[\s\S]*applySheetContainerStyle\(\)/);
    assert.match(base, /containerView\?\.overrideUserInterfaceStyle = uiStyle/);
    assert.match(base, /presentedView\?\.overrideUserInterfaceStyle = uiStyle/);
    assert.match(panels, /vc\.view\.backgroundColor = \(scheme == "dark"\) \? surfaceColor\.withAlphaComponent\(0\.84\) : \.clear/);
  });

  it("moves the AI header when the sheet resizes without a touch", () => {
    const aiPanelTsx = read("src/components/AiPanel.tsx");
    assert.match(aiPanelTsx, /ro\?\.observe\(slot\);/);
    assert.match(aiPanelTsx, /if \(slot\.parentElement\) ro\?\.observe\(slot\.parentElement\);/);
  });

  it("registers panel commands across Rust plugin, permissions, Reader.tsx, and AiPanel.tsx", () => {
    const buildRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/build.rs");
    const perms = read("src-tauri/plugins/tauri-plugin-lantern-ios/permissions/default.toml");
    const libRs = read("src-tauri/plugins/tauri-plugin-lantern-ios/src/lib.rs");
    const readerTsx = read("src/pages/Reader.tsx");
    const aiPanelTsx = read("src/components/AiPanel.tsx");

    for (const cmd of ["sync_reader_toc_sheet", "sync_reader_typography_sheet", "sync_reader_ai_header"]) {
      assert.match(buildRs, new RegExp(`"${cmd}"`));
      assert.match(libRs, new RegExp(`commands::${cmd}`));
    }
    for (const perm of [
      "allow-sync-reader-toc-sheet",
      "allow-sync-reader-typography-sheet",
      "allow-sync-reader-ai-header",
    ]) {
      assert.match(perms, new RegExp(`"${perm}"`));
    }

    assert.match(readerTsx, /<NativeReaderTocBridge/);
    assert.match(readerTsx, /<NativeReaderTypographyBridge/);
    assert.match(readerTsx, /closeAllNativeReaderPanelsImmediate\(\);/);
    assert.match(aiPanelTsx, /postNativeReaderSheetFrame/);
    assert.match(aiPanelTsx, /syncNativeReaderAiHeader/);
  });
});
