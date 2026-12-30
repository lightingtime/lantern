# 手机端动效升级与 iOS 原生组件/Liquid Glass 改版计划（2026-12）

状态：**2026-12-16 截至 `v4.2.0`（正在发版，tag `v4.2.0` 位于 `85a547ae`），主干已交付绝大部分内容**：首轮（`#507`–`#510`）、M1 动效与手势止血（Day 2/6、审计缺陷 A-01–A-16：`#518`、`#521`–`#526`、`#529`–`#530`、`#541`、`#545`）、M2 iOS/iPadOS 原生壳层与 Liquid Glass（N1–N9：`#532`、`#536`、`#538`、`#540`、`#542`、`#547`–`#550`）、Day 5 `scroll-snap` 翻页引擎转正（`#546`、`#556`、`#566`）、N7B iPhone 120 Hz 原生开/关书扩屏融纸（`#555`、`#573`），以及按 maple 2026-12-15 新规落地的阅读页原生玻璃顶/底栏、目录、Aa、AI 面板与书内搜索（`#576`–`#578`、`#580`–`#581`）。**仅剩少量收尾项**（前端接通 Swift `setPinchEnabled` 与 Android 平板宽屏 Aa 遮罩防点穿已于 2026-12-20 随 `#642` 合入）：Day 7 Android 端动效回归，以及 iPhone 真机 Instruments Animation Hitches 实测验收（Day 4 落选 `PageTurnOverlay` 原型已清理删除）。本文档替代原项目会话目录中已随会话清理的 3 份临时笔记（`mobile-architecture-research-2026-12-14.md`、`mobile-research-external-2026-12-14.md`、`mobile-audit-chrome-2026-12-14.md`）。

> **核心范围红线（2026-12-15 maple 更正）：**
> 1. **非阅读界面**（书架、书籍封面/详情页、学习/笔记/问答/统计页、设置与菜单弹窗）在 iOS / iPadOS 端已全面改用 **iOS 原生控件与系统 Liquid Glass 玻璃材质**（导航栏、标签栏、原生搜索、工具栏、按钮、弹出菜单与确认框）。
> 2. **阅读页（`/reader/*`）分状态隔离**：**阅读时（菜单隐藏）正文严格保持全屏纯净纸面、零玻璃效果**；**菜单唤起后**，顶栏、底栏以及从栏上打开的面板（目录、Aa 排版、AI 面板、书内搜索）在 iPhone / iPad 端改用 **iOS 原生控件与原生 Liquid Glass 材质**（`#577`、`#578`、`#580`、`#581`），菜单与面板收起后立即恢复无玻璃正文阅读；Mac 与 Android 保持既有路径不变。

---

## 一、现状与已交付内容

- **当前版本状态（2026-12-16）：`v4.2.0` 正在发版。**
  - `v4.1.7`（2026-12-14 打 tag，`release.yml` 已构建完）之后的全部手机动效、iOS/iPadOS 原生 Liquid Glass 壳层与阅读页原生菜单/面板改动均已并入 **`v4.2.0`**（`#552`、`#558`；tag `v4.2.0` 位于 `85a547ae`，2026-12-16 20:46 UTC 触发 `release.yml` 正在四端构建发版）。
- **首轮（`v4.1.7`，`#507`–`#510`）已合入：**
  - **#507** 抽屉、设置栈与底部面板落地合成器弹簧：新增 `src/components/compositor-spring.ts`，以 1/120 s 采样解析弹簧（临界阻尼 `ω₀ = 28`）生成 ≤ 40 帧 WAAPI 关键帧（帧间 `linear`）；移除 `PhoneDrawer` 与 `SettingsModal` 的 rAF 弹簧循环；`BottomSheet` 拖拽改为纯 `translateY` 零每帧 `setState`；Home 根节点触摸监听全量改为 `passive`，非被动 `touchmove` 仅留在左侧 20 px 边缘条与右侧返回区。
  - **#508** 覆盖翻页（cover）：底页压暗从每帧 `filter: brightness()` 改为纯 `opacity` 的 `#cover-dim` 遮罩；粗指针设备常驻 `will-change: transform`（借鉴 Readest #4768 思路），消除首帧提升合成层卡顿。
  - **#509** iOS 壳层：`src-tauri/gen/apple/project.yml` 与 `Info.plist` 开启 `CADisableMinimumFrameDurationOnPhone: true`；`src/services/keyboard-viewport.ts` 仅在值变化时写 CSS 变量；`body` 加 `-webkit-tap-highlight-color: transparent`。
  - **#510** 版本号升至 `4.1.7` 及双语发布说明。
- **M1 动效与手势修复（`v4.2.0`，`#518`、`#521`–`#526`、`#529`–`#530`、`#541`、`#545`、`#554`–`#556`、`#559`、`#566`、`#576`）已合入：**
  - **遮罩点穿与外点关闭**：`#518` 修复 `BottomSheet` 遮罩点穿并同步修复模拟器点词冒烟驱动；`#576` 统一 AI 面板下拉菜单与阅读页气泡外点关闭不穿透；`#578` 修复 iOS `ReaderSettings` 遮罩 `onClick`（Android 平板宽屏尾项随 `#642` 合入：`Reader.tsx` 的 `ReaderSettingsScrim`）。
  - **触感、滚屏、设置栈与进度条**：`#521`（A-06/A-07）、`#522`（A-04/A-05 iOS 侧）、`#523`（A-13）、`#524`（A-12）、`#525`（A-08 阶段 A）、`#526` + `#549` + `#554`（A-02/A-14 彻底去 `cloneNode` 与修返回黑闪）、`#530`（A-09）、`#541`（Day 2.2/A-03）、`#545`（A-15 四套计时收敛清零 31 处裸毫秒）。
  - **缩放与 120 Hz 翻页**：`#529`（Day 2.1 流式禁缩放与 PDF/灯箱 GPU 预览；Swift `setPinchEnabled` 前端接线随 `#642` 合入：`useReaderZoom.ts` 的 `bindNativeIosPinchPolicy`）；`#546`（Day 5 `scroll-snap` 原型）与 `#551`（Day 4 `PageTurnOverlay` 原型）对比后，**`#556` 将 `scroll-snap` 转正为 iPhone 默认翻页引擎**并移除实验设置项，`#566` 将 iPhone 翻页选项精简为「滑动 / 仿真」两档（落选原型 `PageTurnOverlay.swift` 已在 4.2.0 真机验完翻页后清理删除）。
- **M2 iOS / iPadOS 原生壳层、Liquid Glass 与阅读页原生化（`v4.2.0`，`#532`、`#536`、`#538`、`#540`、`#542`、`#547`–`#550`、`#573`、`#577`–`#578`、`#580`–`#581`）已合入：**
  - **非阅读界面全量原生化**：N1 底座（`#532`）、N2 原生玻璃 `UITabBar` + `PhoneDrawer` 120 Hz 淡出（`#542`）、N3 原生长按封面菜单/简单 `Select`/系统确认框（`#540`）、N4 原生顶栏与滚边融合（`#538`）、N5 原生底部悬浮工具栏与 BookDetails/Home 顶栏收口（`#548`）、N6 Web `BottomSheet` 滚动接力与统一弹簧（`#536`）、M2 N7 原生 `UISearchTab` 四分组搜索（`#547`）、M2 N8 原生玻璃设置顶栏（`#549`）、M2 N9 iPadOS 26 顶部悬浮原生标签栏（`#550`）、N7B iPhone 120 Hz 原生开/关书单段全屏扩屏融纸（`#573`）。
  - **阅读页原生菜单与面板（按 2026-12-15 新规）**：`#577`（原生玻璃顶栏/底栏，阅读时隐藏零玻璃）、`#578`（目录、Aa 排版与 AI 面板原生化与原生玻璃）、`#580` + `#581`（阅读页书内搜索原生面板）。
- **当前剩余收尾项**（① 前端接通 `setPinchEnabled`、② Android 平板宽屏 Aa 遮罩 `onClick`（`Reader.tsx` 的 `ReaderSettingsScrim`）已随 `#642` 合入）：③ Day 7 Android 端动效回归（边缘模糊已于 `v4.2.1` 在触屏端关闭，`docs/design/motion.md` 已记录）；④ iPhone 真机 Xcode Instruments 15 项手势 `< 5 ms/s` 验收（Day 4 落选 `PageTurnOverlay.swift` 已清理删除）。

---

## 二、卡顿根因与架构路线结论

### WKWebView 三条渲染车道

| 车道 | 驱动进程 | iPhone 帧率上限 | JS 主线程繁忙时 |
| --- | --- | --- | --- |
| 原生滚动（`overflow` / `scroll-snap` / `UIScrollView`） | UI 进程 | **120 Hz** | 保持流畅 |
| 合成器动画（WAAPI / CSS `transform`、`opacity`）与原生 UIKit 控件 | Core Animation / UI 进程 | **60–120 Hz** | 保持流畅 |
| 主线程 JS（`touchmove`、rAF、React 渲染、每帧 `filter`/`height`） | WebContent 主线程 | **~60 Hz**（[WebKit 294338](https://bugs.webkit.org/show_bug.cgi?id=294338)） | 明显掉帧 |

关键底层约束（已实证）：
- iOS 18 不对 CSS `linear()` 缓动做合成器加速（[WebKit 281429](https://bugs.webkit.org/show_bug.cgi?id=281429)），必须用采样 WAAPI 关键帧或 0–1 `cubic-bezier`。
- 大面积祖先节点挂 `{ passive: false }` 的 `touchmove` 会让 WebKit 在每次滚屏前阻塞等待 JS（[Readest #8510](https://github.com/readest/readest/pull/8510)）；且**在 `touchstart` 里动态添加非被动 `touchmove` 对当前这一次触摸可能被 iOS WebKit 忽略**（须在边缘条挂载时静态绑定）。
- WebKit 不支持在 `backdrop-filter: url(#svg-filter)` 中应用 `<feDisplacementMap>` 折射滤镜（WebKit Bug #245510），Web 侧**无法**实现真正的 iOS 26 Liquid Glass 光学折射，只能做平面高斯模糊。
- 通过 WebKit 私有 API 解锁 120 Hz rAF 无法过 App Store 审核。
- 模拟器触控不完整经过 UIKit 手势识别器，且无法准确测量 ProMotion 120 Hz 掉帧与真机 Liquid Glass 折射表现：**所有手势跟手、翻页手感、触感与 Liquid Glass 观感最终必须真机验收。**

### 架构路线复核

| 路线 | 结论 | 本次调研补充说明 |
| --- | --- | --- |
| **(a) Tauri Web 交互按合成器与被动监听规则重写** | **继续做（桌面/Android 同受益）** | 修复阅读页与留守 Web 复杂表单/列表的卡顿与手势缺陷 |
| **(b) Tauri + 自建 iOS Swift 插件（原生壳层组件 + 120 Hz 原生交互）** | **核心主线（本次重点展开）** | 非阅读页的 TabBar、导航栏、固定工具栏、浮钮、长按/操作菜单改为真实 UIKit + iOS 26 Liquid Glass 叠层（零 WebContent 渲染开销）；阅读页可用原生快照叠层或原生 scroll-snap 冲 120 Hz |
| **(c) 全量 SwiftUI + Rust (UniFFI)，仅正文用 WebView** | **否决** | ~126k 行 TS 与 ~290 条命令重写成本过高，且形成永久双端 UI 分裂 |
| **(d) Capacitor / React Native / Flutter** | **否决** | Capacitor 同样是单 WKWebView；RN/Flutter 重写全部页面且 EPUB 仍离不开 WebView |

**路线 (b) 的硬边界：** Tauri 移动端只有**一个 `WKWebView`**（无子 WebView），原生 `UISheetPresentationController` 装不下 React DOM；原生叠层不能靠 JS 每帧上报滚动坐标去追滚屏元素（120 Hz 滚动线程与 60 Hz IPC 必漂移错位）；插件桥仅传 JSON（图片需 base64 或本地临时文件路径）。

---

## 三、开源阅读器手机端调研（A）

> 本仓许可证为 **MIT**（见仓库根目录 `LICENSE`）。下表严格区分 **MIT / Apache-2.0 / BSD-3-Clause（可借鉴/复用并署名）** 与 **GPL-3.0 / AGPL-3.0（仅学架构与交互思路，严禁拷贝代码）**。

| 项目 | 技术栈与许可证 | 关键文件链接 | 翻页 | 抽屉 / 面板 | 书架 → 阅读页转场 | 手势跟手与弹簧参数 | 原生组件嵌入 WebView 方式 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Readest** | Tauri 2 + Next.js + `foliate-js`<br>**AGPL-3.0**（仅学思路） | [LICENSE](https://github.com/readest/readest/blob/main/LICENSE) · [tauri-plugin-native-bridge](https://github.com/readest/readest/tree/main/apps/readest-app/src-tauri/plugins/tauri-plugin-native-bridge) · [NativeBridgePlugin.swift](https://github.com/readest/readest/blob/main/apps/readest-app/src-tauri/plugins/tauri-plugin-native-bridge/ios/Sources/NativeBridgePlugin.swift) · [FoliateViewer.tsx](https://github.com/readest/readest/blob/main/apps/readest-app/src/app/reader/components/FoliateViewer.tsx) · [paginator.js](https://github.com/readest/readest/blob/main/packages/foliate-js/paginator.js) · [PR #8510](https://github.com/readest/readest/pull/8510) | `foliate-js/paginator.js` + `FoliateViewer`；支持 Push/Slide/Curl/Flip；#4768 粗指针常驻 `will-change: transform`；#8510 被动 `touchmove`；Curl 借助 Swift `WKSnapshotConfiguration` + `takeSnapshot` 后台 JPEG 编码回传 | Web 响应式侧边栏 + 移动端 Bottom Sheet / iOS Action Sheet 形态 | Next.js 路由切换，无原生 Hero 缩放 | Web 层统一协调宿主与 iframe 触摸；按位移+速度阈值 snap；未用原生 UIKit 弹簧 | 仓内自建 `tauri-plugin-native-bridge`（`desktop.rs`/`mobile.rs` + Swift `Plugin` `@objc` 暴露命令）：安全区推送 `onUpdateInsets`、系统词典 `UIReferenceLibraryViewController`（iPad `.formSheet`）、`ASWebAuthenticationSession`、`takeSnapshot`、`AVAudioSession` 后台 TTS、WidgetKit App Group。**未将书架/TabBar 原生 Liquid Glass 化** |
| **Foliate + `foliate-js`** | GTK4 / Libadwaita + WebKitGTK + `foliate-js`<br>App: **GPL-3.0**（仅学思路）<br>`foliate-js`: **MIT**（已内置） | [Foliate COPYING](https://github.com/johnfactotum/foliate/blob/gtk4/COPYING) · [book-viewer.js](https://github.com/johnfactotum/foliate/blob/gtk4/src/book-viewer.js) · [foliate-js LICENSE](https://github.com/johnfactotum/foliate-js/blob/main/LICENSE) · [paginator.js](https://github.com/johnfactotum/foliate-js/blob/main/paginator.js) | CSS 多栏分页 + 编程式平滑滚动；公开 `scrollBy()` / `snap()` 供外壳自定义触摸/触控板手势 | 原生 Libadwaita `AdwOverlaySplitView` / `AdwNavigationSplitView`，完全在 WebView 外 | 原生 `AdwNavigationView` 推页或独立阅读窗 | 侧栏用原生 Libadwaita `AdwSwipeTracker` + `AdwSpringAnimation`（临界阻尼 `damping_ratio = 1.0`），1:1 跟手 | 反向思路：原生壳完全接管书架、顶栏、抽屉、弹窗，WebView 仅画书页并通过 `messageHandlers` 通信，验证了「壳层原生、正文 Web」的流畅上限 |
| **KOReader** | C / Lua + MuPDF / CREngine<br>**AGPL-3.0**（仅学思路） | [COPYING](https://github.com/koreader/koreader/blob/master/COPYING) · [gesturedetector.lua](https://github.com/koreader/koreader/blob/master/frontend/device/gesturedetector.lua) · [readerpaging.lua](https://github.com/koreader/koreader/blob/master/frontend/apps/reader/modules/readerpaging.lua) · [readerrolling.lua](https://github.com/koreader/koreader/blob/master/frontend/apps/reader/modules/readerrolling.lua) | 离散翻页（`readerpaging`）与连续滚动（`readerrolling`）直绘帧缓冲，零主线程开销 | 轻量浮层菜单（`ReaderMenu`），无物理抽屉 | 瞬切直绘 | **行业标杆单一状态机仲裁**（`gesturedetector.lua`）：同一流水线严格区分 `tap`/`double_tap`/`hold`/`pan`/`swipe`/`pinch`，杜绝多监听器互抢和事件穿透；无弹簧动画 | 无 WebView。对 Lantern 的核心启发：把点按、长按、滑动、缩放、遮罩关闭收口到单一手势仲裁契约 |
| **Koodo Reader** | React + Electron + Capacitor<br>**AGPL-3.0**（仅学思路） | [LICENSE](https://github.com/koodo-reader/koodo-reader/blob/master/LICENSE) · [viewer](https://github.com/koodo-reader/koodo-reader/tree/master/src/containers/viewer) · [navigationPanel](https://github.com/koodo-reader/koodo-reader/tree/master/src/containers/panels/navigationPanel) · [HtmlBook.ts](https://github.com/koodo-reader/koodo-reader/blob/master/src/models/HtmlBook.ts) | HTML5 触摸 / Hammer.js 阈值翻页，离散触发，无真 120 Hz 跟手弹簧 | 纯 Web CSS 侧滑面板（`navigationPanel`/`settingPanel`） | 普通前端路由切换 | 离散手势识别 + 普通 CSS ease 过渡，无速度继承弹簧 | Capacitor 仅做 Web 打包壳，无原生 UI 叠层。**反面教材**：纯 WebView 壳 + CSS 面板在 iOS 上即触顶，难以逼近原生质感 |
| **Readium Swift Toolkit** | 原生 Swift / UIKit + `WKWebView`<br>**BSD-3-Clause**（可借思路与代码片段，须署名） | [LICENSE](https://github.com/readium/swift-toolkit/blob/develop/LICENSE) · [EPUBNavigatorViewController.swift](https://github.com/readium/swift-toolkit/blob/develop/Sources/Navigator/EPUB/EPUBNavigatorViewController.swift) · [EPUBReflowableSpreadView.swift](https://github.com/readium/swift-toolkit/blob/develop/Sources/Navigator/EPUB/EPUBReflowableSpreadView.swift) · [PaginationView.swift](https://github.com/readium/swift-toolkit/blob/develop/Sources/Navigator/EPUB/PaginationView.swift) · [TestApp/Reader](https://github.com/readium/swift-toolkit/tree/develop/TestApp/Sources/Reader) | **`PaginationView` 用原生 `UIScrollView`（`isPagingEnabled = true`）承载每章 `WKWebView`**，并预加载相邻三章（`i-1, i, i+1`）；章内水平多栏滚动直接跑在 UI 进程 **120 Hz** | TestApp 用原生 `UINavigationController` + `UISheetPresentationController` | 原生 `UINavigationController` 推页 / 模态（可直接挂 iOS 18+ `UIViewController.Transition.zoom`） | 全程 UIKit `UIScrollView` 原生橡皮筋、120 Hz 跟手与 `DecelerationRate` 减速；点击区与选词通过 `InputObservable` 协作，不靠阻塞式 `touchmove` | UIKit 拥有 `UIScrollView` / 导航栏 / 工具栏 / Sheet，`WKWebView` 退化为纯排版画布。**核心启发**：即使单 WebView，也可利用原生滚动通道（`scroll-snap`）或原生快照覆盖层拿回 120 Hz |
| **FolioReaderKit** | 原生 Swift / UIKit + `WKWebView`<br>**BSD-3-Clause**（可借思路与代码片段，须署名） | [LICENSE](https://github.com/FolioReader/FolioReaderKit/blob/master/LICENSE) · [FolioReaderContainer.swift](https://github.com/FolioReader/FolioReaderKit/blob/master/Source/FolioReaderContainer.swift) · [FolioReaderCenter.swift](https://github.com/FolioReader/FolioReaderKit/blob/master/Source/FolioReaderCenter.swift) · [FolioReaderPage.swift](https://github.com/FolioReader/FolioReaderKit/blob/master/Source/FolioReaderPage.swift) · [FolioReaderFontsMenu.swift](https://github.com/FolioReader/FolioReaderKit/blob/master/Source/FolioReaderFontsMenu.swift) | `UICollectionView` 分页 + 单页 `WKWebView`（`FolioReaderWebView`）；**明确禁止流式文本双指缩放**，字号统一在字号面板调整 | 原生 `UINavigationController` + 底部弹出 `FolioReaderFontsMenu` | 原生 UIKit 模态/推入 | 原生 `UICollectionView` 120 Hz 滑动与 UIKit 动画曲线 | 原生导航栏、工具栏与底部菜单直接浮于 `UICollectionView` + `WKWebView` 之上，按点击切换显隐 |
| **Aidoku** | 原生 Swift / UIKit + SwiftUI<br>**GPL-3.0**（仅学思路） | [LICENSE](https://github.com/Aidoku/Aidoku/blob/main/LICENSE) · [Aidoku/Features/Reader](https://github.com/Aidoku/Aidoku/tree/main/Aidoku/Features/Reader) · [仓库主页](https://github.com/Aidoku/Aidoku) | 原生 `UIPageViewController` / `UICollectionView` / `ReaderPagedTextViewController`，全链路 120 Hz ProMotion | 原生 `UITabBarController` + `UISheetPresentationController`，近期已跟进 iOS 26 Liquid Glass 控件（含玻璃滑块与浮栏） | 原生 `UINavigationController` + 现代平滑缩放转场 | 100% UIKit/SwiftUI 原生手势与 Apple 标准弹簧（`.smooth` `0.5s/0.0`、`.snappy` `0.5s/0.15`） | 纯原生壳（无 WebView），可作为现代 iOS 26 Liquid Glass 阅读类 App 体验标尺 |

---

## 四、对标差距表：Lantern vs 苹果「图书」与成熟开源阅读器（B）

| 交互 / 界面 | 我们现在怎么做 | 苹果「图书」与成熟开源阅读器怎么做 | 差在哪（用户能直接感知到的） | 建议改法 |
| --- | --- | --- | --- | --- |
| **1. 阅读翻页（拖拽跟手、覆盖/卷页、换章）** | `public/foliate-js/paginator.js` 在 JS `touchmove` 写 `translate3d`（WKWebView 主线程上限 **~60 Hz**）+ 非被动 `touchmove`；翻页 `relocate` 触发 6–7 次 React `setState` | 苹果「图书」与 Readium Swift 由 UIKit `UIScrollView` / `UIPageViewController` 在 UI 进程 **120 Hz** 驱动，带原生动量衰减；Readest 辅以 `takeSnapshot` 与被动 `touchmove` | 120 Hz ProMotion iPhone 上拖页明显不如系统丝滑（帧率腰斩），快速连翻或换章偶发掉帧与停顿 | **Day 2** 先把 paginator `touchmove` 改被动并配合 `touch-action`、减少 `relocate` 重渲染；**Day 4–5** 用原生快照 120 Hz 叠层与 CSS `scroll-snap` 原生滚屏做 A/B Instruments 实测择优保留 |
| **2. 底部标签栏与搜索按钮（TabBar）** | `src/components/TabBar.tsx` 用 Web `.glass-bar`（CSS `backdrop-filter`）+ `.edge-fade-bottom` 遮罩模糊；推抽屉或关书时被迫切实色 | 苹果「图书」（iOS 26）用原生 `UITabBarController` + `UISearchTab` + `tabBarMinimizeBehavior = .onScrollDown`；`tauri-plugin-system-components` 证明 Tauri iOS 可叠原生 `UITabBar` | ① 只有平面磨砂，没有 iOS 26 **Liquid Glass 折射畸变与触控透镜放大**；② 滚动书架每帧重采样遮罩 blur 掉帧；③ 动效期间闪变实色 | **N2**：在 `tauri-plugin-lantern-ios` 中用原生 `UITabBar` + `UIGlassContainerEffect` 独立搜索圆钮叠于 `WKWebView` 之上，iOS 26 自动获真 Liquid Glass，移除 Web `.edge-fade-bottom` 模糊；进入阅读页立刻隐藏 |
| **3. 顶部导航栏、大标题折叠与浮钮** | `src/components/LargeTitleBar.tsx` 用全 `document.body` 的 `MutationObserver` 监听 `style`/`hidden`（每帧拖拽都产生记录！）+ `.edge-fade-top` 遮罩模糊 + HTML `GlassCircleButton` | 苹果「图书」用原生 `UINavigationBar` + `UIScrollEdgeElementContainerInteraction` + `UIButton.Configuration.glass()`，随内容滚入自动柔和折射与折叠 | ① 顶栏没有真玻璃质感；② `MutationObserver` + 顶底双层 masked blur 在滚书架与拖抽屉时持续拖慢主线程与 GPU | **Day 6** 先把 `LargeTitleBar` 监听缩窄至工作区容器 `hidden` 并砍掉 iOS 边缘模糊；**N4** 进一步在 Home/BookDetails/Flashcards 启用原生导航栏与原生玻璃圆钮，仅在标题越线时发 1 次轻量布尔 IPC |
| **4. 书封长按菜单、工具栏按钮与排序/布局切换** | `BookGrid` 用 JS 500 ms `useLongPress` 弹 HTML `BookContextMenu`；Home 书架手机端内嵌原生丑 `<select>` 排序框；`BookDetails`「…」弹 HTML `BottomSheet` | 苹果「图书」长按书封直接触发原生 `UIContextMenuInteraction` + `UIMenu`（封面弹性抬起 + Liquid Glass 菜单 + 峰值触感）；排序/视图收进顶栏原生 `UIMenu` | ① 长按响应生硬、无封面弹性抬起预览、无系统玻璃菜单；② 书架内嵌 `<select>` 割裂感强；③ 按钮缺少原生玻璃触控光晕 | **N3 + N5**：书封长按改为上报 1 次静态 rect 呼起原生 `UIContextMenuInteraction`/`UIMenu`；Home 排序/视图切换与 BookDetails「…」改顶栏原生 `UIMenu`；BookDetails 底部主按钮改原生 `UIButton.Configuration.prominentGlass()` |
| **5. 弹出面板与遮罩关闭（BottomSheet）** | `BottomSheet.tsx` 仅顶部 grabber 可拖；遮罩 `onPointerDown` 立刻置 `pointer-events-none` 导致 **v4.1.7 穿透点词卡 Bug**；开/关用 `cubic-bezier`，拖释放用 `ω = 28` 弹簧；简单单选也弹 HTML 列表 | 苹果「图书」与 Readium TestApp 用原生 `UISheetPresentationController`（内容滚到顶自动接力下拉关闭、原生 Liquid Glass、统一弹簧、绝无穿透）与 `UIMenu`/`UIAlertController` | ① 点遮罩关面板直接穿透误开词卡（P0 体验故障）；② 在面板正文下滑关不掉，必须找顶部细条；③ 开关手感与拖拽松手不一致 | **Day 2.0** 立即修复遮罩点击穿透；**N3** 简单选项/确认框改原生 `UIMenu`/`UIAlertController`；**N6** 留守 Web 的复杂 `BottomSheet`（目录/笔记/AI）加入 `scrollTop === 0` 接力下拉（MIT `react-modal-sheet` 思路）并统一为 `runCompositorSpring` |
| **6. 书架 ↔ 阅读页转场（开书 / 关书）** | 关书已用纯 GPU WAAPI `book-return-morph.ts`；但**开书仍走 View Transitions**（仅 iOS 18+，且 `waitForRouteCommit()` 最多冻屏 **400 ms**）；切 Tab 也每次触发 View Transition | 苹果「图书」（iOS 18+/26）用 `UIViewController.Transition.zoom` 封面共享几何缩放（零冻屏、可中断、捏合/下滑交互返回） | 点书封后经常“顿一下再弹开”（400 ms 冻屏），切底部标签页也有整页快照卡顿感 | **Day 6 / N7**：切 Tab 立即取消 View Transition 改瞬切/轻量淡入；开书改为 `book-return-morph.ts` 的反向纯 GPU WAAPI 零冻屏飞行；N7 可选升级为 Swift 原生 `UIImageView` 120 Hz 弹簧飞入 |
| **7. 推页抽屉与设置导航栈（PhoneDrawer / SettingsModal）** | `PhoneDrawer` / `SettingsModal` 释放用 `runCompositorSpring`，但跟手仍在 60 Hz JS；`SettingsModal` 滑返每帧读 `screen.offsetWidth`（L433）、每次 push 深拷贝整棵 DOM（`takeSnapshot`）、`touchstart` 动态绑非被动 `touchmove`（iOS 易忽略）；`data-drawer-dragging` 用 `*` 通配符触发全树重算样式 | 苹果系统导航栈用 `UINavigationController` 原生 120 Hz `UIScreenEdgePanGestureRecognizer`，无需克隆 DOM；且苹果「图书」个人/设置入口为顶栏头像开 Sheet，不与底部悬浮 `UITabBar` 争夺横滑 | ① 设置页左边缘滑返偶发失灵或首帧掉帧；② 进入深层设置克隆 DOM 造成微卡；③ 开启/关闭抽屉时 `*` 选择器全树重算且玻璃条闪变实色；④ 推页抽屉与未来原生悬浮 `UITabBar` 视觉冲突 | **Day 2** 移除 `*` 冻结选择器；**Day 6** 缓存 `SettingsModal` 宽度、静态边缘条替代动态非被动监听、以保留挂载的前一层替代 `cloneNode(true)`；**N2 前与 maple 拍板**原生 TabBar 下的设置入口方案（头像 Sheet vs 抽屉期间平滑隐去原生栏） |
| **8. 缩放手势（Pinch）** | 流式 EPUB 未彻底关闭整页缩放干扰；PDF（`useReaderZoom.ts`）与 `ImageLightbox.tsx` 缩放未做 GPU `transform` 预览 → 松手重排提交 | 苹果「图书」与 FolioReaderKit 禁用流式书整页 pinch（字号在设置改），PDF 与插图灯箱走原生 `UIScrollView` 120 Hz 平滑缩放后清晰重绘 | 流式书误触双指放大把排版撑坏；PDF/插图双指缩放发糊或卡顿 | **Day 2**：流式书关闭整页 pinch（`viewport maximum-scale=1` + Swift 关闭 `WKWebView.scrollView.pinchGestureRecognizer`）；PDF 与 `ImageLightbox` 改纯 `transform` 预览 + 松手提交清晰分辨率 |
| **9. 触感反馈与按压缩放（Haptics & Active）** | `haptics.ts` 在 `pointerdown` 立刻震动；`index.css` L2123 全局 `:active { scale: 0.96 }` | 苹果系统在滚动/点击仲裁完成后、操作 **commit** 时才触发 `UIImpactFeedbackGenerator` / `UISelectionFeedbackGenerator`，滚动起始绝不缩小卡片或误震 | 手指刚放上书封准备往下滑书架，手机立刻“嗡”一下且书封往里缩一下，极其廉价 | **Day 6**：`haptics.ts` 迁到 commit（并更新 `tests/haptics.test.ts`，保留明确交互提交点震动）；全局 `:active { scale: 0.96 }` 排除滚动容器内书封卡片（或改短延迟/非滚动确认态） |
| **10. 弹簧物理与动效 Token 统一** | 4 套计时体系并存：CSS `--motion-*`/`--spring-*`（`linear()` iOS 18 不加速）、`COMPOSITOR_TIMING`、`PHONE_SPRING_OMEGA = 28`、`DRAWER_SPRING_OMEGA = 18/22` + 零散 CSS 字面量 | Apple WWDC23 统一 `duration` + `bounce` 物理模型（`.smooth` `0.5s/0.0`、`.snappy` `0.35s/0.15`），全 App 一致且中断连续 | 不同页面/弹层速度与弹性割裂（例如 `BottomSheet` 开关生硬、拖拽松手却偏弹） | **Day 6**：收敛到单一 Token 源（JS/CSS/Swift 共享同一组 `duration`/`bounce` → 临界阻尼 `ω₀` 参数表），移动端 WAAPI 全部经 `compositor-spring.ts` 采样 |
| **11. 进度条拖拽与 AI 流式渲染** | `ProgressScrubber.tsx` 每 `pointermove` 调 `getBoundingClientRect()` + `setDragFraction` 并改 `width`/`left`；`.ai-ink` 逐字 `filter: blur`；AI 流式每帧重解析完整 Markdown + 3 次布局读取 | 苹果「图书」底栏进度条原生 120 Hz 拖拽无回流；流式输出按块增量渲染，仅用 `opacity` | 拖进度条发黏；AI 解释流式输出时阅读页发烫掉帧 | **Day 6**：`ProgressScrubber` 按下缓存 rect、拖拽期纯 `transform` 零 React 重渲染；`.ai-ink` 改为纯 `opacity` 或按块入场；AI 流式改为增量尾块解析（缓存已完成块） |

---

## 五、可复用组件与许可证清单（C）

> **许可证合规依据：** Lantern 主仓为 **MIT License**（见 `LICENSE`）。
> - **MIT / Apache-2.0 / BSD-2/3-Clause**：与 MIT 双向兼容，可直接引入依赖或摘录代码片段，**必须保留原版权声明与许可证文本**（在 `THIRD_PARTY_NOTICES` 或源码文件头署名）。
> - **GPL-3.0 / AGPL-3.0**：强传染性 Copyleft，与保持 Lantern 为 MIT 许可证**不兼容**（MIT 可合入 GPL，但 GPL/AGPL 代码拷入 MIT 仓库将迫使整仓重授权为 GPL/AGPL）。因此对 GPL/AGPL 项目**只学架构与交互思路，严禁拷贝任何一行代码**。

### 1. 可直接复用 / 借鉴的成熟组件（MIT / Apache-2.0 / BSD-3-Clause）

| 组件 / 项目 | 链接 | 许可证 | 能用在哪 | 怎么接入（遵循克制原则） |
| --- | --- | --- | --- | --- |
| **`tauri-plugin-system-components`** | [sosweetham/tauri-plugin-system-components](https://github.com/sosweetham/tauri-plugin-system-components) | **MIT**（须署名） | iOS 原生 `UITabBar`（iOS 26 自动 Liquid Glass 折射）、原生 `UIButton`、`UIGlassEffect` 玻璃容器、`TabBarInsets` 安全区同步与原生事件回传 | **首选参考/按需抽取**：先审计其 Swift 源码质量与依赖体量；若贴合直接以 MIT 署名摘取其 `WKWebView` 叠层 `UITabBar` + `UIGlassEffect` 核心模块并入我方 `src-tauri/plugins/tauri-plugin-lantern-ios/`，避免受外部小仓 API 变动牵制 |
| **`tauri-plugin-liquid-glass`** | [hkandala/tauri-plugin-liquid-glass](https://github.com/hkandala/tauri-plugin-liquid-glass) | **MIT**（须署名） | Apple 系统玻璃版本检测与自动降级（iOS 26+ `UIGlassEffect` / macOS `NSGlassEffectView` → 旧系统 `UIBlurEffect` → 无障碍「降低透明度」实色回退） | 借鉴/复用其 `@available` + `Reduce Transparency` 降级封装模式到 `tauri-plugin-lantern-ios`，保留 MIT 署名 |
| **`tauri-plugin-safe-area-insets` / `tauri-plugin-edge-to-edge`** | [ronickg/tauri-plugin-safe-area-insets](https://github.com/ronickg/tauri-plugin-safe-area-insets) · [1600822305/tauri-plugin-edge-to-edge](https://github.com/1600822305/tauri-plugin-edge-to-edge) | **MIT OR Apache-2.0** / **MIT**（须署名） | iOS 全面屏安全区、原生 TabBar/NavBar 占位 inset、键盘弹起高度实时注入 CSS 变量，解决 `env(safe-area-inset-*)` 动态失效 | 借鉴其 Swift `safeAreaInsetsDidChange` 监听并入自建 `tauri-plugin-lantern-ios`（少引一个零散插件），署名保留 |
| **`tauri-plugin-haptics`** | [tauri-apps/plugins-workspace (haptics)](https://github.com/tauri-apps/plugins-workspace/tree/v2/plugins/haptics) | **MIT OR Apache-2.0**（**已安装 `=2.4.2`**） | 移动端 commit 触感反馈 | **已在 `src-tauri/Cargo.toml` 安装**，无需重造 Swift haptics 插件；只需改 `src/services/haptics.ts` 时机，原生 Swift 按钮内可直接调 UIKit `UIImpactFeedbackGenerator` 省一次 IPC |
| **`foliate-js`** | [johnfactotum/foliate-js](https://github.com/johnfactotum/foliate-js) | **MIT**（**已内置**） | 阅读器排版与分页（`paginator.js` 的 `scrollBy` / `snap` / `scroll-snap`） | 已在 `public/foliate-js/`，继续按 `public/foliate-js/LANTERN.md` 增量维护 |
| **`readium/swift-toolkit`** | [readium/swift-toolkit](https://github.com/readium/swift-toolkit) | **BSD-3-Clause**（须署名） | `WKWebView.scrollView` 分页/禁缩放配置、`PaginationView` 预加载思路、原生手势与 WebView 点击区协调 | 不引入整个框架；借鉴其 Swift `WKWebView` 配置与手势协作逻辑，若摘录代码须保留 BSD-3-Clause 声明 |
| **`FolioReaderKit`** | [FolioReader/FolioReaderKit](https://github.com/FolioReader/FolioReaderKit) | **BSD-3-Clause**（须署名） | 流式书禁用缩放、原生导航栏/工具栏在 WebView 上方的显隐协调 | 借鉴 UIKit 浮层显隐控制逻辑（如摘录代码须附 BSD-3-Clause 声明） |
| **`react-modal-sheet`** *(注：勿用 `emilkowalski/vaul`，作者已标明 unmaintained)* | [Temzasse/react-modal-sheet](https://github.com/Temzasse/react-modal-sheet) | **MIT**（须署名） | 留守 Web 的复杂 `BottomSheet`（目录/笔记/AI/设置）：解决「内容区滚到顶无缝接力下拉关闭」 | 优先按 MIT 署名抽取其 scroll-to-dismiss 接力核心逻辑融入现有 `BottomSheet.tsx`（避免为单一面板引入整套 `motion` 依赖导致包体膨胀；若后续多处复杂手势需要 `motion` 再整包评估） |
| **`@use-gesture/react`** | [pmndrs/use-gesture](https://github.com/pmndrs/use-gesture) | **MIT**（须署名） | PDF 双指缩放、`ImageLightbox` 双指缩放 + 拖拽、`ProgressScrubber` 拖拽 | 按 Restraint 原则：若 Day 2 验证手写 80 行 pinch 状态机不够稳（如双指中心点锚定 + 惯性边界），直接 `npm i @use-gesture/react`（~12 KB gzip）接管 Web 端缩放拖拽 |
| **`embla-carousel`** | [davidjerleke/embla-carousel](https://github.com/davidjerleke/embla-carousel) | **MIT**（须署名） | 若 Day 5 原生 CSS `scroll-snap` 在跨章衔接/阻尼上受限，可作轻量（~6 KB）无依赖分页物理备选，或用于书架横向多卡轮播 | 按需评估，不提前引入 |
| **`@floating-ui/react-dom` & `@dnd-kit/*`** | 已在 `package.json` | **MIT**（**已安装**） | 桌面端/Android 弹层定位与书架拖拽排序 | 继续复用，不重复造轮子 |

### 2. 仅学思路、严禁拷贝代码（GPL / AGPL，与本仓 MIT 不兼容）

| 项目 | 许可证 | 可学的架构/交互思路（**禁拷代码**） |
| --- | --- | --- |
| **Readest** | AGPL-3.0 | 仓内 Swift 插件目录结构（`src-tauri/plugins/`）、`takeSnapshot` 后台 JPEG 编码思路、被动 `touchmove`（#8510）、粗指针 `will-change: transform`（#4768） |
| **Foliate App** | GPL-3.0 | 「原生导航壳 + Web 正文画布」分层职责边界（其 `foliate-js` 为 MIT 除外） |
| **KOReader** | AGPL-3.0 | `gesturedetector.lua` 单一状态机手势仲裁模型 |
| **Koodo Reader** | AGPL-3.0 | 反面教训：纯 WebView CSS 抽屉 + 离散手势的天花板 |
| **Aidoku** | GPL-3.0 | 现代 iOS 26 Liquid Glass 阅读类 App 视觉与交互参照标杆 |

---

## 六、iOS 原生组件与 Liquid Glass 可行性分析（D，含 2026-12-15 阅读页菜单新规）

### 核心前提与技术底座

1. **单 `WKWebView` 约束：** Tauri 2 在 iOS 上只有一个 `WKWebView` 挂在 `TaoSceneDelegate` 管理的根 `UIViewController` 下。
   - **因此**：原生 `UISheetPresentationController` 无法内嵌第二个 WebView 去渲染 React 组件树。
   - **但是**：任何**不需要嵌套 React DOM** 的导航壳、浮栏、按钮、菜单与系统确认框，都可以作为原生 UIKit 子视图叠加在 `WKWebView` 的 `superview` 之上（通过 Swift 插件重写 `Plugin.load(webview: WKWebView)` 获取 `webview`、`webview.superview` 与 `webview.window?.rootViewController`）。
2. **真 Liquid Glass 如何在 `WKWebView` 之上工作：**
   - 当原生 `UITabBar`、`UINavigationBar`、`UIToolbar`、`UIVisualEffectView(effect: UIGlassEffect(style: .regular))`、`UIGlassContainerEffect`、`UIButton(configuration: .glass())` 叠加在全屏延伸（edge-to-edge）的 `WKWebView` 之上时，Core Animation 的 `CABackdropLayer` 会在 **UI 进程以 120 Hz 直接采样并光学折射下方滚动的 Web 内容** —— 零 WebContent 渲染开销、自动带边缘镜面高光与按压液态透镜、自动响应系统「降低透明度」与浅/深色主题！
   - **版本兼容（`project.yml` 目标为 `iOS: 15.0`，发版 CI 使用 Xcode 26 / iOS 26 SDK）：**
     - Swift 代码用 `#if compiler(>=6.2)` + `@available(iOS 26.0, *)` 启用 `UIGlassEffect` / `UIGlassContainerEffect` / `UIButton.Configuration.glass()` / `UIScrollEdgeElementContainerInteraction` / iOS 26 浮空 `UITabBar`；
     - iOS 15–25 自动回退到 `UIBlurEffect(style: .systemChromeMaterial)` / `.systemUltraThinMaterial`；
     - **`Info.plist` 严禁设置 `UIDesignRequiresCompatibility = true`**，以自动启用 iOS 26 Liquid Glass 外观。
3. **两条严禁逾越的工程铁律：**
   - **绝不靠 JS 每帧上报坐标去驱动随滚屏移动的原生控件**：WKWebView 滚屏跑在 120 Hz UI 进程，JS `scroll` 回调 + IPC 只有 60 Hz 且滞后 1–2 帧，强行跟踪必撕裂抖动。原生叠层**只放固定锚定于安全区边缘的控件**，或在**页面静止时刻（如长按触发）上报 1 次静态坐标**。
   - **阅读页纯净阅读态零玻璃硬开关（2026-12-15 maple 更正）**：路由进入 `/reader/*` 时 JS 立即调用 `setNativeChromeMode("reader")`，Swift 立即隐藏非阅读壳层（TabBar / 书架 NavBar）；**阅读正文时（菜单隐藏）保持 100% 零玻璃纸面**；**双击正文中心唤起菜单后**，Swift 呈现阅读页原生 Liquid Glass 顶栏、底栏以及从栏上打开的原生目录、Aa、AI 与书内搜索面板（`#577`、`#578`、`#580`、`#581`），收起后立即恢复零玻璃阅读。

### 逐组件可行性与方案矩阵

| 非阅读界面组件 | 能否原生 & 真 Liquid Glass | 具体实现方案（Swift 插件 / 原生叠层 / JS 通信） | 留 Web 模仿时的效果与代价 |
| --- | --- | --- | --- |
| **1. 标签栏（`TabBar` + 搜索圆钮）** | **✅ 完全可原生（最优先、收益最大）** | Swift 在 `webview.superview` 底部叠放原生 `UITabBar`（5 个工作区：书架/单词/笔记/问答/统计，配 SF Symbols 与生词红点 `badgeValue`）+ 右侧独立 `UIButton(configuration: .glass())` 搜索圆钮（或 `UITabBarController` + `UISearchTab`），统一包裹在 `UIGlassContainerEffect` 中让相邻玻璃融合；Swift 测量高度上报 `--native-tabbar-height` 供 Web 滚到底部留白；点击时 `trigger("native-tab-select")` / `trigger("native-open-palette")` 回传 React。iOS 原生桥启用时隐藏 Web `<TabBar>`（Android/窄桌面保留 Web 版）。<br>**关键协同点（需 maple 拍板）：** 现有 `PhoneDrawer` 推页会把整个 Home（含 TabBar）右移缩成 0.92× 卡片，与顶部悬浮原生 `UITabBar` 物理分层冲突 —— 推荐二选一：**方案 1（推荐，最像苹果图书）** iOS 上点顶栏原生头像圆钮直接以 Modal/Sheet 推开设置，不再横向推走带 TabBar 的舞台；**方案 2** 保留 `PhoneDrawer` 横滑，但在抽屉启动瞬间由 Swift 用原生淡出（120 ms）隐藏原生 TabBar/NavBar，关抽屉时恢复。 | Web `.glass-bar` + `.edge-fade-bottom`：<br>• **效果**：仅高斯模糊，无光学折射、无按压透镜形变。<br>• **代价**：滚动书架每帧重采样遮罩 blur 掉帧；动效期间被迫关 blur 变实色闪跳。 |
| **2. 导航栏（Home 折叠顶栏、BookDetails / Flashcards / Settings 顶栏）** | **✅ 顶栏与浮钮可原生；页内大标题文字留 Web 滚动** | • **Home 顶栏**：保留页内可随书架自然滚走的 `<h1>` 问候语大标题；顶部固定层改用原生 `UINavigationBar` / `UIGlassContainerEffect` 承载居中折叠标题 + 右侧原生玻璃圆钮组（同步状态、`+` 导入、头像）。JS 仅在大标题滚出/滚回视口时发 **1 次**布尔消息 `setTopBarCollapsed(collapsed, title)`（零每帧 IPC），Swift 播放原生淡入与滚边过渡；彻底移除 iOS 上的 `LargeTitleBar.tsx` 全 `body` 监听与 `.edge-fade-top` 模糊。<br>• **BookDetails & FlashcardReview 顶栏**：左侧原生玻璃返回圆钮 + 居中折叠书名 + 右侧原生玻璃「…」按钮（直挂 `UIMenu`），完全取代现有 Web `<header>` 与 `GlassCircleButton`。<br>• **SettingsModal 顶栏**：可用原生返回圆钮 + 标题 + 深层 `×` 按钮（左边缘手势返回时同步淡出或由原生触发 pop）。 | Web 模仿：`.edge-fade-top` + `GlassCircleButton` + `MutationObserver`。<br>• **效果**：无 `UIScrollEdgeElementContainerInteraction` 边缘柔和折射。<br>• **代价**：顶底双层 masked blur 吃满 GPU 带宽，拖拽期间 `MutationObserver` 持续制造 GC 垃圾。 |
| **3. 工具栏（固定悬浮工具栏 vs 随滚屏内嵌条）** | **🟡 固定悬浮 ✅ 可原生；随滚屏内嵌 ❌ 留 Web 或收进顶栏 `UIMenu`** | • **固定悬浮工具栏（✅ 原生）**：`BookDetails` 底部悬浮「继续阅读/开始阅读」玻璃主胶囊（`UIButton.Configuration.prominentGlass()`）、书架「整理顺序」模式下的底部/顶部「完成」悬浮玻璃条（`UIToolbar`）。锚定安全区，无需 JS 报坐标。<br>• **随内容滚动的内嵌条（❌ 不原生叠层）**：`Home.tsx` 里位于仪表盘下方的「书架」行（`ShelfChips` 横向筛选胶囊 + 排序 + 布局切换）。因它在滚屏流内，严禁 JS 报 rect 叠原生视图。<br>• **提纯改造（推荐）**：把手机端的「排序（最近/手动）」与「视图切换（3列/2列/列表）」收进原生顶栏右侧「…」或排序图标的 **`UIMenu`**（与苹果「图书」完全一致），砍掉书架行里的丑陋 `<select>`，滚屏流里只留轻量 `ShelfChips` 与书封网格。 | 滚屏流内若强做 Web 玻璃：<br>• WebKit 不支持 SVG 折射（Bug #245510），只能普通 `backdrop-filter`，且在滚动子元素上挂 `backdrop-filter` 会严重拖垮滚屏帧率。滚屏内容块保持实色纸感表面是苹果 HIG 的正确做法。 |
| **4. 按钮（固定浮钮 / 菜单钮 vs 列表内按钮）** | **🟡 固定浮钮与菜单触发钮 ✅ 原生；卡片/表单内按钮 ❌ 留 Web** | • **原生化范围**：Home 顶栏 `+`/同步/头像圆钮、TabBar 搜索圆钮、BookDetails 返回/`…`/底部主按钮、整理完成钮 —— 全部用 `UIButton(configuration: .glass())` / `.prominentGlass()`，支持 `showsMenuAsPrimaryAction = true` 直连原生 `UIMenu`。<br>• **留 Web 范围**：书封卡片、`TodayTile`、ContinueCard 按钮、设置行内按钮/开关。 | 留 Web 按钮通过去掉滚屏卡片的 `button:active { scale: 0.96 }` 误缩与迁后触感至 commit 即可大幅改善质感，无需玻璃。 |
| **5. 弹出面板（菜单 / 操作表 / 确认框 vs 含复杂 React 树的面板）** | **🟡 纯选项/确认类 ✅ 100% 真原生；含复杂 React 表单/业务树 ❌ 留 Web** | • **原生化（零 React DOM，体验跃升最明显）：**<br>  1. **书封长按菜单**（替代手机版 `BookContextMenu`）：长按静止时 JS 上报 **1 次** rect + 封面与菜单树 JSON → Swift 弹原生 `UIContextMenuInteraction` / `UIMenu`（含「加入合集」子菜单、破坏性红色「删除」、iOS 26 Liquid Glass 与原生触感）。<br>  2. **顶部「…」菜单与简单单选器**（`BookDetails` `moreOpen`、排序/布局、无复杂自定义渲染的 `Select`）：直走原生 `UIMenu` 或原生 `UISheetPresentationController` 承载轻量原生 `UITableView` 列表。<br>  3. **简单确认框**（无复杂表单的 `ConfirmDialog` / 删除确认）：直走原生 `UIAlertController(.alert)`。<br>  4. **阅读页唤起菜单后的原生面板（2026-12-15 新增落地，`#578`/`#580`/`#581`）**：目录、Aa 排版与书内搜索改为原生 `UISheetPresentationController` + Liquid Glass，AI 面板改用原生毛玻璃底板 + 原生 Liquid Glass 浮顶栏。<br>• **留守 Web（受单 WKWebView 硬限制）：**<br>  `EditMetadataModal`、`IndexManagerModal`、`ReplaceBookDialog`、`SettingsModal` 复杂设置表单（AI 模型、同步诊断、词卡预览），以及非 iOS 平台的 `CommandPalette` 与阅读页目录/笔记/AI 抽屉。 | 留守 Web 的非阅读页弹层：<br>• **模仿方式**：Tier-2 标准 CSS `backdrop-filter: blur(24px) saturate(180%)` + `inset 0 0.5px 0` 高光模拟磨砂。<br>• **效果差距**：无光学折射畸变与边缘液态光感。<br>• **代价**：单屏同时激活的 Web blur 层必须 ≤ 2，弹层出现时需避免底层多层叠加重绘；面板开关动效改为 `runCompositorSpring` + 内容区 `scrollTop === 0` 接力下拉关闭。 |
| **6. 书架本体与封面页内容区（`BookGrid`/`BookList`/`HomeDashboard`/`BookDetails` 正文）** | **❌ 主体留 Web（壳层全原生 + 120 Hz 转场）** | 书架网格、同步进度行、生词覆盖率徽章、7 日柱状图、`CoverageSection` 图表、手动整理排序与桌面/Android 共享大量 React 业务代码，重写原生会滑向已否决的路线 (c)。将**外围全部壳层（TabBar/NavBar/浮钮/菜单）原生 Liquid Glass 化** + 清理 Web 滚屏障碍（去 masked blur、去 `MutationObserver`、去 `button:active` 误缩、去 `pointerdown` 误震）后，Web 书架本身就在 120 Hz 原生滚动车道上运行；叠加双向纯 GPU / 可选原生封面浮层转场，整体观感逼近原生 App。 | 唯一代价是无法在书架列表项上使用原生 `UIContextMenuInteraction` 预览动画（但可通过长按时 Swift 截该书封 rect 展示原生预览补齐 90% 体验）。 |

---

## 七、动效与手势工程规则（修订）

1. **跟手阶段**直接写 `style.transform`，每帧合并，严禁在拖拽中碰 React state（接受 WebContent 侧 ~60 Hz；关键高频交互由原生叠层或原生滚动拿回 120 Hz）。
2. **松手定格与点击触发动效**统一走 `runCompositorSpring`（WAAPI，仅 `transform`/`opacity`，继承松手初速度，可中断无缝接手）；严禁手写 rAF 弹簧或 CSS `linear()`。
3. **单一手势仲裁**：8 px slop、轴向锁、多指取消、单一识别器；非被动 `touchmove` 只允许静态挂在拥有手势的小边缘区域，其余全部 `passive: true` + `touch-action`；foliate iframe 内在 capture 阶段同步监听。
4. **遮罩关闭绝不提前撤除命中拦截（新增，修 v4.1.7 穿透 Bug）**：遮罩在 `click`（或 `touchend` + 短暂 click-swallow 窗口）完成前不得设为 `pointer-events: none`，严禁在 `pointerdown` 立即卸除拦截层。
5. **两档/分页交互优先交给原生滚动车道**（`overflow` + `scroll-snap` / UIKit `UIScrollView`）。
6. **禁止逐帧改 `filter`、`height`、`border-radius`、`width`/`left`**；压暗用纯 `opacity` 层，缩放与进度滑块用 `transform`。
7. **触感反馈在 commit 触发**，严禁在 `pointerdown` 触发。
8. **统一弹簧物理 Token（新增）**：收敛为单一 Token 源（对应 Apple `.smooth` / `.snappy` 参数语义），禁止新增散落字面量时长或平行计时表。
9. **阅读态零玻璃 / 菜单与非阅读原生玻璃隔离（2026-12-15 修订）**：iOS / iPadOS 非阅读页启用原生 Liquid Glass 叠层；进入 `/reader/*` 立即隐藏非阅读壳层，**阅读正文（菜单隐藏）严格保持零玻璃纸面**；阅读页仅在用户唤起菜单或从栏上打开面板（顶/底栏、目录、Aa、AI、书内搜索）时呈现 iOS 原生控件与原生玻璃，收起后立即恢复零玻璃；所有原生玻璃控件必须通过 `src-tauri/src/platform/mod.rs` 与 `src/services/platform.ts` 能力位路由（遵守 `check-platform-cfg.mjs` 与 ESLint 限制）。
10. **量化验收**：以 Xcode Instruments → Animation Hitches 为准（目标 hitch ratio `< 5 ms/s`），不靠肉眼估算。

**Pinch 缩放产品决议（maple 2026-12-14 拍板）：** 流式书（EPUB 等文本书）关闭整页双指缩放，字号统一在阅读设置调整；双指缩放仅保留给 PDF 页面与图片灯箱，采用 `transform` 实时跟手预览、松手提交真实清晰排版尺寸。

---

## 八、分步计划 Part 1：动效与手势修复（Day 2–7）

> **2026-12-16 进度摘要（`v4.2.0`）：** Day 2.2、Day 5（已转正为 iPhone 默认翻页）、Day 6 已完成；Day 2.0 / 2.1 / 3 的前端 `setPinchEnabled` 接线与 Android 平板宽屏 Aa 遮罩尾项已随 `#642` 合入；Day 4 原型在 A/B 中落选，已清理删除；Day 7 还欠 Android 端动效回归与 iPhone 真机 Instruments 基准记录。
> 所有变更限定在粗指针 / 移动端路径（`useCoarsePointer` / `useIsNarrow` / `platform.isMobile`），macOS 与 Windows 桌面端行为不受影响。标注 **`[仅真机可验]`** 的步骤必须由 maple 或真机验证环节完成（模拟器触控不走 UIKit 手势识别且无 ProMotion 120 Hz）。

| 阶段 | 状态（2026-12-16） | 具体任务 | 修改文件 | 复用组件 / API | 验收方式 | 真机依赖 |
| --- | --- | --- | --- | --- | --- | --- |
| **Day 2.0（首修 P0）** | **完成（待真机验）**（`#518`、`#576`、`#578`、`#642`） | 修复 v4.1.7 真机实测 Bug：**点按遮罩关闭抽屉/面板穿透到底层阅读页误开词卡**。将遮罩关闭从 `onPointerDown` 改为 `onClick`（或 `pointerdown` 记录起始目标 + `click` 提交 + `stopPropagation`/`preventDefault`），关闭退场动画期间保持遮罩吞噬当前手势的合成 `click` | `src/components/ui/BottomSheet.tsx`、`src/pages/Reader.tsx`（`ReaderSettingsScrim` 设置遮罩）、`tests/bottom-sheet-tap-through.test.ts` | 无新依赖（复用 DOM Pointer/Click 顺序契约） | 本地单测（模拟 `pointerdown → pointerup → click` 验证底层元素收不到 `click`）；`npx tsc --noEmit` + `npm run lint` | **`[仅真机可验]`** iPhone 真机打开阅读页目录/笔记/设置面板，点遮罩空白处关闭，连续 10 次确认绝不误开词卡 |
| **Day 2.1** | **完成（待真机验）**（`#529` Web 侧、`#532` Swift 命令、`#642` 前端调用 `setPinchEnabled`） | **Pinch 分流与顺滑化**：流式书关闭整页缩放（`index.html` / 动态 viewport 或 Day 3 Swift 禁用 `WKWebView.scrollView.pinchGestureRecognizer`）；PDF（`useReaderZoom.ts`）与 `ImageLightbox.tsx` 改为双指期间纯 `transform: scale3d()` 预览、松手一次提交真实清晰缩放 | `index.html`、`src/pages/reader/useReaderZoom.ts`、`src/components/ImageLightbox.tsx`、`public/foliate-js/paginator.js`、`tests/image-lightbox.test.ts` | 评估复用 **`@use-gesture/react`**（MIT）或精简单点/双指状态机（按最小代码原则二选一） | 本地单测覆盖双指缩放边界与提交值；`npm run check:reader-compat` | **`[仅真机可验]`** 真机双指捏合流式 EPUB 无页面缩放；双指捏合 PDF 与插图灯箱 60–120 Hz 跟手且松手重绘清晰 |
| **Day 2.2** | **已完成**（`#541`） | **Paginator 被动监听 + 清理 `*` 冻结选择器**：`paginator.js` 将 `touchmove` 切为 `passive: true` 并用 `touch-action: pan-y`（翻页模式）/ `pan-x` 声明允许轴；移除 `src/index.css` 中 `data-drawer-dragging` / `data-book-morph` 的通配符 `*` 选择器（改为精准类选择器，避免拖抽屉首帧触发全 DOM 树样式重算） | `public/foliate-js/paginator.js`、`src/index.css`、`public/foliate-js/LANTERN.md` | 仓库内置 `foliate-js`（MIT） | `npm run test:unit`、`npm run lint`、`npm run check:reader-compat` + Reader marks gate 预算检查 | **`[仅真机可验]`** 真机连续滑动书架与推抽屉首帧无掉帧，滚动模式翻章不卡手 |
| **Day 3** | **完成（待真机验）**（`#532` 插件底座；`setPinchEnabled` 前端接线随 `#642` 合入） | **iOS Swift 原生插件骨架**（详见下文 **N1**）：搭建 `src-tauri/plugins/tauri-plugin-lantern-ios/`，打通 `load(webview:)`、安全区/状态栏/Home Indicator、禁用流式书 `scrollView.pinchGestureRecognizer`、以及原生 `UIMenu` / `UIImpactFeedbackGenerator` 基础能力 | `src-tauri/plugins/tauri-plugin-lantern-ios/*`、`src-tauri/Cargo.toml`、`src-tauri/src/platform/mod.rs`、`src-tauri/capabilities/ios.json`、`src-tauri/gen/apple/project.yml`、`src/services/platform.ts` | `tauri-plugin-haptics`（已装，MIT/Apache）、参考 MIT `tauri-plugin-safe-area-insets` 与 `tauri-plugin-system-components` | `cargo check`、`npm run lint`（必过 `check-platform-cfg.mjs`）、`tests/platform-capabilities.test.ts`、iOS 编译构建通过 | **`[仅真机可验]`** Xcode 签名安装真机验证插件初始化、状态栏显隐与安全区旋转同步 |
| **Day 4** | **已落选并清理删除**（`#551` 原型；`#556` 已由 Day 5 胜出转正，`PageTurnOverlay` 及相关桥接已随 4.2.0 翻页验收后删除） | **阅读页 120 Hz 原生翻页叠层原型（实验分支，开关隔离）**：手势起始用 `WKWebView.resizableSnapshotView` 冻结当前页 + 后台捕获相邻页快照（借鉴 Readest `takeSnapshot` 思路，不拷代码），由 UIKit 手势以 120 Hz 拖动覆盖层，松手弹簧定格后切回 WebView 真正落页；**仅 iPhone，无玻璃效果** | （已清理，原为 `PageTurnOverlay.swift` 及 `useFoliateView.ts`/`paginator.js` 中 `native-overlay` 分支） | 原生 UIKit `UIView` 快照 + `UIViewPropertyAnimator`（无外部依赖） | 开关关闭时回归测试全绿；开关开启在真机跑 Instruments Animation Hitches 录得 hitch ratio | **`[仅真机可验]`** 必须在真机 ProMotion 120 Hz 下测拖页、快甩、半程取消、跨章与选词冲突 |
| **Day 5** | **已完成并转正**（`#546`、`#556` 转正为 iPhone 默认、`#566` 精简为滑动/仿真两档；待补真机 Instruments 数据） | **阅读页原生 CSS `scroll-snap` 120 Hz 分页原型（并行分支对比）**：在 `paginator.js` 试验原生水平滚动 + `scroll-snap-type: x mandatory` + `scroll-snap-stop: always`（借鉴 Readium Swift `UIScrollView` 120 Hz 分页思想），与 Day 4 对比择优保留其一 | `public/foliate-js/paginator.js`、`src/pages/reader/useFoliateView.ts` | 仓库内置 `foliate-js`（MIT）；备选评估 MIT `embla-carousel` | 单元测试 + Reader marks gate（Ranges 预算）+ 真机 Instruments A/B 对比报告 | **`[仅真机可验]`** 真机 Instruments 验证 `scroll-snap`（目标 `< 5 ms/s`） |
| **Day 6** | **已完成**（`#521`–`#526`、`#530`、`#545`、`#549`） | **中优审计缺陷全量清仓**（逐项对应下文「九、审计缺陷清单」）：① `LargeTitleBar` 缩小 `MutationObserver` 范围 + 砍 iOS 边缘 blur；② `haptics.ts` 移到 commit + 去除滚屏书封 `button:active` 误缩；③ `ProgressScrubber` 缓存 rect + 纯 `transform`；④ `.ai-ink` 去逐字 blur + AI 流式尾块增量解析；⑤ `Reader.tsx` `relocate`/`chromeOpen` 拆外部 store 止重渲染；⑥ `SettingsModal` 缓存宽度 + 静态边缘条 + 弃用 `cloneNode(true)`；⑦ 切 Tab 去 View Transition + 开书改反向 GPU `book-open-morph`；⑧ 四套动效计时收敛至单一 Token 源 | `src/components/LargeTitleBar.tsx`、`src/services/haptics.ts`、`tests/haptics.test.ts`、`src/index.css`、`src/components/ProgressScrubber.tsx`、`src/components/ai-markdown/*`、`src/pages/Reader.tsx`、`src/components/SettingsModal.tsx`、`src/components/settings/settings-stack.ts`、`src/components/route-motion.ts`、`src/utils/book-return-morph.ts`、`src/components/motion.ts` | `compositor-spring.ts`（仓内已有） | `npx tsc --noEmit`、`npm run lint`、`npm run check:design`、`npm run test:unit`、`npm run smoke:ci`（验证重渲染次数与零布局抖动） | 部分单测/smoke 本地可验；最终手感、触感时机与开书顺滑度 **`[仅真机可验]`** |
| **Day 7** | **部分完成**（`#555`、`#559`、`v4.2.0` 正在发版；还欠 Android 动效回归与真机 Instruments 基准；边缘模糊已于 `v4.2.1` 在触屏端关闭） | **Android 同步优化 + 全量真机 Instruments 回归 + 下个版本打包**：将无玻璃动效规则同步验证到 Android（Chromium rAF 无 60 Hz 锁，收益更大），在 iPhone 真机跑完整 15 项手势与 Instruments Animation Hitches 基准，确认全部 `< 5 ms/s` 后准备版本发布（发版 tag 仍须等 maple 文字确认） | `src/services/android-shell.ts`、文档更新（`docs/design/motion.md`、`docs/roadmap/mobile-motion-upgrade.md`） | — | `npm run check:docs`、CI 四端检查全绿、真机 Instruments 报告 | **`[仅真机可验]`** iPhone 真机全量 Instruments + Android 真机/模拟器回归 |

---

## 九、审计缺陷清单（修订全量版）

> 合并原 11 项未修缺陷 + 本次代码审计新确认的 5 项缺陷，按优先级与落位步骤排列（状态已按 2026-12-16 `origin/main` 核实）：

| 编号 | 优先级 | 状态（2026-12-16） | 缺陷现象与根因 | 涉及文件 | 计划落位 |
| --- | --- | --- | --- | --- | --- |
| **A-01** | **P0** | **完成（待真机验）**（`#518`、`#576`、`#578`、`#642`） | **点按遮罩关闭抽屉/面板穿透到底层阅读页误开词卡**（v4.1.7 真机已复现）：遮罩在 `onPointerDown` 即触发 `onClose()` 并置 `pointer-events-none`，后续合成 `click` 穿透到 foliate iframe | `src/components/ui/BottomSheet.tsx`、`src/pages/Reader.tsx`（`ReaderSettingsScrim`） | **Day 2.0** |
| **A-02** | **P0** | **已完成**（`#526`、`#549`、`#554`） | **`SettingsModal` 左边缘滑返在 `touchstart` 动态挂载 `{ passive: false }` `touchmove`**，iOS WebKit 对当次触摸可能忽略该监听导致滑返失灵；且 `paintSwipeBackFrame` 每帧读 `screen.offsetWidth` 触发同步布局 | `src/components/SettingsModal.tsx` | **Day 6** |
| **A-03** | **P0** | **已完成**（`#541`、`#542`、`#538`） | **`data-drawer-dragging` 与 `data-book-morph` 使用 `*` 通配符冻结规则**，激活/释放瞬间触发全 DOM 树样式重算，且强行关闭玻璃 blur 导致视觉闪跳 | `src/index.css`（L2685–2729） | **Day 2.2 + N2/N4** |
| **A-04** | **P1** | **已完成**（`#522`、`#538`） | **`LargeTitleBar` 监听整个 `document.body` 子树的 `style`/`hidden` 变更**，任何 60/120 Hz 拖拽帧都会制造 `MutationRecord`；且叠加 `.edge-fade-top` 遮罩模糊 | `src/components/LargeTitleBar.tsx`、`src/index.css` | **Day 6 + N4** |
| **A-05** | **P1** | **已完成**（iOS `#522`/`#538`/`#542`；Android 随 `v4.2.1`：`pointer: coarse` 下移除 `.edge-fade-*::before` blur，只留渐变） | **多层遮罩 `backdrop-filter: blur` 覆在滚动书架上**（`.edge-fade-top`、`.edge-fade-bottom`、Web `TabBar`），滚屏每帧重算模糊拖帧 | `src/index.css`（L733–785）、`src/components/TabBar.tsx` | **Day 6 + N2/N4 + Day 7** |
| **A-06** | **P1** | **已完成**（`#521`） | **触感在 `pointerdown` 触发**，刚碰书封准备滚屏手机就误震 | `src/services/haptics.ts`、`tests/haptics.test.ts` | **Day 6** |
| **A-07** | **P1** | **已完成**（`#521`） | **全局 `:where(button, ...):active { scale: 0.96 }`** 导致手指落在书封准备滚动书架时书封立刻误缩 | `src/index.css`（L2214）、`src/components/BookGrid.tsx`、`src/components/BookList.tsx` | **Day 6** |
| **A-08** | **P1** | **已完成**（`#525`、`#555`、`#573`） | **开书转场仍走 View Transitions**（仅 iOS 18+，且 `waitForRouteCommit()` 最多冻屏 **400 ms**）；切 Tab 也每次跑 View Transition 造成整页快照顿挫 | `src/components/route-motion.ts`、`src/utils/book-open-morph.ts`、`NativeBookTransitionOverlay.swift` | **Day 6 + N7** |
| **A-09** | **P1** | **已完成**（`#530`、`#577`） | **阅读页翻页重渲染风暴**：`relocate` 每翻一页触发 6–7 次 `setState`，`chromeOpen` 开关触发整棵 `<Reader>` 重渲染 | `src/pages/Reader.tsx`、`src/pages/reader/reader-live-store.ts`、`src/pages/reader/useProgressReadout.ts` | **Day 6** |
| **A-10** | **P1** | **已完成**（`#536`） | **`BottomSheet` 仅顶部细 grabber 支持拖拽**，无法在内容区 `scrollTop === 0` 时无缝下拉关闭；且开关用 `cubic-bezier`（210/140 ms）与松手弹簧 `ω = 28` 手感割裂 | `src/components/ui/BottomSheet.tsx`、`src/components/ui/bottom-sheet-drag.ts` | **N6** |
| **A-11** | **P1** | **部分完成**（iOS/iPadOS 已在 `#540`/`#548` 全量原生化；Android 窄屏保持 Web 回退） | **手机端交互控件仍为桌面 Web 形态**：书架排序用原生 `<select>`、书封长按为 HTML 浮层、BookDetails「…」与简单单选弹 HTML 列表 | `src/pages/Home.tsx`、`src/components/BookContextMenu.tsx`、`src/pages/BookDetails.tsx`、`src/components/ui/Select.tsx` | **N3 + N5** |
| **A-12** | **P2** | **已完成**（`#524`、`#577`） | **`ProgressScrubber` 每帧拖拽调 `getBoundingClientRect()` + `setDragFraction`** 并动画 `width`/`left`/`height` | `src/components/ProgressScrubber.tsx`、`src/components/progress-scrubber-paint.ts` | **Day 6** |
| **A-13** | **P2** | **已完成**（`#523`） | **`.ai-ink` 逐字动画 `filter: blur`**，AI 流式输出每帧重解析整段 Markdown 并触发 3 次布局读取 | `src/index.css`（L2060–2076）、`src/components/ai-markdown/stream-blocks.ts` | **Day 6** |
| **A-14** | **P2** | **已完成**（`#526`、`#549`） | **`SettingsModal` push 时 `takeSnapshot` 深拷贝整棵 DOM（`cloneNode(true)`）**，页面复杂时首帧卡顿 | `src/components/settings/settings-stack.ts`、`src/components/SettingsModal.tsx` | **Day 6 + N8** |
| **A-15** | **P2** | **已完成**（`#545`；`docs/design/motion.md` 已记录） | **四套动效计时体系并存**（CSS `--motion-*`/`--spring-*`、`COMPOSITOR_TIMING`、`PHONE_SPRING_OMEGA`、`DRAWER_SPRING_OMEGA` + CSS 字面量） | `src/index.css`、`src/components/motion.ts`、`src/components/phone-swipe-engine.ts`、`src/components/phone-drawer-motion.ts` | **Day 6** |
| **A-16** | **P2** | **已完成**（`#542` 采用方案 2：抽屉拖拽 120 Hz 淡出原生 TabBar/NavBar） | **`PhoneDrawer` 横向推页与未来原生悬浮 `UITabBar` 分层冲突**（原生 TabBar 独立于 Web 舞台，推页时会错位） | `src/components/PhoneDrawer.tsx`、`NativeTabBarModule.swift` | **N2** |

**已经做对、勿返工的部分：** 拖拽跟手已直写 inline `style`；手势数学核心已有单测覆盖；关书飞回（`book-return-morph.ts`）已是纯 GPU WAAPI；封面已采用懒加载缩略图；`compositor-spring.ts` 已落地无 rAF 合成器弹簧。

---

## 十、分步计划 Part 2：iOS 原生组件与 Liquid Glass（N1–N7 及追加交付项）

> **玻璃边界规则（2026-12-15 maple 更正）：** iOS / iPadOS 非阅读界面（书架、书籍封面/详情页、学习/笔记/问答/统计、设置顶栏与菜单）全面采用原生 Liquid Glass；进入 `/reader/*` 后，**阅读正文时（菜单隐藏）严格保持零玻璃纸面**，**菜单唤起后**顶栏、底栏与从栏上打开的面板（目录、Aa、AI、书内搜索）在 iPhone / iPad 均采用 iOS 原生控件与原生玻璃（`#577`、`#578`、`#580`、`#581`），收起后立即恢复零玻璃；macOS / Windows / Android 走既有 Web 路径不受影响。
> **2026-12-16 进度摘要（`v4.2.0`）：** N1–N7 已全部合入主干（N1 的 `setPinchEnabled` 前端接线随 `#642` 合入），并额外交付了原生搜索（M2 N7 `#547`）、原生设置顶栏（M2 N8 `#549`）、iPadOS 26 顶部悬浮标签栏（M2 N9 `#550`）与阅读页原生菜单/面板（`#577`、`#578`、`#580`、`#581`）。

### N1. 原生 iOS 插件骨架、能力路由与模式硬隔离 — **完成（`#532`；前端接通 `setPinchEnabled` 随 `#642` 合入）**
- **做什么：** 在仓内新建本地 Tauri 2 移动插件 `tauri-plugin-lantern-ios`，通过 `Plugin.load(webview: WKWebView)` 接管 iOS 壳层容器，提供：① `setChromeMode(mode: "home" | "details" | "flashcards" | "settings" | "reader")`（`reader` 强制隐藏全部原生叠层）；② 安全区与原生栏占位 inset 实时事件回推（写入 `--native-top-inset` / `--native-bottom-inset`）；③ `UIGlassEffect` / `UIBlurEffect` / 「降低透明度」三档自动适配工具类；④ 可选开关禁用流式书 `WKWebView.scrollView.pinchGestureRecognizer`。
- **改哪些文件：**
  - 新增 `src-tauri/plugins/tauri-plugin-lantern-ios/`（`Cargo.toml`、`src/lib.rs`、`src/mobile.rs`、`src/desktop.rs`、`ios/Package.swift`、`ios/Sources/LanternIOSPlugin.swift`、`ios/Sources/GlassSurface.swift`）
  - `src-tauri/Cargo.toml`（仅 `cfg(target_os = "ios")` 引入）
  - `src-tauri/src/platform/mod.rs`（`register_plugins` 注册，遵守 `check-platform-cfg.mjs`）
  - `src-tauri/capabilities/mobile.json`（添加 `lantern-ios:*` 权限）
  - `src-tauri/gen/apple/project.yml`（确认不设 `UIDesignRequiresCompatibility = true`，核对 Xcode 26 SPM 链接）
  - `src/services/platform.ts`（新增 `hasNativeChrome` 能力位，仅 iOS 为 `true`）与 `tests/platform-capabilities.test.ts`
  - 新增 `src/services/native-ios-chrome.ts`（前端统一封装，非 iOS 全量 no-op）
- **用哪个组件 / API：** Tauri v2 Swift `Plugin`（`load(webview:)`）、iOS 26 `UIGlassEffect` / `UIGlassContainerEffect`（`#if compiler(>=6.2)` + `@available(iOS 26.0, *)`，iOS 15–25 回退 `UIBlurEffect(.systemChromeMaterial)`）；参考 MIT `tauri-plugin-liquid-glass` 与 `tauri-plugin-safe-area-insets`（署名）。
- **怎么验收：** 桌面/Android/iOS `cargo check` 通过；`npm run lint`（含 `check-platform-cfg.mjs`）与 `tests/platform-capabilities.test.ts` 全绿；`tauri ios build` 在 Xcode 26 编通且能动态切换模式。
- **是否仅真机可验：** 编译与能力路由单测本地/CI 可验；安全区旋转同步、真实 iOS 26 玻璃渲染与「降低透明度」回退 **`[仅真机可验]`**。

### N2. 原生 Liquid Glass 底部标签栏（TabBar）与独立搜索圆钮 — **已完成（`#542`）**
- **做什么：** 在 iOS 非阅读主页用原生 `UITabBar`（5 个 Tab：书架/单词/笔记/问答/统计 + SF Symbols + 生词待复习红点 `badgeValue`）+ 右侧独立 `UIButton(configuration: .glass())` 搜索圆钮（共置 `UIGlassContainerEffect` 融合渲染）替代 Web `<TabBar>`；开启全屏延伸滚屏让书封从玻璃下方真实折射滑过；彻底移除 iOS 上的 `.edge-fade-bottom` 遮罩模糊。
  - **前置产品拍板（依赖 maple 确认）：** `PhoneDrawer` 与原生 `UITabBar` 协同二选一 —— 推荐 iOS 上点击顶栏头像圆钮直接开设置页（贴近苹果「图书」），或保留 `PhoneDrawer` 并在推开时淡出原生 TabBar/NavBar。
- **改哪些文件：**
  - `src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeTabBarController.swift`
  - `src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/LanternIOSPlugin.swift`
  - `src/services/native-ios-chrome.ts`
  - `src/components/TabBar.tsx`（`platform.hasNativeChrome` 时仅向原生桥同步状态与 `--tabbar-clearance`，不渲染 Web DOM 栏）
  - `src/pages/Home.tsx`（监听 `native-tab-select` / `native-open-palette` 事件，进入 `/reader/*` 或打开全屏弹窗时通知隐藏原生栏）
  - `src/components/PhoneDrawer.tsx`（按拍板方案协同原生栏显隐）
- **用哪个组件 / API：** 参考/抽取 MIT **`sosweetham/tauri-plugin-system-components`** 的 iOS `UITabBar` + `UIGlassContainerEffect` 叠层与事件回传实现（须保留 MIT 署名）；iOS 26 原生 `UITabBar` + `UIButton(configuration: .glass())` + `UIScrollEdgeElementContainerInteraction`。
- **怎么验收：** Web 端单测验证 `hasNativeChrome=false` 时 Android/桌面仍渲染原 `<TabBar>`、`hasNativeChrome=true` 时事件正确切换 `<Activity>` 且不触发 View Transition；进入 `/reader/*` 确认原生 TabBar 立即消失。
- **是否仅真机可验：** 真实 Liquid Glass 折射、触控液态放大镜、滚屏 120 Hz 帧率与横竖屏旋转 **`[仅真机可验]`**。

### N3. 原生上下文菜单（`UIMenu`）、简单操作表与系统确认框 — **已完成（`#540`、`#548`）**
- **做什么：** 将纯选项/确认类弹层全面原生化（零 React DOM 依赖）：
  1. **书封长按菜单**：长按书封时 JS 上报 1 次静态 rect + 书名/菜单项树（含「加入合集」子菜单、破坏性红色「删除」）→ Swift 弹出原生 `UIContextMenuInteraction` / `UIMenu`；
  2. **书架排序与视图切换**：将 `Home.tsx` 的手机端 `<select>` 与布局循环钮收进顶栏原生 `UIMenu`；
  3. **`BookDetails`「…」操作菜单 & 简单 `Select` / `ConfirmDialog`**：改用原生 `UIMenu` / `UIAlertController(.alert / .actionSheet)`。
- **改哪些文件：**
  - `src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeMenuBridge.swift`
  - `src/services/native-ios-chrome.ts`
  - `src/components/BookGrid.tsx`、`src/components/BookList.tsx`、`src/components/BookContextMenu.tsx`
  - `src/pages/Home.tsx`（手机端移除 `<select>` 改为同步菜单项给原生顶栏）
  - `src/pages/BookDetails.tsx`（`hasNativeChrome` 时取消 `moreOpen` Web BottomSheet，直连顶栏原生 `UIMenu`）
  - `src/components/ui/Select.tsx`、`src/components/settings/ConfirmDialog.tsx`
- **用哪个组件 / API：** 原生 UIKit `UIContextMenuInteraction`、`UIMenu`（含 `.displayInline` / `.destructive` / 子菜单）、`UIAlertController`、`UISelectionFeedbackGenerator` / `UIImpactFeedbackGenerator`。
- **怎么验收：** 单元测试验证菜单 JSON 协议与回调分派（含删除、改状态、加入/移出合集、切排序/列数）；Android/桌面回退原组件不退化。
- **是否仅真机可验：** 原生长按弹起动画、Liquid Glass 菜单外观、子菜单展开与触感 **`[仅真机可验]`**。

### N4. 原生顶部导航栏、滚动边缘融合与固定玻璃浮钮 — **已完成（`#538`、`#548`、`#549`）**
- **做什么：** 在 Home、BookDetails、FlashcardReview、SettingsModal 顶部部署原生 Liquid Glass 导航栏与固定操作圆钮：
  - **Home**：页内大标题文字留 Web 随滚屏滚动，越过阈值时 JS 发 **1 次** `setTopBarCollapsed(true, title)`，由 Swift 原生显示居中紧凑标题与右侧原生玻璃圆钮组（同步状态、`+` 导入、排序/视图 `UIMenu`、头像）；iOS 端停用 `LargeTitleBar.tsx` 模糊层与 Web `GlassCircleButton`。
  - **BookDetails / FlashcardReview**：左上原生返回圆钮、居中折叠书名、右上原生「…」`UIMenu` 圆钮，全量替代 Web `<header>`。
- **改哪些文件：**
  - `src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeNavBarBridge.swift`
  - `src/services/native-ios-chrome.ts`
  - `src/components/LargeTitleBar.tsx`（`hasNativeChrome` 时仅用 `IntersectionObserver` 通知原生折叠状态，不渲染 Web 遮罩）
  - `src/pages/home/HomeDashboard.tsx`（iOS 隐藏 Web 版 `+`/同步/头像 `GlassCircleButton`）
  - `src/pages/BookDetails.tsx`、`src/pages/FlashcardReview.tsx`
- **用哪个组件 / API：** 原生 `UINavigationBar` / `UIGlassContainerEffect` + `UIButton(configuration: .glass())` + `UIScrollEdgeElementContainerInteraction`（自动动态滚边模糊，彻底干掉 Web `.edge-fade-top`）。
- **怎么验收：** 检查滚动大列表时无每帧 IPC（仅越过阈值发 1 次事件）；验证浅色/深色/同步旋转状态图标同步正确；进入 `/reader/*` 顶栏彻底隐藏。
- **是否仅真机可验：** 顶栏滚边玻璃折射融合、刘海/灵动岛安全区贴合与横屏适配 **`[仅真机可验]`**。

### N5. 固定底部悬浮工具栏（BookDetails 阅读主按钮与书架整理浮栏） — **已完成（`#548`）**
- **做什么：** 将非阅读页中**固定锚定于底部安全区**的操作条改用原生 Liquid Glass：
  - `BookDetails` 底部悬浮「继续阅读 / 开始阅读」主按钮改用原生 `UIButton(configuration: .prominentGlass())` 胶囊；
  - `Home` 进入书架「整理顺序」模式时，底部弹出原生 `UIToolbar` / 玻璃「完成」胶囊（同时临时隐藏原生 TabBar）。
- **改哪些文件：**
  - `src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeToolbarBridge.swift`
  - `src/services/native-ios-chrome.ts`
  - `src/pages/BookDetails.tsx`、`src/pages/Home.tsx`
- **用哪个组件 / API：** `UIButton.Configuration.prominentGlass()` / `UIToolbar` / `UIGlassEffect`。
- **怎么验收：** 切换书籍状态（未开始/阅读中/已读完）验证按钮文案同步；整理模式开关验证 TabBar ↔ 完成浮栏互斥切换无重叠。
- **是否仅真机可验：** 玻璃主按钮触控反馈与键盘/安全区避让 **`[仅真机可验]`**。

### N6. 留守 Web 的复杂弹出面板动效与磨砂打磨 — **已完成（`#536`）**
- **做什么：** 对于因单 `WKWebView` 限制必须留在 Web 的 React 面板（`EditMetadataModal`、`SettingsModal` 表单，以及非 iOS 的 `CommandPalette` 与阅读页目录/笔记/AI `BottomSheet`）：
  1. 为 `BottomSheet` 加入内容区 `scrollTop === 0` 接力下拉关闭（按 MIT 署名借鉴 `react-modal-sheet` 逻辑）；
  2. 将 `BottomSheet` 进/退场统一迁到 `runCompositorSpring`，消除与松手弹簧的割裂感；
  3. 非阅读页 Web 浮层收敛为 Tier-2 轻量 `backdrop-filter: blur(24px) saturate(180%)` + 静态高光描边，确保同屏 Web blur ≤ 2 层（阅读页正文隐藏菜单时保持纯净无玻璃，iOS 唤起菜单后的目录/Aa/AI/搜索面板已由 `#578`/`#580`/`#581` 改用原生玻璃）。
- **改哪些文件：**
  - `src/components/ui/BottomSheet.tsx`、`src/components/ui/bottom-sheet-drag.ts`
  - `src/components/command-palette/CommandPalette.tsx`
  - `src/index.css`、`tests/bottom-sheet.test.ts`
- **用哪个组件 / API：** 仓内 `compositor-spring.ts` + 按 MIT 署名抽取 **`Temzasse/react-modal-sheet`** 的滚动接力手势思路。
- **怎么验收：** 本地单测覆盖「列表未滚到顶先滚列表、滚到顶无缝下拉关闭、快甩落档、关闭不穿透」；`npm run check:design`、`npm run smoke:ci` 通过。
- **是否仅真机可验：** 真实手指在长列表内由滚动平滑过渡到下拉关面板的手感 **`[仅真机可验]`**。

### N7. 书架 ↔ 阅读页 120 Hz 双向封面转场 — **已完成（阶段 A `#525`/`#555`；阶段 B `#573`）**
- **做什么：**
  - **阶段 A（必做，Day 6 衔接）：** 将 `book-return-morph.ts` 泛化为双向纯 GPU WAAPI 封面飞入/飞回（新增 `book-open-morph.ts`），彻底干掉开书时 View Transitions 最长 400 ms 的 `waitForRouteCommit()` 冻屏。
  - **阶段 B（进阶，视阶段 A 真机手感决定）：** 在 `tauri-plugin-lantern-ios` 中新增可选的原生封面浮层转场（点击书封时 JS 上报 1 次静态封面 rect 与封面本地路径，Swift 用原生 `UIImageView` + `UIView.animate(.spring(duration: 0.42, bounce: 0.0))` 在 120 Hz UI 进程平滑展开封面，下方 WebView 并行挂载 `<Reader>` 并在首帧就绪后淡出原生层），实现接近苹果「图书」`UIViewController.Transition.zoom` 的零卡顿开书体验。
- **改哪些文件：**
  - 阶段 A：`src/utils/book-return-morph.ts`、`src/utils/book-transition.ts`、`src/components/route-motion.ts`、`src/App.tsx`、`src/pages/home/HomeDashboard.tsx`、`src/components/BookGrid.tsx`、`tests/book-return-morph.test.ts`
  - 阶段 B（可选）：`src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeCoverMorphOverlay.swift`、`src/services/native-ios-chrome.ts`
- **用哪个组件 / API：** WAAPI 纯 GPU 合成器（阶段 A）；UIKit `UIImageView` + SwiftUI/UIKit `.spring(duration:bounce:)`（阶段 B）。
- **怎么验收：** 单测验证封面 rect 计算、降级居中缩放、原位隐藏防重影；真机测试从首页继续阅读卡、2 列/3 列网格、列表与 `BookDetails` 开书及返回全路径，确认无白闪、无 400 ms 冻屏、无阅读页残留玻璃。
- **是否仅真机可验：** 开书零冻屏观感与 120 Hz Instruments 帧率测量 **`[仅真机可验]`**。

### 超出原计划已同步交付的原生化扩展（`v4.2.0`）
- **M2 N7 原生 `UISearchTab` 四分组搜索（`#547`）**：`NativeSearchResultsModule.swift` + `useCommandPaletteEngine.ts` + `search-tab.ts`，在 iPhone/iPad 原生 `UISearchTab` 承载生词/书籍/笔记/快捷命令四分组搜索。
- **M2 N8 原生玻璃设置顶栏（`#549`）**：`NativeSettingsNavBarModule.swift` + `settings-nav-bar.ts`，实现 120 Hz 标题交叉淡变并彻底移除设置栈最后残留的 `cloneNode`。
- **M2 N9 iPadOS 26 顶部悬浮原生标签栏（`#550`）**：`NativeIPadChromeModule.swift` + `ipad-chrome.ts` + `NavRail.tsx` 无头化重构，宽屏居中悬浮 Liquid Glass 标签栏与右上辅助胶囊。
- **阅读页原生菜单、底栏与面板（`#577`、`#578`、`#580`、`#581`，按 2026-12-15 maple 新规）**：阅读正文隐藏菜单时保持零玻璃；唤起菜单后顶栏/底栏（`NativeReaderChromeModule.swift`）、目录/Aa/AI 面板（`NativeReaderPanelsModule.swift`）及书内搜索（`NativeReaderSearchModule.swift`）均使用 iOS 原生控件与原生 Liquid Glass。

---

## 十一、执行里程碑状态汇总（2026-12-16）

1. **里程碑 M1（纯 Web 止血与根基清仓：Day 2 + Day 6）— 基本完成（`v4.2.0`）**：已合入 `#518`、`#521`–`#526`、`#529`–`#530`、`#541`、`#545`、`#554`、`#576`；前端接通 `setPinchEnabled` 与 Android 平板宽屏 Aa 遮罩两处收口已随 `#642` 合入。
2. **里程碑 M2（iOS/iPadOS 原生壳层 + Liquid Glass + 阅读页原生菜单/面板：N1–N9 + `#577`/`#578`/`#580`/`#581`）— 已合入（`v4.2.0`）**：全部原生模块均已合入主干并纳入正在构建发版的 `v4.2.0`，待真机实测验收。
3. **里程碑 M3（阅读页 120 Hz 翻页对决 + 120 Hz 原生开/关书 + Android/Instruments 收官：Day 4 vs Day 5 → N7B → Day 7）— 主体完成，待收官**：Day 5 `scroll-snap` 已转正（`#556`、`#566`），Day 4 落选 `PageTurnOverlay` 原型已清理删除，N7B 原生 120 Hz 开/关书已合入（`#573`）；剩余待办为 Android 端动效回归，以及 iPhone 真机 Instruments Animation Hitches 基准验收。
