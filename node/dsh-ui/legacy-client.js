window.__ModuleLoader__.load({
	id: "@550w/dsh-moss-team",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;
		// 平台 seed（随宿主 GUI 一起提供，不是 npm 依赖）；取不到时相关菜单项退回自渲染。
		let uiPrimitives = null;
		try {
			uiPrimitives = require("@deepseek-ai/dsh-client-ui-primitives") ?? null;
		} catch {
			uiPrimitives = null;
		}

		const ENDPOINT = "/tasks-summary";
		const LIST_ENDPOINT = "/tasks-list";
		const DETAIL_ENDPOINT = "/tasks-detail";
		const ATTACHMENT_ENDPOINT = "/tasks-attachment";
		const ATTACHMENT_VIEW_ENDPOINT = "/tasks-attachment-view";
		const SET_ENDPOINT = "/tasks/set";
		const RESET_STATE_ENDPOINT = "/session-reset/state";
		const RESET_DRYRUN_ENDPOINT = "/session-reset/preview";
		const RESET_ENDPOINT = "/session/reset";
		const RESET_SLOT_ID = "moss-team.session-reset";
		const RESET_CONFIRM = "reset";
		const KIND = "moss-tasks";
		// S5（m0.60.32.6）：状态机换成三态 todo / inprocess / completed；`block` 不再是状态，而是正交标记。
		// 历史数据里还留着旧七态，读取侧做一次**展示层映射**（写入侧由 S3/S4 负责），不静默丢信息：旧名仍在 title 里给出。
		const STATUS_LABELS = {
			todo: "待办",
			inprocess: "进行中",
			completed: "已完成"
		};
		/** 状态色的三种色族：色相取自宿主状态 token（待办=警示琥珀 / 进行中=业务蓝 / 已完成=成功绿）。
		 *  `var(..., 回退)` 里的回退只在宿主缺这个 token 时生效 —— 缺了 `color-mix` 会让整条声明失效、
		 *  底色变透明，那种「看不见」比「颜色不对」更难查。 */
		const STATUS_FAMILY = Object.freeze({
			todo: "var(--dsw-alias-state-warn-primary, #f59e0b)",
			inprocess: "var(--dsw-alias-state-business-primary, #4176e6)",
			completed: "var(--dsw-alias-state-success-primary, #22c55e)"
		});
		/** 前景：状态色往正文色混 —— 纯 `-primary` 在浅底上偏亮（绿 2.2:1），混到 50% 两套主题都过 4.5:1。 */
		const statusFgOf = (token) => `color-mix(in srgb, ${token} 50%, var(--dsw-alias-label-primary, #1a1a2e))`;
		/** 底色：状态色往面板底色混 18% —— 两套主题下与行底的对比都在 1.15:1 以上，成块又不刺眼。 */
		const statusBgOf = (token) => `color-mix(in srgb, ${token} 18%, var(--dsw-alias-bg-layer-2, #fff))`;
		const STATUS_TONE = Object.freeze({
			todo: Object.freeze({ fg: statusFgOf(STATUS_FAMILY.todo), bg: statusBgOf(STATUS_FAMILY.todo) }),
			inprocess: Object.freeze({ fg: statusFgOf(STATUS_FAMILY.inprocess), bg: statusBgOf(STATUS_FAMILY.inprocess) }),
			completed: Object.freeze({ fg: statusFgOf(STATUS_FAMILY.completed), bg: statusBgOf(STATUS_FAMILY.completed) })
		});
		const STATUS_ERROR_FAMILY = "var(--dsw-alias-state-error-primary, #c0392b)";
		/** 状态列徽标的最小宽度（m0.63.399）：按最宽的一条「三字 + ⓘ」算 ——
		 *  三个 CJK 字（`3em`，随徽标字号走）+ 图标槽（gap 4px + 图标 12px + 左右内边距 16px = 32px）。
		 *  带 ⓘ 与不带 ⓘ 的徽标因此等宽，文字在徽标内居中（`styles.badge` 的 inline-flex 居中）。
		 *  只挂在非受阻的列表状态徽标上：受阻图标（状态格只画图标）/ 等待 / 排队 / 抽屉里的状态 chip 都不带它。 */
		// m0.99.1：状态列不再画 reason ⓘ，图标槽（32px）一并收掉；余量留给两位数的「5/7」进度。
		const STATUS_BADGE_MIN_WIDTH = "calc(3em + 12px)";
		const HERO_GRID_MIN_WIDTH = 700;
		/** 旧七态 → 三态的展示映射（只影响显示；真正的状态迁移由后端 S3/S4 做）。 */
		const LEGACY_STATUS_MAP = { doing: "inprocess", review: "inprocess", blocked: "todo", done: "completed", verified: "completed", archived: "completed" };
		/** 「阻滞」与「排队」是两回事（新模型最关键的语义分野）：
		 *  · 受阻 = 人主动挡（node.block === true）；
		 *  · 排队 = 依赖没到（dependsOn 里还有未收口的），纯派生不落盘。
		 *  两者视觉上必须能区分：受阻用红调、排队用蓝调 + 不同字形。 */
		const BLOCK_TONE = { fg: "#8c2f1e", bg: "#fdecea", label: "受阻" };
		/** 「等用户拍板」单独一档色（黄）：以前人形跟着 BLOCK_TONE 一起红，同一个红承担两个含义就没信息量了。
		 *  判据是执行者槽位（`executor.who === "user"`），不看 `waitFor`。
		 *  `fg #a16207`（yellow-700）：白底 4.92:1、深色底（#1e1e1e）3.39:1，两套主题都过图标 3:1；
		 *  `bg #fefce8`（yellow-50）：chip 里 13px 文字压在淡黄底上 4.76:1，过文字 4.5:1 门槛。
		 *  四档色阶互不撞：红=受阻、黄=等人、紫=待验收、绿=已验收。 */
		const USER_TONE = Object.freeze({ fg: "#a16207", bg: "#fefce8", label: "待用户决策" });
		const QUEUED_TONE = { fg: "#1f4f8b", bg: "#e8f0fb", label: "排队", mark: "⋯" };
		/** 收件箱的配色：白色信封。收件箱是归类不是状态，不占语义色位。
		 *  `fg #ffffff` 落在深色主题的行底上直接可见；浅色主题纯白信封压在浅色行底上看不见，
		 *  所以 `bg #475569`（slate-600，白字压上面 7.58:1）只作浅色主题的衬底 ——
		 *  由 `MAILBOX_MARK_CSS` 的 `body[data-ds-dark-theme]` 条件规则在深色主题下改成透明。 */
		const MAILBOX_TONE = Object.freeze({ fg: "#ffffff", bg: "#475569" });
		/** 收件箱徽标的主题条件底色（列表标题前与抽屉「收件箱」chip 共用，都带 `data-moss-mailbox-mark`）：
		 *  非深色主题保留深色衬底保证白信封可见，深色主题透明（无背景的纯白信封直接落在深色行底上）。
		 *  写在注入样式表里而不是内联样式：内联样式的优先级压不过这条主题条件规则。 */
		const MAILBOX_MARK_CSS = `[data-moss-mailbox-mark]{background:${MAILBOX_TONE.bg}}body[data-ds-dark-theme] [data-moss-mailbox-mark]{background:transparent}`;

	/** moss-team 共享图标前景：紫色主题（浅 violet-600 #7C3AED / 暗 violet-400 #A78BFA），背景保持透明。 */
	const MOSS_GLYPH_LIGHT = "#7C3AED";
	const MOSS_GLYPH_DARK = "#A78BFA";
		const MOSS_GLYPH_FILL = `light-dark(${MOSS_GLYPH_LIGHT}, ${MOSS_GLYPH_DARK})`;
		const MOSS_GLYPH_PATH_D = "M37.009 24.9146 C37.009 24.2557 37.5431 23.7217 38.2019 23.7217 H49.9385 C50.5974 23.7217 51.1315 24.2557 51.1315 24.9146 V32.2003 C51.1315 32.8043 51.621 33.2938 52.225 33.2938 H61.8469 C62.4757 33.2938 62.9855 33.8037 62.9855 34.4325 V41.7576 C62.9855 41.9965 62.8769 42.2225 62.6903 42.3717 L51.0601 51.6708 C50.7279 51.9364 50.5998 52.3828 50.7405 52.7841 C50.8812 53.1854 51.2601 53.454 51.6853 53.454 H61.8378 C62.4717 53.454 62.9855 53.9679 62.9855 54.6017 V61.7738 C62.9855 62.0081 62.8786 62.2295 62.6952 62.3752 L45.4652 76.0649 C45.2941 76.2008 45.0821 76.2747 44.8636 76.2747 H38.1875 C37.5366 76.2747 37.009 75.7471 37.009 75.0963 V67.82 C37.009 67.5742 37.1202 67.3416 37.3114 67.1872 L48.8144 57.8985 C49.1406 57.6351 49.2653 57.1947 49.1256 56.7994 C48.986 56.4042 48.6123 56.1399 48.193 56.1399 H38.2417 C37.5609 56.1399 37.009 55.588 37.009 54.9072 V47.8015 C37.009 47.5588 37.1199 47.3294 37.31 47.1786 L47.5558 39.0479 C47.9359 38.7463 48.0836 38.2371 47.9239 37.7788 C47.7641 37.3206 47.3319 37.0136 46.8466 37.0136 H41.7536 C39.1332 37.0136 37.009 34.8894 37.009 32.269 Z";
		const MOSS_SESSION_ICON_CSS = `[data-moss-session-icon="moss-team"] .moss-session-glyph-base{fill:${MOSS_GLYPH_LIGHT};fill:${MOSS_GLYPH_FILL}}body[data-ds-dark-theme] [data-moss-session-icon="moss-team"] .moss-session-glyph-base{fill:${MOSS_GLYPH_DARK}}html[data-moss-session-bridge="active"] [data-moss-session-icon-source="slot"]{display:none!important}`;
		const MOSS_GLYPH_CSS = `[data-moss-glyph] path{fill:${MOSS_GLYPH_LIGHT};fill:${MOSS_GLYPH_FILL}}body[data-ds-dark-theme] [data-moss-glyph] path{fill:${MOSS_GLYPH_DARK}}`;
		const MOSS_TEAM_WORDMARK_TEXT = "TEAM";
		const MOSS_TEAM_WORDMARK_LABELS = Object.freeze({ normal: "TEAM", commander: "COMMANDER", hero: "HERO" });
		const MOSS_TEAM_WORDMARK_SOLID_LIGHT = "#4C1D95";
		const MOSS_TEAM_WORDMARK_SOLID_DARK = "#C4B5FD";
		const MOSS_TEAM_WORDMARK_GRADIENT_LIGHT = "linear-gradient(118deg,#4C1D95 0%,#5B21B6 26%,#6D28D9 56%,#7C3AED 100%)";
		const MOSS_TEAM_WORDMARK_GRADIENT_LIGHT_HOVER = "linear-gradient(118deg,#3B0764 0%,#4C1D95 30%,#5B21B6 65%,#6D28D9 100%)";
		const MOSS_TEAM_WORDMARK_GRADIENT_DARK = "linear-gradient(118deg,#A78BFA 0%,#C4B5FD 48%,#DDD6FE 100%)";
		const MOSS_TEAM_WORDMARK_GRADIENT_DARK_HOVER = "linear-gradient(118deg,#C4B5FD 0%,#DDD6FE 50%,#F5F3FF 100%)";
		const MOSS_TEAM_WORDMARK_INK_SELECTOR = '[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]';
		const MOSS_TEAM_WORDMARK_HOVER_SELECTOR = `[data-moss-team-row="moss-team"]:hover>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]`;
		const MOSS_TEAM_WORDMARK_SELECTED_SELECTOR = `[data-moss-team-row="moss-team"][aria-selected="true"]>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]`;
		const MOSS_TEAM_WORDMARK_CSS = `html[data-moss-session-bridge="active"] [data-row-key^="session:"][data-moss-team-row="moss-team"]>[data-moss-team-title="moss-team"]{flex:0 1 auto!important;margin-right:0!important}[data-moss-team-wordmark-mode="bridge"]{display:inline-flex;align-items:center;justify-content:flex-start;flex:1 0 auto;min-width:0;height:20px;margin:0;padding:0 6px 0 5px;box-sizing:border-box;overflow:visible;pointer-events:none;user-select:none;-webkit-user-select:none;cursor:inherit}${MOSS_TEAM_WORDMARK_INK_SELECTOR}{display:inline-block;flex:none;padding-top:.5px;font-family:"Bahnschrift","Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;font-size:14px;font-weight:700;font-stretch:87.5%;font-style:normal;font-synthesis:none;font-optical-sizing:none;line-height:1;letter-spacing:.07em;text-transform:uppercase;white-space:nowrap;color:${MOSS_TEAM_WORDMARK_SOLID_LIGHT};-webkit-text-fill-color:${MOSS_TEAM_WORDMARK_SOLID_LIGHT};transform:skewX(-9deg);transform-origin:50% 50%}body[data-ds-dark-theme] ${MOSS_TEAM_WORDMARK_INK_SELECTOR}{color:${MOSS_TEAM_WORDMARK_SOLID_DARK};-webkit-text-fill-color:${MOSS_TEAM_WORDMARK_SOLID_DARK}}@supports ((-webkit-background-clip:text) or (background-clip:text)){${MOSS_TEAM_WORDMARK_INK_SELECTOR}{background-image:${MOSS_TEAM_WORDMARK_GRADIENT_LIGHT};-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent}body[data-ds-dark-theme] ${MOSS_TEAM_WORDMARK_INK_SELECTOR}{background-image:${MOSS_TEAM_WORDMARK_GRADIENT_DARK};color:transparent;-webkit-text-fill-color:transparent}${MOSS_TEAM_WORDMARK_HOVER_SELECTOR},${MOSS_TEAM_WORDMARK_SELECTED_SELECTOR}{background-image:${MOSS_TEAM_WORDMARK_GRADIENT_LIGHT_HOVER}}body[data-ds-dark-theme] ${MOSS_TEAM_WORDMARK_HOVER_SELECTOR},body[data-ds-dark-theme] ${MOSS_TEAM_WORDMARK_SELECTED_SELECTOR}{background-image:${MOSS_TEAM_WORDMARK_GRADIENT_DARK_HOVER}}}@media (forced-colors:active){${MOSS_TEAM_WORDMARK_INK_SELECTOR}{background-image:none!important;-webkit-background-clip:border-box!important;background-clip:border-box!important;color:CanvasText!important;-webkit-text-fill-color:CanvasText!important}}@media (hover: none), (pointer: coarse), (max-width: 480px){${MOSS_TEAM_WORDMARK_INK_SELECTOR}{font-family:inherit;line-height:20px;padding-top:0}}`;
		const MOSS_ACTIVITY_FILTER_CSS = `[data-moss-activity-main],[data-moss-activity-trigger],[data-moss-activity-option]{background:transparent}[data-moss-activity-main]:hover{background:rgba(127,127,127,.08)}[data-moss-activity-trigger]:hover{background:rgba(127,127,127,.16)}[data-moss-activity-option]:hover{background:rgba(127,127,127,.14)}[data-moss-activity-main]:focus-visible,[data-moss-activity-trigger]:focus-visible,[data-moss-activity-option]:focus-visible{outline:2px solid currentColor;outline-offset:1px}@media (pointer: coarse){[data-moss-activity-menu]{gap:8px!important}[data-moss-activity-option]{min-height:44px!important;padding:12px 8px!important}}`;
		const MOSS_ATTACHMENT_TAGS_CSS = `.moss-attachment-tag-chip{display:inline-flex;align-items:center;justify-content:center;max-width:100%;height:22px;padding:0 7px;border-radius:6px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 24%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 8%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:11px;line-height:1;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}.moss-attachment-tag-chip-outside{border-style:dashed;border-color:color-mix(in srgb,var(--dsw-alias-label-secondary,#61666b) 45%,transparent);background:transparent;color:var(--dsw-alias-label-secondary,#61666b)}.moss-attachment-tag-empty{color:var(--dsw-alias-label-secondary,#61666b);font-size:11px;line-height:18px}.moss-attachment-tag-builtin-note{font-size:10px;line-height:1;opacity:.72;margin-left:3px;font-weight:500}.moss-attachment-tag-remove{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:none;border-radius:4px;background:transparent;color:inherit;font-family:inherit;font-size:13px;line-height:1;cursor:pointer;flex:none}.moss-attachment-tag-remove:hover:not(:disabled){background:rgba(127,127,127,.16)}.moss-attachment-tag-remove:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:1px}.moss-attachment-tag-remove:disabled{opacity:.45;cursor:default}.moss-attachment-tag-library-caption{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-secondary,#61666b)}.moss-attachment-tag-library-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}`;		const MOSS_ATTACHMENT_MARKDOWN_CSS = "[data-moss-viewer-markdown]{min-width:0;max-width:100%}[data-moss-viewer-markdown=\"host\"]{width:100%}[data-moss-viewer-markdown=\"host\"]>:where(div){min-width:0;max-width:100%}[data-moss-viewer-markdown=\"host\"] img{max-width:100%;height:auto}[data-moss-viewer-markdown=\"host\"] :where(table,pre){max-width:100%}";
		const MOSS_ROW_TITLE_CSS = "[data-moss-row-title-text][role=button]{cursor:pointer}[data-moss-row-title-text]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:2px;border-radius:3px}";
		const MOSS_MARKDOWN_LABELS = Object.freeze({ code: Object.freeze({ copyLabel: "复制代码", copiedLabel: "已复制", toolbarLabels: Object.freeze({ codeLabel: "代码", wrapLabel: "自动换行", unwrapLabel: "取消自动换行" }) }), footnotes: "脚注" });
		const MOSS_EVENTS_FILTER_CSS = `[data-moss-events-option]{background:transparent;border:1px solid color-mix(in srgb,var(--dsw-alias-label-secondary,#61666b) 22%,transparent);border-radius:6px;color:var(--dsw-alias-label-secondary,#61666b);font-weight:500;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}[data-moss-events-option]:hover{background:rgba(127,127,127,.08)!important;color:var(--dsw-alias-label-primary,#1a1a2e)}[data-moss-events-option]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:1px;background:rgba(127,127,127,.08)!important}[data-moss-events-option][data-moss-events-selected="true"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 32%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}[data-moss-events-option][data-moss-events-selected="true"]:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 17%,transparent)!important}[data-moss-event-chip-dot]{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none;opacity:.9}[data-moss-events-checkmark]{font-size:11px;line-height:1;font-weight:700;color:var(--dsw-alias-label-primary,#1a1a2e);margin-left:1px}[data-moss-events-filter-main],[data-moss-events-filter-caret]{background:transparent!important;color:inherit!important;font-weight:inherit!important;border:none!important;box-shadow:none;transition:background-color 120ms ease,color 120ms ease}[data-moss-events-filter-caret]{border-left:1px solid color-mix(in srgb,currentColor 25%,transparent)!important}[data-moss-controls] [data-moss-events-filter-main]:hover{background-image:none!important}[data-moss-controls] [data-moss-events-filter-caret]:hover{background-image:linear-gradient(rgba(127,127,127,.10),rgba(127,127,127,.10))!important}[data-moss-controls] [data-moss-events-filter-caret]:active{background-image:linear-gradient(rgba(127,127,127,.16),rgba(127,127,127,.16))!important}[data-moss-events-filter-main]:focus-visible,[data-moss-events-filter-caret]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:2px;border-radius:4px}[data-moss-events-menu]{background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-border-l1,#e2e8f0);box-shadow:0 10px 30px rgba(0,0,0,.14),0 1px 3px rgba(0,0,0,.08)}body[data-ds-dark-theme] [data-moss-events-menu]{background:var(--dsw-alias-bg-layer-2,#2c2c2e);border-color:var(--dsw-alias-border-l1,#48484a);box-shadow:0 12px 32px rgba(0,0,0,.45)}[data-moss-events-menu] [data-moss-events-action]{background:transparent;border:none;color:var(--dsw-alias-label-secondary,#61666b);font-weight:500;font-size:12px;line-height:16px;height:22px;padding:0 6px;border-radius:4px}[data-moss-events-menu] [data-moss-events-action]:hover:not(:disabled){background:rgba(127,127,127,.08)!important;color:var(--dsw-alias-label-primary,#1a1a2e)}[data-moss-events-menu] [data-moss-events-action]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:1px}[data-moss-events-menu] [data-moss-events-action]:disabled{opacity:.38;cursor:default}[data-moss-events-menu] [data-moss-events-menu-title]{color:var(--dsw-alias-label-secondary,#61666b);font-size:11px;line-height:16px;font-weight:500}[data-moss-events-menu-header]{border-bottom-color:var(--dsw-alias-border-l1,#e2e8f0)}@media (prefers-reduced-motion: reduce){[data-moss-events-option],[data-moss-events-filter-main],[data-moss-events-filter-caret]{transition:none!important}}@media (pointer: coarse) and (max-width: 480px){[data-moss-events-filter-wrap]{height:24px!important}[data-moss-events-filter-main]{font-size:12px!important;line-height:1!important;padding:0 4px 0 8px!important}[data-moss-events-filter-caret]{flex-basis:30px!important;width:30px!important;min-width:30px!important;font-size:12px!important;line-height:1!important}[data-moss-events-option]{height:32px!important;min-height:32px!important;padding:6px 10px!important}[data-moss-controls] [data-moss-events-menu] [data-moss-events-option]{height:32px!important;min-height:32px!important;padding:6px 10px!important;font-size:12px!important;line-height:1!important}[data-moss-controls] [data-moss-events-menu] [data-moss-events-action]{height:22px!important;min-height:22px!important;padding:0 6px!important;font-size:12px!important;line-height:16px!important}}`;
		const MOSS_LIST_TOOLBAR_CSS = "@media (pointer: coarse) and (max-width: 480px){[data-moss-list-header]{--moss-list-control-height:32px!important}[data-moss-list-toolbar] [data-moss-view],[data-moss-list-toolbar] [data-moss-tree]{width:28px!important;min-width:28px!important;height:28px!important;min-height:28px!important;padding:0!important}[data-moss-filters]{gap:6px!important}[data-moss-controls]{gap:6px!important}[data-moss-controls] button{height:24px!important;min-height:24px!important;padding:0 8px!important;font-size:12px!important;line-height:1!important}}";
		const MOSS_COOPERATIVE_CSS = "[data-moss-panel-footer-hint]{line-height:16px}[data-moss-open-settings]{line-height:0;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease}[data-moss-open-settings]:hover{background-image:linear-gradient(rgba(127,127,127,.08),rgba(127,127,127,.08))!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important}[data-moss-open-settings]:active{background-image:linear-gradient(rgba(127,127,127,.16),rgba(127,127,127,.16))!important}[data-moss-settings-close]:hover{background-image:linear-gradient(rgba(127,127,127,.08),rgba(127,127,127,.08))!important}[data-moss-controls] button:hover,[data-moss-list-toolbar] button:hover,[data-moss-filters] button:hover{background-image:linear-gradient(rgba(127,127,127,.08),rgba(127,127,127,.08))!important}[data-moss-cooperative-toggle]{--moss-coop-bg:rgba(124,58,237,.06);--moss-coop-fg:#5B21B6;--moss-coop-border:rgba(124,58,237,.28);--moss-coop-shadow:0 1px 2px rgba(91,33,182,.08);--moss-coop-focus:#7C3AED;isolation:isolate;transition:background-color 160ms ease,color 160ms ease,border-color 160ms ease,box-shadow 160ms ease}\n[data-moss-cooperative-toggle]:hover{--moss-coop-bg:rgba(124,58,237,.10);--moss-coop-fg:#4C1D95;--moss-coop-border:rgba(124,58,237,.40);--moss-coop-shadow:0 1px 3px rgba(124,58,237,.14)}\n[data-moss-cooperative-toggle]:active{--moss-coop-bg:rgba(124,58,237,.16);--moss-coop-fg:#4C1D95;--moss-coop-border:rgba(124,58,237,.52);--moss-coop-shadow:inset 0 1px 2px rgba(76,29,149,.14)}\n[data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]{--moss-coop-bg:rgba(124,58,237,.14);--moss-coop-fg:#5B21B6;--moss-coop-border:rgba(124,58,237,.50);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.62),0 1px 2px rgba(91,33,182,.12)}\n[data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]:hover{--moss-coop-bg:rgba(109,40,217,.18);--moss-coop-fg:#4C1D95;--moss-coop-border:rgba(109,40,217,.58);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.70),0 2px 5px rgba(109,40,217,.18)}\n[data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]:active{--moss-coop-bg:rgba(91,33,182,.22);--moss-coop-fg:#4C1D95;--moss-coop-border:rgba(91,33,182,.62);--moss-coop-shadow:inset 0 1px 2px rgba(76,29,149,.18)}\n[data-moss-cooperative-toggle]:focus-visible{outline:2px solid var(--moss-coop-focus)!important;outline-offset:2px}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle]{--moss-coop-bg:rgba(167,139,250,.10);--moss-coop-fg:#DDD6FE;--moss-coop-border:rgba(167,139,250,.32);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.03);--moss-coop-focus:#C4B5FD}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle]:hover{--moss-coop-bg:rgba(167,139,250,.16);--moss-coop-fg:#F3E8FF;--moss-coop-border:rgba(167,139,250,.45);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 2px 6px rgba(124,58,237,.12)}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle]:active{--moss-coop-bg:rgba(139,92,246,.20);--moss-coop-fg:#FAF5FF;--moss-coop-border:rgba(167,139,250,.52);--moss-coop-shadow:inset 0 1px 2px rgba(0,0,0,.22)}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]{--moss-coop-bg:rgba(139,92,246,.26);--moss-coop-fg:#F5F3FF;--moss-coop-border:rgba(167,139,250,.50);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.10),0 0 8px rgba(139,92,246,.18)}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]:hover{--moss-coop-bg:rgba(167,139,250,.30);--moss-coop-fg:#FAF5FF;--moss-coop-border:rgba(196,181,253,.62);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 0 10px rgba(139,92,246,.22)}\nbody[data-ds-dark-theme] [data-moss-cooperative-toggle][data-moss-cooperative-on=\"true\"]:active{--moss-coop-bg:rgba(124,58,237,.34);--moss-coop-fg:#F5F3FF;--moss-coop-border:rgba(167,139,250,.58);--moss-coop-shadow:inset 0 1px 2px rgba(15,5,40,.28),0 0 6px rgba(139,92,246,.14)}\n[data-moss-cooperative-toggle][data-moss-cooperative-loading=\"true\"]{border-style:dashed!important}\n[data-moss-cooperative-toggle][data-moss-cooperative-saving=\"true\"]{animation:moss-coop-saving-pulse 1.4s ease-in-out infinite}\n@keyframes moss-coop-saving-pulse{0%,100%{filter:brightness(1) saturate(1)}50%{filter:brightness(1.04) saturate(1.06)}}\n[data-moss-cooperative-toggle] [data-moss-cooperative-sheen]{position:absolute;inset:0;display:block;border-radius:inherit;overflow:hidden;pointer-events:none;background:linear-gradient(105deg,transparent 0%,transparent 32%,rgba(255,255,255,.06) 44%,rgba(255,255,255,.10) 50%,rgba(255,255,255,.06) 56%,transparent 68%,transparent 100%);will-change:transform;transform:translateX(-120%)}\nbody:not([data-ds-dark-theme]) [data-moss-cooperative-toggle] [data-moss-cooperative-sheen]{background:linear-gradient(105deg,transparent 0%,transparent 30%,rgba(76,29,149,.07) 42%,rgba(91,33,182,.16) 50%,rgba(76,29,149,.07) 58%,transparent 70%,transparent 100%)}\n@media (pointer: coarse) and (max-width: 480px){[data-moss-cooperative-toggle]{height:24px!important;padding:0 9px!important;font-size:12px!important;line-height:1!important}}\n@media (prefers-reduced-motion: reduce){[data-moss-cooperative-toggle]{transition:none!important;animation:none!important}[data-moss-cooperative-toggle] [data-moss-cooperative-sheen]{display:none!important}}";
		const MOSS_COOPERATIVE_FEEDBACK_CSS = `[data-moss-cooperative-feedback]{display:flex;align-items:flex-start;gap:8px;box-sizing:border-box;width:100%;max-width:100%;min-width:0;margin:0 0 10px;padding:8px 8px 8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 12%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 4%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;line-height:17px;animation:moss-coop-feedback-in 160ms ease-out}[data-moss-cooperative-feedback-kind="on"]{border-color:color-mix(in srgb,#7c3aed 26%,transparent);background:color-mix(in srgb,#7c3aed 7%,transparent)}[data-moss-cooperative-feedback-kind="expired"]{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 34%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 8%,transparent)}[data-moss-cooperative-feedback-mark]{display:inline-flex;align-items:center;justify-content:center;flex:none;width:18px;height:18px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);color:var(--dsw-alias-label-secondary,#555);font-size:11px;line-height:1;font-weight:700}[data-moss-cooperative-feedback-kind="on"] [data-moss-cooperative-feedback-mark]{background:color-mix(in srgb,#7c3aed 16%,transparent);color:#6d28d9}body[data-ds-dark-theme] [data-moss-cooperative-feedback-kind="on"] [data-moss-cooperative-feedback-mark]{color:#c4b5fd}[data-moss-cooperative-feedback-kind="expired"] [data-moss-cooperative-feedback-mark]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 18%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e)}[data-moss-cooperative-feedback-content]{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}[data-moss-cooperative-feedback-title]{font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e);overflow-wrap:anywhere}[data-moss-cooperative-feedback-desc],[data-moss-cooperative-feedback-meta],[data-moss-cooperative-feedback-quote]{color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere;word-break:break-word}[data-moss-cooperative-feedback-meta]{font-variant-numeric:tabular-nums}[data-moss-cooperative-feedback-quote]{margin-top:2px;padding:4px 6px;border-radius:5px;background:color-mix(in srgb,currentColor 4%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e)}[data-moss-cooperative-feedback-close]{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;margin:-2px -2px 0 0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#555);font:inherit;font-size:16px;line-height:1;cursor:pointer}[data-moss-cooperative-feedback-close]:hover{background:color-mix(in srgb,currentColor 8%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e)}[data-moss-cooperative-feedback-close]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:1px}@keyframes moss-coop-feedback-in{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}@media (prefers-reduced-motion:reduce){[data-moss-cooperative-feedback]{animation:none!important;transform:none!important}}@media (forced-colors:active){[data-moss-cooperative-feedback]{border-color:CanvasText;background:Canvas}}`;
		const MOSS_TEAM_TRIGGER_HOVER_CSS = `@media (hover: hover) and (pointer: fine){[data-moss-team-model-trigger]{transition:background-color 120ms ease,color 120ms ease}[data-moss-team-model-trigger] [data-moss-glyph]{transition:transform 120ms ease,filter 120ms ease}[data-moss-team-model-trigger] [data-moss-glyph] path{transition:fill 120ms ease}[data-moss-team-model-trigger]:hover{background:rgba(124,58,237,.10)!important;color:var(--dsw-alias-label-primary)!important}[data-moss-team-model-trigger]:hover [data-moss-glyph]{transform:scale(1.07);filter:drop-shadow(0 1px 1px rgba(124,58,237,.22))}[data-moss-team-model-trigger]:hover [data-moss-glyph] path{fill:#6D28D9!important}body[data-ds-dark-theme] [data-moss-team-model-trigger]:hover{background:rgba(167,139,250,.16)!important;color:var(--dsw-alias-label-primary)!important}body[data-ds-dark-theme] [data-moss-team-model-trigger]:hover [data-moss-glyph]{transform:scale(1.07);filter:drop-shadow(0 0 5px rgba(167,139,250,.48)) drop-shadow(0 0 1px rgba(167,139,250,.40))}body[data-ds-dark-theme] [data-moss-team-model-trigger]:hover [data-moss-glyph] path{fill:#C4B5FD!important}}@media (prefers-reduced-motion: reduce){[data-moss-team-model-trigger],[data-moss-team-model-trigger] [data-moss-glyph],[data-moss-team-model-trigger] [data-moss-glyph] path{transition:none!important}[data-moss-team-model-trigger]:hover [data-moss-glyph],body[data-ds-dark-theme] [data-moss-team-model-trigger]:hover [data-moss-glyph]{transform:none!important}}`;
		/** 活动浮层定位预算与控件尺寸：fine 106 = 2×padding4 + 2×border1 + 3×行32；coarse 158 = 同底座 + 3×行44 + 2×gap8。 */
		const ACTIVITY_MENU_METRICS = Object.freeze({ width: 180, gap: 4, fineHeight: 106, coarseHeight: 158 });
		/** 验收两态的配色（m0.63.239 / m0.63.417 / m0.74.1）：待验收用紫（**该你了**），已验收用绿（与「已完成」同色系）。
		 *  不给它红调 —— 待验收不是故障，是流程里正常的一站。
		 *  紫取 `#9333ea`（purple-600），色相 271°：原来的橙 `#c2410c` 是 17°，与受阻红 `#8c2f1e`（9°）只差 8°，
		 *  列表里并排时一眼分不出（用户直接提的问题）；紫与红差 262°。
		 *  三档对比度都算过：白底 5.4:1（文字门槛 4.5）、深色底（#1e1e1e）3.1:1（非文本门槛 3.0）、
		 *  字压在 chip 底 `#f3e8ff` 上 4.56:1（文字门槛 4.5）。换色值时这三关要一起重算。 */
		const REVIEW_TONE = Object.freeze({
			pending: Object.freeze({ fg: "#9333ea", bg: "#f3e8ff" }),
			accepted: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" })
		});
		function reviewToneOf(node) {
			const state = reviewedOf(node);
			return state === REVIEWED.PENDING ? REVIEW_TONE.pending : REVIEW_TONE.accepted;
		}

		/** 三个状态标记（受阻 / 需要用户决策 / 收件箱）都是**内联 SVG**，不用 emoji、不引 iconfont。
		 *  · 24×24 viewBox、实心字形，`fill` 走 `currentColor` 继承容器色（受阻红、等人黄、信箱白），主题换色不用改图标；
		 *  · 没有字体文件要随插件分发：不涉及 @font-face 路径、字体加载失败/离线时的缺字方框，也没有首屏字体闪烁；
		 *  · 集中定义在本段，渲染处只引用 `BlockIcon` / `UserIcon` / `MailboxIcon` 与 `blockMarkOf` / `userNeedMarkOf` / `mailboxMarkOf`，不在各处手画 svg。 */
		const ICON_STYLE = Object.freeze({ width: "1em", height: "1em", display: "inline-block", verticalAlign: "middle", flexShrink: 0 });
		const ICON_A11Y = Object.freeze({ "aria-hidden": "true", focusable: "false" });
		/** 需要用户决策图标的默认尺寸：抽屉状态行 chip 里与受阻 / 收件箱同框，保持 1em。
		 *  放大走盒模型（**不用 transform**：缩放会连带歪掉 flex 基线对齐与命中区域）。 */
		const USER_ICON_SIZE = "1em";
		/** 列表执行者格里的等人图标单独一档：它不挨着标题文字，而是落在 12px 的行内元信息里单独占位，
		 *  1em 时明显小于同排文字；1.35em 对应旧值，行高由 12px 行内元信息的行盒决定，不会被撑高。
		 *  只有 `userNeedMarkOf` 用这档；抽屉 chip 走 `USER_ICON_SIZE`（1em）。 */
		const EXECUTOR_ICON_SIZE = "1.35em";
		/** 列表状态列（宽屏独立列）里的受阻图标：单独占一列、不挨着标题文字，与执行者格等人图标同一重量（1.35em，
		 *  状态格复用 `rowMeta` 的 12px 基准 ⇒ 16.2px）。窄屏状态内联进标题行尾时按标题字号走 `STATUS_INLINE_ICON_SIZE`。 */
		const STATUS_ICON_SIZE = EXECUTOR_ICON_SIZE;
		const STATUS_INLINE_ICON_SIZE = "1.1em";
		/** 受阻：文档 + 锁。 */
		function BlockIcon(props) {
			const { style, ...rest } = props ?? {};
			return h("svg", { ...ICON_A11Y, ...rest, viewBox: "0 0 24 24", fill: "currentColor", style: { ...ICON_STYLE, ...style }, "data-moss-icon": "block" },
				h("path", { d: "M18.35 8.3A4.9 4.9 0 0 0 12.6 13Q10.8 14.1 10.8 16.65v3q0 1 .5 2H5.2a2.6 2.6 0 0 1-2.6-2.6V5a2.6 2.6 0 0 1 2.6-2.6h10.55a2.6 2.6 0 0 1 2.6 2.6ZM6.8000 6.3000L13.0000 6.3000a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 8.0000a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.8000 10.3500L9.3500 10.3500a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 12.0500a0.85 0.85 0 0 1 0.0000 -1.7000Z", fillRule: "evenodd" }),
				h("rect", { x: "12.4", y: "14.45", width: "9.95", height: "7.55", rx: "2" }),
				h("path", { d: "M14 14.6v-1.85a3.375 3.375 0 0 1 6.75 0v1.85h-1.8v-1.85a1.575 1.575 0 0 0-3.15 0v1.85Z" }));
		}
		/** 需要用户决策：文档 + 人形徽标。只在「等用户决策」时出现 —— 列表执行者格与抽屉状态行 chip。
		 *  中线由外层 flex 的 `alignItems: center` 决定，不用 `vertical-align` 校 —— 那套只在行内基线对齐下有意义。 */
		function UserIcon(props) {
			const { style, ...rest } = props ?? {};
			return h("svg", { ...ICON_A11Y, ...rest, viewBox: "0 0 24 24", fill: "currentColor", style: { ...ICON_STYLE, width: USER_ICON_SIZE, height: USER_ICON_SIZE, ...style }, "data-moss-icon": "user" },
				h("path", { d: "M2.05 20.85V5.4a2.65 2.65 0 0 1 2.65-2.65h14.6a2.65 2.65 0 0 1 2.65 2.65v5.15a5.4 5.4 0 0 0-9.05 5.9q-2.1 1.1-2.7 3.15H8l-4.32 2.25q-1.63.84-1.63-1ZM6.6500 6.5500L12.1500 6.5500a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 8.2500a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.6500 10.5000L9.1000 10.5000a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 12.2000a0.85 0.85 0 0 1 0.0000 -1.7000Z", fillRule: "evenodd" }),
				h("circle", { cx: "17.15", cy: "13.3", r: "3.12" }),
				h("path", { d: "M12.05 20.92c.4-1.86 2.45-2.95 5.1-2.95s4.7 1.09 5.1 2.95a.9.9 0 0 1-.88 1.08h-8.44a.9.9 0 0 1-.88-1.08Z" }));
		}
		/** 验收标记（m0.63.237）：`reviewed` **正交于状态**，缺键＝不涉及验收（历史节点 / 未完成）。
		 *  只认这两个取值，别把 null / undefined 当「已验收」—— 那会把整板历史节点画成验过。 */
		const REVIEWED = Object.freeze({ PENDING: "pending", ACCEPTED: "accepted" });
		const REVIEWED_LABELS = Object.freeze({ pending: "待验收", accepted: "已验收" });
		function reviewedOf(node) {
			const value = node?.reviewed;
			if (value !== REVIEWED.PENDING && value !== REVIEWED.ACCEPTED) return null;
			// m0.63.418：容器 / 分组不参与验收 —— 存量残留的 reviewed 也不画（同服务端 model.reviewedOf）。
			return roleOf(node) === "work" ? value : null;
		}
		/** 待验收 = `reviewed === "pending"` 且**没被挡**。互斥由数据层保证（置挡会清掉 reviewed + 记 review-canceled）。
		 *  m0.105：`reviewed` 态的行内图标已退役（验收改成阶段流转），这条判据只剩「筛选档 / 抽屉验收行 / 能否归档」在用。 */
		function isPendingReview(node) {
			return reviewedOf(node) === REVIEWED.PENDING && node?.block !== true;
		}

		/** 「需要用户处理」的唯一判据（m0.105）：**只读服务端下发的执行者槽位** —— `executor.who === "user"`
		 *  就是「这件事现在等用户处理」。不读 `waitFor`：它是退役字段，存量行仍带着它，
		 *  但显示层不再据它判定 —— 新旧两套并存会出现「看起来改完了、其实判据没换」。
		 *  槽位怎么算的（blocked 等用户 / 阶段受理人只有 user）归 `model.executorOf`，面板不复制一份。 */
		function needsUserOf(node) {
			const slot = node?.executor;
			return Boolean(slot && typeof slot === "object" && slot.who === "user");
		}

		/** 等人标记：图标 + 一句人话，只服务列表的执行者格；抽屉里同一条判据落在状态行的「待用户决策」chip。
		 *  语义挂在最外层（role="img" + aria-label + title），图标自身 aria-hidden —— 读屏读一句，不念两串图形。
		 *  图标在这个格子里单独放大一档（`EXECUTOR_ICON_SIZE`）：它独自占位、不挨着标题文字，1em 比同排文字小一截。 */
		function userNeedMarkOf(node, extraProps = {}) {
			if (!needsUserOf(node)) return null;
			const { style, ...rest } = extraProps;
			return h("span", {
				...rest,
				role: "img",
				"aria-label": "需要用户处理",
				title: "需要用户处理（这一步等用户）",
				"data-moss-user-need-mark": node?.id ?? "true",
				style: { display: "inline-flex", alignItems: "center", flex: "none", color: USER_TONE.fg, ...style }
			}, h(UserIcon, { key: "u", "data-moss-user-icon": true, "aria-hidden": "true", style: { color: USER_TONE.fg, width: EXECUTOR_ICON_SIZE, height: EXECUTOR_ICON_SIZE } }));
		}

		/** 受阻标记：`block === true` 画红色「文档 + 锁」，否则不渲染。
		 *  语义挂在最外层（role="img" + aria-label + title），图标本身 aria-hidden —— 读屏读到一句人话，不念两串图形。
		 *  `withLabel` 时在图标后补文字（详情抽屉的徽标用）；列表行里画在状态格、不带文字。
		 *  `iconStyle` 只覆盖图标的宽高（列表状态列独立列 1.35em / 内联 1.1em）；不传则沿用 ICON_STYLE 的 1em（抽屉用）。
		 *  m0.105：人形不再挂在这里 —— 它跟着执行者槽位走到执行者格，判据也从 `waitFor` 换成 `executor`。 */
		function blockMarkOf(node, extraProps = {}) {
			// 收件箱（m0.63.415）：标记不属于它。数据层保证收件箱上不存在 block / reviewed /
			// delayedUntil（置收件箱会当场清掉），这一句挡的是历史脏值 —— 脏值不该把「受阻」画到一个
			// 无状态的分组上（D2 的表格：四类标记对收件箱行一律不画）。
			if (node?.mailbox === true) return null;
			if (node?.block !== true) return null;
			const label = "受阻（需要人介入）";
			const { style, withLabel, iconStyle, ...rest } = extraProps;
			return h("span", {
				...rest,
				role: "img",
				"aria-label": label,
				title: label,
				"data-moss-block-mark": true,
				style: { display: "inline-flex", alignItems: "center", gap: "3px", whiteSpace: "nowrap", ...style }
			},
				h(BlockIcon, { key: "b", "data-moss-block-icon": true, "aria-hidden": "true", style: iconStyle }),
				withLabel ? h("span", { key: "t", "data-moss-block-label": true }, BLOCK_TONE.label) : null);
		}

		/** 剩余时间简写（m0.63.402）：45m / 2h / 3d。不足一分钟按 1m 算，别显示成 0m。 */
		function delayedRemainingTextOf(ms) {
			const left = Number(ms);
			if (!Number.isFinite(left) || left <= 0) return "";
			const mins = Math.max(1, Math.floor(left / 60000));
			if (mins < 60) return `${mins}m`;
			const hours = Math.floor(left / 3600000);
			if (hours < 24) return `${hours}h`;
			return `${Math.floor(left / 86400000)}d`;
		}

		/** 延迟执行标记（m0.63.402）：`⏳` + 剩余简写，`title` 给绝对时间与配套定时任务的键。
		 *  只在「延迟中」出现 —— 到期后后端派生的 `delayed` 就是 false，这一格自然消失。
		 *  已归档视图与容器行不显示：归档里没有「什么时候回来做」，容器也不延迟。 */		function delayMarkOf(node, extraProps = {}) {
			if (node?.delayed !== true) return null;
			if (node?.section === "archived") return null;
			if (node?.role === "container") return null;
			// 收件箱不许延迟（A3）：历史脏值同样不画。
			if (node?.mailbox === true) return null;
			const remaining = delayedRemainingTextOf(node?.delayedRemainingMs);
			if (!remaining) return null;
			const until = node?.delayedUntil ? formatTime(node.delayedUntil) : "—";
			const key = node?.delayTimer?.key ?? "";
			const { style, ...rest } = extraProps;
			return h("span", {
				...rest,
				role: "img",
				"aria-label": `延迟到 ${until}`,
				title: `延迟到 ${until}${key ? ` · 定时任务 ${key}` : ""}`,
				"data-moss-delay-mark": node?.id ?? "true",
				style: { display: "inline-flex", alignItems: "center", gap: "2px", flex: "none", color: color.caption, whiteSpace: "nowrap", ...style }
			}, `⏳${remaining}`);
		}

		/** 收件箱判定：只认服务端下发的 `mailbox === true`，不按 role / kind 反推。
		 *  旧板行的 `draft` 键由服务端读兼容后统一以 `mailbox` 下发，UI 不双读。 */
		function isMailboxNode(node) {
			return node?.mailbox === true;
		}

		/** 收件箱图标：**信封**，24×24 实心字形，与 BlockIcon / UserIcon 同一套机制
		 *  —— 向量、`currentColor`、1em、无字体依赖、无首屏闪烁。语义是「收进来、只做归类」；
		 *  配色取 MAILBOX_TONE（白）。底色不内联在徽标上：由 `MAILBOX_MARK_CSS` 的主题条件规则给
		 *  （浅色主题深色衬底、深色主题透明）。 */
		function MailboxIcon(props) {
			const { style, ...rest } = props ?? {};
			return h("svg", { ...ICON_A11Y, ...rest, viewBox: "0 0 24 24", fill: "none", style: { ...ICON_STYLE, ...style }, "data-moss-icon": "mailbox" },
				h("path", { d: "M10.5571 13.423C11.017 13.6907 11.5069 13.823 12.005 13.823C12.5023 13.823 12.9921 13.6906 13.4231 13.4405L22.15 7.88288V18C22.15 19.1874 21.1874 20.15 20 20.15H3.99998C2.81258 20.15 1.84998 19.1874 1.84998 18V7.88198L10.5571 13.423ZM22.1464 5.92908L12.5658 12.0312C12.4151 12.1178 12.2108 12.173 12.005 12.173C11.7983 12.173 11.594 12.1179 11.4141 12.0135L1.85358 5.92858C1.88918 4.77388 2.83668 3.84998 3.99998 3.84998H20C21.1635 3.84998 22.1111 4.77418 22.1464 5.92908Z", fill: "currentColor" }));
		}

		/** 收件箱标记（与 blockMarkOf / delayMarkOf 同族）：标题前一个白信封，语义挂在最外层
		 *  （role="img" + aria-label + title），图标本身 aria-hidden。已归档视图不画 ——
		 *  归档里没有「收件箱」这回事（与 delayMarkOf 同口径）。出现条件只有 `row.mailbox === true`。
		 *  底色不内联：浅色主题由 `MAILBOX_MARK_CSS` 给深色衬底，深色主题透明 —— 无背景的纯白信封。 */
		function mailboxMarkOf(node, extraProps = {}) {
			if (node?.mailbox !== true) return null;
			if (node?.section === "archived") return null;
			const { style, ...rest } = extraProps;
			return h("span", {
				...rest,
				role: "img",
				"aria-label": "收件箱",
				title: "收件箱：只做归类收件，无状态、不派发、不参与约束",
				"data-moss-mailbox-mark": node?.id ?? "true",
				style: { ...styles.mailboxBadge, color: MAILBOX_TONE.fg, ...style }
			}, h(MailboxIcon, { key: "ic", "data-moss-mailbox-icon": true, "aria-hidden": "true" }));
		}

		/** 流程 info 图标（m0.96）：语义是「悬停看这条节点的流程」，不是状态标记 —— 画 ⓘ。
		 *  与其它标记同一套内联 SVG 机制（currentColor / 1em / 不引字体）；走到哪一阶段不进图形，进 tooltip。 */
		function FlowIcon(props) {
			const { style, ...rest } = props ?? {};
			return h("svg", { ...ICON_A11Y, ...rest, viewBox: "0 0 16 16", style: { ...ICON_STYLE, ...style }, "data-moss-icon": "flow" },
				h("circle", { cx: "8", cy: "8", r: "6.4", fill: "none", stroke: "currentColor", strokeWidth: "1.5" }),
				h("line", { x1: "8", y1: "7.1", x2: "8", y2: "11.3", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round" }),
				h("circle", { cx: "8", cy: "4.7", r: "0.95", fill: "currentColor", stroke: "none" }));
		}

		/** 一张「阶段展示名表」（m0.95.7）：服务端随列表 / 详情响应下发的 `{ <flow>: { stages: [{ code, label }] } }`。
		 *  阶段名只有一个真源（`flows` 配置的 `label`，服务端已按「缺省回落 code」归一）——
		 *  这里**不建第二份 code→中文 映射**：改流程名只改配置一处，面板跟着走。 */
		function flowStagesOf(flows, flow) {
			if (!flows || typeof flow !== "string" || !flow) return null;
			const stages = flows[flow]?.stages;
			return Array.isArray(stages) && stages.length ? stages : null;
		}

		/** 节点当前阶段的展示名；流程外（`stage` 为空，存量）或对不上配置时返回 null —— 调用方据此**不带前缀**。
		 *  没有这一步，`stage=null` 的行会显示成 `null·进行中`。 */
		function stageLabelOf(node, flows) {
			const stages = flowStagesOf(flows, node?.flow);
			if (!stages) return null;
			const stage = typeof node?.stage === "string" ? node.stage : "";
			if (!stage) return null;
			const hit = stages.find((item) => item.code === stage);
			return hit?.label ? String(hit.label) : null;
		}

		/** 行内状态词（m0.95.7）：`<阶段> · <状态>`，如 `开发 · 进行中`；流程外只有三态词。
		 *  分隔符前后各留一个空格（m0.140）：状态列是两个词的并列，读起来要断得开；
		 *  标题列的 `W3·标题` 是紧凑标记，性质不同，仍不留空格。 */
		function statusWordOf(node, flows) {
			const text = statusTextOf(node);
			// completed 是流程唯一的收口点（只出现在末阶段），「哪个阶段完成」没有区分意义。
			if (String(node?.status ?? "") === "completed") return text;
			// 单阶段流程（如 common 的「事项」）没有「走到哪一站」可言 —— 写「事项·进行中」是把
			// 阶段名重复一遍。判据与 flowTrailOf 同一条（stages.length <= 1，不按流程名特判）。
			const stages = flowStagesOf(flows, node?.flow);
			if (stages && stages.length <= 1) return text;
			const label = stageLabelOf(node, flows);
			return label ? `${label} · ${text}` : text;
		}

		/** 流程 tooltip（m0.95.7）：完整阶段序列 + 当前所处位置。
		 *  只给序列不给位置等于「知道有哪几站、不知道自己到哪」—— 所以「当前：X」是这条文案的一半。 */
		function flowTrailTextOf(node, flows) {
			const stages = flowStagesOf(flows, node?.flow);
			if (!stages) return null;
			const stage = typeof node?.stage === "string" ? node.stage : "";
			const at = stage ? stages.findIndex((item) => item.code === stage) : -1;
			if (at < 0) return null;
			return `流程：${stages.map((item) => item.label).join("→")} · 当前：${stages[at].label}`;
		}

		/** 该画 ⓘ 的悬停文案；单阶段流程返回 null（m0.98.2）。
		 *  一段流程 hover 出来只有「阶段流：事项 · 当前：事项」这种废话，所以**按阶段数判**（`stages.length <= 1`），
		 *  **不按流程名特判** —— 将来任何单阶段流程都自动适用，不用再回来改这里。 */
		function flowTrailOf(node, flows) {
			const stages = flowStagesOf(flows, node?.flow);
			if (!stages || stages.length <= 1) return null;
			return flowTrailTextOf(node, flows);
		}

		/** 事件阶段段的「未知」（m0.97 / m0.98.6）：推不到就如实说不认识，并说清是**哪一种**不认识。
		 *  三档对应三种可分辨的事实：事件里没有 `stage` 键（写它的代码还不知道这个字段）/ 有编码但当前
		 *  流程的阶段表里没有它（换过流程或配置改过）/ 有 `stage` 键但起点为空（当时节点在流程外）。
		 *  分页越界不在此列 —— 页内没有跃迁时按单调性页内事件就是当前阶段，**有据**，不该走到这里。 */
		const EVENT_STAGE_UNKNOWN = "阶段未知";
		const EVENT_STAGE_UNKNOWN_REASONS = Object.freeze({
			legacy: Object.freeze({
				suffix: "改写于阶段字段启用前",
				title: "此事件的记录早于阶段字段启用（2026-12-01 起事件才带阶段），当时所处阶段无从确定；比它更早、直到下一条可解析跃迁之间的区间同样不可判定，不拿当前阶段顶替。"
			}),
			drift: Object.freeze({
				suffix: "阶段编码不在当前流程里",
				title: "此事件记的阶段编码不在节点当前流程的阶段表里（换过流程，或流程配置改过），翻不成阶段名；比它更早、直到下一条可解析跃迁之间的区间同样不可判定。"
			}),
			outside: Object.freeze({
				suffix: "当时节点在流程外",
				title: "此事件发生时节点还没挂流程（事件里的阶段为空），当时没有阶段可言；比它更早、直到下一条可解析跃迁之间的区间同样不可判定。"
			})
		});

		/** 某一档「未知」的展示形态：`阶段未知（<档位说明>）` + 完整解释（进 title）。认不出的档位返回 null。
		 *  给了具体事件时，把事件里的阶段编码原样补进解释 —— 认清不出的是哪个编码，才查得下去。 */
		function eventStageUnknownOf(reason, event = null) {
			const hit = EVENT_STAGE_UNKNOWN_REASONS[reason] ?? null;
			if (!hit) return null;
			const codes = [event?.stage?.from, event?.stage?.to]
				.map((code) => (typeof code === "string" ? code.trim() : ""))
				.filter(Boolean)
				.map((code) => "`" + code + "`")
				.join(" / ");
			return { text: `${EVENT_STAGE_UNKNOWN}（${hit.suffix}）`, title: codes ? `${hit.title}（事件里的阶段编码：${codes}）` : hit.title };
		}

		/** 流程 tooltip 布局：portal 到 body 用 fixed 定位，按实测宽高与可见边界上下翻转/夹紧、左右贴边。 */
		const FLOW_TOOLTIP_SPEC = Object.freeze({ maxWidth: 280, gap: 8, margin: 8, estimatedHeight: 36 });
		function flowTooltipPlacementOf({ anchor, bounds, width = FLOW_TOOLTIP_SPEC.maxWidth, height = FLOW_TOOLTIP_SPEC.estimatedHeight }) {
			const margin = FLOW_TOOLTIP_SPEC.margin;
			const gap = FLOW_TOOLTIP_SPEC.gap;
			const box = bounds ?? { left: 0, top: 0, right: 1024, bottom: 768 };
			const safeWidth = Math.max(0, Math.min(width, Math.max(0, box.right - box.left - margin * 2)));
			const safeHeight = Math.max(0, Math.min(height, Math.max(0, box.bottom - box.top - margin * 2)));
			const anchorWidth = Number.isFinite(anchor?.width) ? anchor.width : ((anchor?.right ?? 0) - (anchor?.left ?? 0));
			const anchorHeight = Number.isFinite(anchor?.height) ? anchor.height : ((anchor?.bottom ?? 0) - (anchor?.top ?? 0));
			const anchorLeft = Number.isFinite(anchor?.left) ? anchor.left : box.left;
			const anchorTop = Number.isFinite(anchor?.top) ? anchor.top : box.top;
			const anchorBottom = Number.isFinite(anchor?.bottom) ? anchor.bottom : anchorTop + anchorHeight;
			const minLeft = box.left + margin;
			const maxLeft = Math.max(minLeft, box.right - margin - safeWidth);
			const left = Math.min(Math.max(anchorLeft + anchorWidth / 2 - safeWidth / 2, minLeft), maxLeft);
			const minTop = box.top + margin;
			const maxTop = Math.max(minTop, box.bottom - margin - safeHeight);
			const aboveTop = anchorTop - gap - safeHeight;
			const belowTop = anchorBottom + gap;
			let placement;
			let top;
			if (aboveTop >= minTop) {
				top = aboveTop;
				placement = "top";
			} else if (belowTop + safeHeight <= box.bottom - margin) {
				top = belowTop;
				placement = "bottom";
			} else {
				const spaceAbove = anchorTop - gap - minTop;
				const spaceBelow = box.bottom - margin - (anchorBottom + gap);
				placement = spaceBelow >= spaceAbove ? "bottom" : "top";
				top = Math.min(Math.max(placement === "bottom" ? belowTop : aboveTop, minTop), maxTop);
			}
			return { left, top, width: safeWidth, height: safeHeight, placement, maxHeight: Math.max(0, box.bottom - box.top - margin * 2) };
		}
		function flowTooltipBoundsOf(anchor) {
			const viewportWidth = (typeof window !== "undefined" && Number.isFinite(window.innerWidth) && window.innerWidth > 0) ? window.innerWidth : ((typeof document !== "undefined" && document.documentElement?.clientWidth) || 1024);
			const viewportHeight = (typeof window !== "undefined" && Number.isFinite(window.innerHeight) && window.innerHeight > 0) ? window.innerHeight : ((typeof document !== "undefined" && document.documentElement?.clientHeight) || 768);
			const raw = panelRect(anchor);
			const rawLeft = Number.isFinite(raw?.left) ? raw.left : 0;
			const rawTop = Number.isFinite(raw?.top) ? raw.top : 0;
			const rawWidth = Number.isFinite(raw?.width) && raw.width > 0 ? raw.width : viewportWidth;
			const rawHeight = Number.isFinite(raw?.height) && raw.height > 0 ? raw.height : viewportHeight;
			const left = Math.max(0, rawLeft);
			const top = Math.max(0, rawTop);
			const right = Math.min(viewportWidth, rawLeft + rawWidth);
			const bottom = Math.min(viewportHeight, rawTop + rawHeight);
			if (right - left < 16 || bottom - top < 16) return { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight };
			return { left, top, right, bottom };
		}
		/** 同一时刻最多一条流程提示：单一 store 只存一个 active 项；滚动（捕获）/窗口 resize/Esc 立即收起。 */
		const flowTipStore = (() => {
			let snapshot = null;
			let seq = 0;
			let attached = false;
			const listeners = new Set();
			function emit() { for (const listener of [...listeners]) { try { listener(); } catch { /* ignore */ } } }
			function onScroll() { hide(); }
			function onResize() { hide(); }
			function onKeyDown(event) { if (event?.key === "Escape" || event?.key === "Esc") hide(); }
			function attach() {
				if (attached) return;
				attached = true;
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
					window.addEventListener("scroll", onScroll, true);
					window.addEventListener("resize", onResize);
				}
				if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
					document.addEventListener("scroll", onScroll, true);
					document.addEventListener("keydown", onKeyDown);
				}
			}
			function detach() {
				if (!attached) return;
				attached = false;
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
					window.removeEventListener("scroll", onScroll, true);
					window.removeEventListener("resize", onResize);
				}
				if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
					document.removeEventListener("scroll", onScroll, true);
					document.removeEventListener("keydown", onKeyDown);
				}
			}
			function hide(id) {
				if (!snapshot) return;
				if (id !== undefined && snapshot.id !== id) return;
				snapshot = null;
				detach();
				emit();
			}
			return {
				subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
				getSnapshot() { return snapshot; },
				nextId() { return ++seq; },
				show(entry) { if (!snapshot) attach(); snapshot = entry; emit(); },
				measure(id, patch) { if (!snapshot || snapshot.id !== id) return; snapshot = { ...snapshot, ...patch }; emit(); },
				hide
			};
		})();

		/** 阶段流 info 标记（m0.96）：标题末尾的 ⓘ，hover / focus 弹自定义流程提示，离开 / blur / Esc 收起；
		 *  提示 portal 到 body、全局单例、按实测高度与可见边界定位；按钮自身与标题祖先都不带 title，避免原生气泡叠加。 */
		function FlowTrailMark({ row, flows, extraProps }) {
			const tip = flowTrailOf(row, flows);
			const snapshot = React.useSyncExternalStore(flowTipStore.subscribe, flowTipStore.getSnapshot, flowTipStore.getSnapshot);
			const idRef = React.useRef(null);
			if (idRef.current === null) idRef.current = "flow-" + flowTipStore.nextId();
			const tooltipRef = React.useRef(null);
			const tooltipId = "moss-flow-tip-" + idRef.current;
			const active = Boolean(snapshot && snapshot.id === idRef.current);
			React.useEffect(() => {
				if (!active || !snapshot || snapshot.measured) return;
				const el = tooltipRef.current;
				if (!el || typeof el.getBoundingClientRect !== "function") return;
				const rect = el.getBoundingClientRect();
				const height = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : (el.offsetHeight || FLOW_TOOLTIP_SPEC.estimatedHeight);
				const placement = flowTooltipPlacementOf({ anchor: snapshot.anchorRect, bounds: snapshot.bounds, width: snapshot.maxWidth, height });
				flowTipStore.measure(idRef.current, { measured: true, placement, height: placement.height });
			}, [active, snapshot?.id, snapshot?.measured]);
			React.useEffect(() => () => flowTipStore.hide(idRef.current), []);
			if (!tip) return null;
			const show = (event) => {
				const anchor = event?.currentTarget;
				if (!anchor || typeof anchor.getBoundingClientRect !== "function") return;
				const rect = anchor.getBoundingClientRect();
				const anchorRect = {
					left: rect.left,
					top: rect.top,
					right: Number.isFinite(rect.right) ? rect.right : rect.left + (rect.width ?? 0),
					bottom: Number.isFinite(rect.bottom) ? rect.bottom : rect.top + (rect.height ?? 0),
					width: Number.isFinite(rect.width) ? rect.width : ((rect.right ?? rect.left) - rect.left),
					height: Number.isFinite(rect.height) ? rect.height : ((rect.bottom ?? rect.top) - rect.top)
				};
				const bounds = flowTooltipBoundsOf(anchor);
				const maxWidth = Math.min(FLOW_TOOLTIP_SPEC.maxWidth, Math.max(0, bounds.right - bounds.left - FLOW_TOOLTIP_SPEC.margin * 2));
				const placement = flowTooltipPlacementOf({ anchor: anchorRect, bounds, width: maxWidth, height: FLOW_TOOLTIP_SPEC.estimatedHeight });
				flowTipStore.show({ id: idRef.current, tip, anchorRect, bounds, maxWidth, placement, measured: false });
			};
			const hide = () => flowTipStore.hide(idRef.current);
			const { style, title: _ignoredTitle, ...rest } = extraProps ?? {};
			const tipNode = active && snapshot
				? h("span", {
						ref: tooltipRef,
						id: tooltipId,
						role: "tooltip",
						"data-moss-flow-tooltip": true,
						"data-moss-flow-tooltip-placement": snapshot.placement?.placement ?? "top",
						style: {
							...styles.tooltip,
							position: "fixed",
							left: `${snapshot.placement.left}px`,
							top: `${snapshot.placement.top}px`,
							width: `${snapshot.placement.width}px`,
							maxHeight: `${snapshot.placement.maxHeight ?? snapshot.placement.height}px`,
							overflowY: "auto",
							visibility: snapshot.measured ? "visible" : "hidden"
						}
					}, tip)
				: null;
			const portaled = tipNode && createPortal && typeof document !== "undefined" && document.body ? createPortal(tipNode, document.body) : tipNode;
			return h(
				"button",
				{
					...rest,
					type: "button",
					"aria-label": tip,
					"aria-describedby": active ? tooltipId : undefined,
					"data-moss-flow-icon": row?.flow ?? "",
					"data-moss-flow-tip": tip,
					"data-moss-flow-stage": row?.stage ?? "",
					style: { ...styles.flowMark, ...style },
					onClick: (event) => event.stopPropagation(),
					onMouseEnter: show,
					onMouseLeave: hide,
					onFocus: show,
					onBlur: hide,
					onKeyDown: (event) => { if (event.key === "Escape") hide(); }
				},
				h(FlowIcon, { "data-moss-flow-glyph": true }),
				portaled
			);
		}

		/** 标题末尾的阶段流标记元素；`extraProps` 只做 key / 测试属性这类外壳装配。 */
		function flowMarkOf(row, flows, extraProps = {}) {
			if (!flowTrailOf(row, flows)) return null;
			return h(FlowTrailMark, { key: extraProps.key, row, flows, extraProps });
		}

		/** 每条事件发生在哪个阶段（m0.97 / m0.98.6）：**渲染期反推**，不改事件结构、不改写入路径。
		 *
		 *  起点是节点**当前** `stage`（详情响应里就有），事件按时间倒序（最新在前）往前推：
		 *   · 普通事件标「当时所处阶段」；
		 *   · 跃迁事件（`stage-changed` / `reopened` 带 `{from,to}`）标 `from → to`，并以 `from` 继续往前推；
		 *   · 跃迁事件的阶段认不出来时边界即断：更早的事件一律「阶段未知」并带上**为什么**
		 *     （见 `EVENT_STAGE_UNKNOWN_REASONS`），绝不把当前阶段顶到历史事件上（那是编造审计记录）。
		 *
		 *  **前提：`stage` 只能经由落事件的路径变更** —— `ops.js` 的三处落点（`dmt_submit` 推进/回退、
		 *  `dmt_stage_to` 换阶段、换 `flow` 时阶段跟着走）都落 `stage-changed`。有了这条单调性，
		 *  「页内没有任何跃迁 ⇒ 页内事件全在最后一次跃迁之后 ⇒ 当时就是当前阶段」才成立，
		 *  分页越界因此是**有据**的，不进未知。
		 *  **将来新增任何直接改写 `node.stage` 而不落事件的路径，会让这条反推静默标错**（错得还很像对的），
		 *  必须同步落事件。
		 *
		 *  节点是流程外（`stage=null`）或拿不到阶段展示表时返回 null：调用方不加这段，元信息保持原样。
		 *  返回数组每项 `{ text, reason, title }`：`reason=null` 表示有据，否则是「未知」的档位码与解释。 */
		function eventStageTextsOf(node, events, flows) {
			const current = stageLabelOf(node, flows);
			if (!current) return null;
			const stages = flowStagesOf(flows, node?.flow) ?? [];
			const labelOf = (code) => {
				const text = typeof code === "string" ? code.trim() : "";
				if (!text) return null;
				const hit = stages.find((item) => item.code === text);
				return hit?.label ? String(hit.label) : null;
			};
			// 断在哪一档：没有 `stage` 键 = 字段启用前写的记录；有键但起点为空 = 当时节点在流程外；
			// 起点有编码却在当前流程的阶段表里找不到 = 配置漂移。
			const reasonOf = (event) => {
				const payload = event?.stage ?? null;
				if (!payload) return "legacy";
				const from = typeof payload.from === "string" ? payload.from.trim() : "";
				return from ? "drift" : "outside";
			};
			// 区间一旦断掉，档位与解释随区间一起沿用：更早的事件与断点说的是同一件事。
			const unknownAt = (reason, event) => {
				const hit = eventStageUnknownOf(reason, event);
				return { text: hit.text, reason, title: hit.title };
			};
			const knownAt = (text) => ({ text, reason: null, title: null });
			const out = new Array(Array.isArray(events) ? events.length : 0).fill(null);
			let stage = current;
			let boundary = null;
			for (let i = 0; i < out.length; i += 1) {
				const event = events[i] ?? {};
				const from = labelOf(event?.stage?.from);
				const to = labelOf(event?.stage?.to);
				if (from && to) {
					out[i] = knownAt(`${from} → ${to}`);
					stage = from;
					boundary = null;
					continue;
				}
				const moves = String(event?.type ?? "") === "stage-changed" || String(event?.type ?? "") === "reopened";
				if (moves) {
					boundary = unknownAt(reasonOf(event), event);
					out[i] = boundary;
					stage = null;
					continue;
				}
				out[i] = stage === null ? boundary : knownAt(stage);
			}
			return out;
		}

		/** 本面板认识的状态值。别板的取值一律「未识别」，不折叠、不猜测（m0.63.151）。 */
		const KNOWN_STATUSES = Object.freeze(["todo", "inprocess", "completed"]);
		/** 别板可能用来表示受阻的字段名：本面板**不用它们做判定**（那属于替别板猜语义），只用来报警。 */
		const BLOCKED_FIELD_ALIASES = Object.freeze(["blocked", "paused", "on_hold", "onHold", "isBlocked", "is_blocked"]);
		/** 未识别状态的兜底配色：不兜底的话 `STATUS_TONE[raw].fg` 会抛 TypeError，整块面板白屏。 */
		const UNKNOWN_STATUS_TONE = Object.freeze({ fg: "#5b6472", bg: "#eef1f5" });
		/** 状态配色：认识的走主题色，未识别的走灰兜底。所有取色都走这里，别直接下标 STATUS_TONE。 */
		function statusToneOf(status) {
			return STATUS_TONE[normalizedStatusOf(status)] ?? UNKNOWN_STATUS_TONE;
		}
		function isKnownStatusOf(status) {
			return KNOWN_STATUSES.includes(String(status ?? "").trim());
		}
		/** 这块板有没有本面板没识别的口径（只统计，不改语义）。 */
		function boardTraitsOf(nodes) {
			const statuses = [];
			const blockedFields = [];
			for (const node of nodes ?? []) {
				const raw = String(node?.status ?? "").trim();
				if (raw && !isKnownStatusOf(raw) && !statuses.includes(raw)) statuses.push(raw);
				for (const field of BLOCKED_FIELD_ALIASES) {
					if (node?.[field] === true && !blockedFields.includes(field)) blockedFields.push(field);
				}
			}
			return { statuses, blockedFields };
		}

		/** 任意状态值 → 三态之一（历史值走映射）。 */
		function normalizedStatusOf(status) {
			const raw = String(status ?? "todo");
			// 认识的三态原样返回；其它一律原样返回（**不折叠、不兜底成 todo**）。
			// 折叠会把别板的 review/done 伪装成「进行中」「已完成」，那是猜出来的假信息。
			return raw;
		}
		/** 受阻 = 显式 block，或历史数据里的 blocked 状态。 */
		function isBlockedNode(node) {
			if (node?.block === true) return true;
			return String(node?.status ?? "") === "blocked";
		}
		/** 行内状态文本（m0.63.149）：`completed` 但被挡住时不能只写「已完成」——
		 *  那样既在「活动」档里出现、又写成已完成，用户会以为是重复或误报。 */
		function statusTextOf(node) {
			const status = normalizedStatusOf(node?.status);
			if (!isKnownStatusOf(status)) return `⚠ ${status}`;   // 未识别：显示原值，不归类
			// 中性措辞：这个面板服务多块板，交付物语义是团队专属的，别队读起来是错的（m0.63.150）。
			// m9.1.7：状态位只反映 status 一个字段，**不加任何受阻后缀**；列表里的受阻由状态格的受阻图标呈现（抽屉里是独立徽标）。
			return STATUS_LABELS[status] ?? status;
		}

		/** 节点角色（m0.63.276；m0.101 改判据）：**只看有没有子节点**，不看 kind。
		 *
		 *  用户口径：「类别没用了，UI 上是否是子集只看有没有子节点」。原来读服务端下发的 `role`（那是按
		 *  kind 判出来的），现在自带一份结构判据：有未收口子项 = 分组在推进；子项全收口 = 分组该收口了；
		 *  一个子项都没有 = 叶子。
		 *  `row` 带 `childCount` / `openChildCount`；抽屉的 `nodeBrief` 只带 `children` 数组 —— 两种形态都认。 */
		function roleOf(node) {
			const children = Array.isArray(node?.children) ? node.children : null;
			if (children) {
				if (children.some((child) => !isSettledNode(child) && !isMailboxNode(child))) return "container";
				return children.length > 0 ? "group" : "work";
			}
			const open = Number(node?.openChildCount ?? 0);
			const total = Number(node?.childCount ?? 0);
			if (open > 0) return "container";
			return total > 0 ? "group" : "work";
		}

		/** 执行者文案（m0.63.282；m0.110 收口）：**只读服务端下发的 `executor` 槽位**（`{ kind, who }`），
		 *  不按 status / agent 自己再推一遍 —— 判据在 `model.executorOf` 一处，R2（owner-presence）
		 *  与执行者列必须同一个口径，各写一份必然分叉。
		 *  这一列只回答「**是谁**」：`acting` 谁在做、`reviewing` 谁在审、`waiting` 卡在等谁。
		 *  泛指角色没有具体人 —— `user` 只留人形图标（不写「等用户」），`member` 直接留空；
		 *  受阻由图标的颜色与 hover 的 reason 表达（列表在状态格画受阻图标，见 `renderStatusCell`），不塞进这一列。
		 *  拿不到槽位（已验收 / 容器 / 分组 / 老宿主）时同样返回空串。 */
		function executorTextOf(node) {
			const slot = node?.executor;
			if (!slot || typeof slot !== "object") return "";
			const who = typeof slot.who === "string" ? slot.who.trim() : "";
			if (!who) return "";
			if (slot.kind === "waiting") return who === "user" || who === "member" ? "" : who;
			if (slot.kind === "acting") return who;
			if (slot.kind === "reviewing") return `审核中（${who}）`;
			return "";
		}

		/** 收口判定（与 dsh-moss-team/src/model.js 的 isSettled 同口径）：completed 且没被 block 挡住。 */
		function isSettledNode(node) {
			return normalizedStatusOf(node?.status) === "completed" && !isBlockedNode(node);
		}
		/** 结构完成（与 model.js 的 isDone 同口径）：只看 status=completed，**不看**有没有被挡。
		 *  m0.31.4：完成态现在会带「待验收」挡，排队若还按 isSettled 判，会让每个等复核的前置一直把后置排队。
		 */
		function isDoneNode(node) {
			return normalizedStatusOf(node?.status) === "completed";
		}
		/** 排队（与 model.js 的 isQueued 同口径）：dependsOn 里有**未完成**的前置。
		 *  **解析不到的前置（已归档 / 已删除 / 不在当前列表）按「不排队」处理**——归档只对已收口节点生效，
		 *  服务端的 patrol-state 对归档 id 也按已收口取值（`ARCHIVED_DEP`），两边结论必须一致。 */
		function isQueuedNode(node, resolve) {
			const deps = Array.isArray(node?.dependsOn) ? node.dependsOn : [];
			if (deps.length === 0) return false;
			return deps.some((id) => {
				const dep = resolve?.(id);
				return dep ? !isDoneNode(dep) : false;
			});
		}

		/** 活跃（客户端口径）：未收口 ∪ 待验收 ∪ 收件箱 —— 与「活动」档的 match 是同一条判据。
		 *  m0.63.418：容器不参与验收之后，已收口的空容器不会经 pending 回到这一边。 */
		function isActiveRow(node) {
			return !isSettledNode(node) || isPendingReview(node) || isMailboxNode(node);
		}

		/** 容器判据：容器 = **有子节点**（m0.110 回到用户 m0.101 的口径：「UI 上是否是子集只看有没有子节点」）。
		 *  不看子项收没收口：子项全收口的 module 也是分组，状态位该显示 `n/n` 让人一眼看出收口程度 ——
		 *  这一条与「待收口的活」的旧读法冲突，是刻意的行为变化。
		 *  两级来源：`children` 骨架（抽屉唯一来源，已剔作废）→ `childCount`（列表行自带的服务端派生值）。
		 *  收件箱**自己**那行不在这里判：`statusCellKindOf` 先按 `isMailboxNode` 拦掉。 */
		function isContainerNode(node) {
			if (Array.isArray(node?.children)) return node.children.length > 0;
			return Number(node?.childCount ?? 0) > 0;
		}

		/** 子项进度（m0.79.3）：分子 = 已收口直接子项，分母 = 直接子项总数（`done/total`）。
		 *  **只数直接子项，不递归** —— 与 m0.79.2 判据层的递归口径（`subtreeSettled`）不同是故意的：
		 *  递归数字会和树上肉眼看到的层级对不上（父写 3/5，展开后每个子项底下还有各自的子项）。
		 *  数据源按形态取：带 `children` 骨架的节点（抽屉里只有这个）现算；列表行没有 `children`，
		 *  用服务端的 `childCount` / `openChildCount`（`openChildCount` 按「未收口」算：非 completed，
		 *  或 completed 但仍被挡）。两条来源口径一致，都是直接子项。
		 *  m0.110：列表传第二参 `visible` —— **分母取当前筛选档下能看见的子项数**，不拿全量顶替。
		 *  同一个数别用在两个地方：判「是不是容器」用全量（`isContainerNode`），显示 `n/m` 用可见量；
		 *  「全部」档两者相等，别的档才会分开。传空 / 0 时退回全量：一个子项都看不见时写 `0/0` 没有意义。 */
		function progressOf(node, visible = null) {
			const kids = Array.isArray(node?.children) ? node.children : null;
			const fullTotal = kids ? kids.length : Number(node?.childCount ?? 0);
			if (!(fullTotal > 0)) return null;
			const seenTotal = Math.max(0, Number(visible?.total ?? 0));
			if (seenTotal > 0) {
				const seenDone = Math.min(Math.max(Number(visible?.done ?? 0), 0), seenTotal);
				return { total: seenTotal, open: seenTotal - seenDone, done: seenDone };
			}
			// 收件箱**占分母、永远算未完成**：它是装上报的容器，没有「做完」这回事。
			// 把它算成 done 会让 m33 那种行显示 2/2 —— 事实上只有 1 个活收口了（用户 2026-12-02 指正）。
			const open = kids
				? kids.filter((child) => isMailboxNode(child) || normalizedStatusOf(child?.status) !== "completed" || isBlockedNode(child)).length
				: Math.min(Math.max(Number(node?.openChildCount ?? 0), 0), fullTotal);
			return { total: fullTotal, open, done: fullTotal - open };
		}

		/** 状态格渲染哪一种（m0.79.3；m0.110 改判据）：
		 *  · 收件箱 → 什么都不显示（它没有状态语义，也**不按容器处理**：进度只属于真容器）；
		 *  · 有子节点 → 子项进度 `n/m`（状态是子项推出来的聚合值，不是「这一行做到哪」）；
		 *    子项全收口的容器写 `n/n`，不再退回状态文本 —— 收口程度要能一眼看出来；
		 *  · 其余 → 状态文本（叶子、真的没有子节点的空容器）。
		 *  收件箱与「有子项」是**两条独立判据**，收件箱优先，别合并成一个条件。 */
		function statusCellKindOf(node) {
			if (!node) return "none";
			if (isMailboxNode(node)) return "none";
			return isContainerNode(node) ? "progress" : "status";
		}

		/** 兼容旧名（m0.63.418）：留空 = 这一格不显示状态文本。新代码用 `statusCellKindOf`。 */
		function statusCellBlankOf(node) {
			return statusCellKindOf(node) !== "status";
		}

		/** 面板筛选档 → 请求的 status 口径（m0.63.114 定稿）：
		 *  活跃 = **非已完成**（todo / inprocess）；归档 = 归档文件；全部 = 两边合起来。 */
		const PANEL_STATUS_QUERY = Object.freeze({ active: "todo,inprocess,completed" });
		/** 主筛选仅三档：活动（可再按活动状态多选）、已完成、全部。
		 *  活动 = 非已收口 ∪ 待验收 ∪ 收件箱（与 isActiveRow 同口径）；全部 = 不筛。 */
		const FILTERS = Object.freeze([
			Object.freeze({ id: "active", label: "活动", match: (node) => isActiveRow(node) }),
			Object.freeze({ id: "completed", label: "已完成", match: (node) => !isMailboxNode(node) && roleOf(node) === "work" && normalizedStatusOf(node.status) === "completed" }),
			Object.freeze({ id: "all", label: "全部", match: () => true })
		]);
		/** 活动下拉的三个多选项（固定顺序）：只命中工作叶子（排除收件箱）；受阻横跨状态、按 block 判定。 */
		const ACTIVITY_FILTER_OPTIONS = Object.freeze([
			Object.freeze({ id: "todo", label: "待办", match: (node) => !isMailboxNode(node) && roleOf(node) === "work" && normalizedStatusOf(node.status) === "todo" }),
			Object.freeze({ id: "inprocess", label: "进行中", match: (node) => !isMailboxNode(node) && roleOf(node) === "work" && normalizedStatusOf(node.status) === "inprocess" }),
			Object.freeze({ id: "blocked", label: "受阻", match: (node) => isBlockedNode(node) })
		]);
		const ACTIVITY_FILTER_TONES = Object.freeze({
			todo: Object.freeze({ key: "warning", color: "amber", accent: STATUS_FAMILY.todo, fg: statusToneOf("todo").fg, bg: statusToneOf("todo").bg }),
			inprocess: Object.freeze({ key: "info", color: "blue", accent: STATUS_FAMILY.inprocess, fg: statusToneOf("inprocess").fg, bg: statusToneOf("inprocess").bg }),
			blocked: Object.freeze({ key: "danger", color: "red", accent: STATUS_ERROR_FAMILY, fg: statusFgOf(STATUS_ERROR_FAMILY), bg: statusBgOf(STATUS_ERROR_FAMILY) })
		});
		function activityToneOf(id) {
			return ACTIVITY_FILTER_TONES[id] ?? null;
		}
		const ACTIVITY_FILTERS = ACTIVITY_FILTER_OPTIONS;
		const ACTIVITY_FILTER_IDS = Object.freeze(ACTIVITY_FILTER_OPTIONS.map((option) => option.id));
		function normalizeActivityFilters(selection) {
			const chosen = selection instanceof Set ? [...selection] : Array.isArray(selection) ? selection : [];
			return ACTIVITY_FILTER_IDS.filter((id) => chosen.includes(id));
		}
		function activityOptionOf(id) {
			return ACTIVITY_FILTER_OPTIONS.find((option) => option.id === id) ?? null;
		}
		function activitySelectionMatches(node, selection) {
			const chosen = normalizeActivityFilters(selection);
			if (chosen.length === 0) return isActiveRow(node);
			if (!isActiveRow(node)) return false;
			return chosen.some((id) => activityOptionOf(id)?.match(node) === true);
		}
		const matchesActivitySelection = activitySelectionMatches;
		function matchesFilterNode(node, filterId, activityFilters = []) {
			if (filterId === "active") return activitySelectionMatches(node, activityFilters);
			const item = FILTERS.find((entry) => entry.id === filterId);
			if (!item || item.id === "active") return activitySelectionMatches(node, activityFilters);
			return item.match(node);
		}
		function toggleActivityFilter(selection, optionId) {
			const chosen = normalizeActivityFilters(selection);
			if (!activityOptionOf(optionId)) return chosen;
			return normalizeActivityFilters(chosen.includes(optionId) ? chosen.filter((id) => id !== optionId) : [...chosen, optionId]);
		}
		function activityFilterLabelOf(selection) {
			const chosen = normalizeActivityFilters(selection);
			if (chosen.length === 0) return "活动";
			return `活动·${chosen.map((id) => activityOptionOf(id)?.label ?? id).join(" ")}`;
		}
		const activityTriggerLabelOf = activityFilterLabelOf;
		function activityFilterCountOf(nodes, selection) {
			return (Array.isArray(nodes) ? nodes : []).filter((node) => activitySelectionMatches(node, selection)).length;
		}

		/** 列表列集合（m0.63.389）：**按视图换列**，两个视图各 4 列 + 行尾操作列。
		 *  列集合只有活动视图：ID / 标题 / 状态 / 执行者 / 行尾操作；窄屏把状态/执行者并入标题行，保留 ID / 标题 / 操作。
		 *  **权重不是列**，它跟在标题后面（`· w3`），不占新宽度；表头与行共用同一模板。 */
		const LIST_FIXED_ID_COLUMN = "minmax(0, 110px)";
		const LIST_FIXED_TITLE_COLUMN = "minmax(0, 1fr)";
		const LIST_FIXED_STATUS_COLUMN = "minmax(0, 116px)";
		const LIST_FIXED_EXECUTOR_COLUMN = "minmax(0, 104px)";
		const LIST_FIXED_OPS_COLUMN = "minmax(0, 40px)";
		const LIST_INLINE_ID_COLUMN = "minmax(0, 64px)";
		const LIST_INLINE_OPS_COLUMN = "minmax(0, 24px)";
		const LIST_INLINE_COMPACT_ID_COLUMN = "minmax(0, 48px)";
		const LIST_MOBILE_MAX_WIDTH_PX = 480;
		const LIST_INLINE_QUEUED_COMPACT_MAX_PX = 360;
		const LIST_INLINE_ULTRA_MAX_PX = 340;
		const LIST_INLINE_FULL_LABEL_MIN_PX = 640;
		const LIST_GAP_PX = 8;
		/** 各列的**目标**宽度（px）。一律包在 `minmax(0, Npx)` 里：容器变窄时整列等比压缩，
		 *  不会把表格撑出容器 —— 这是「列表不出现横向滚动条」的前提。
		 *  m0.95.7：状态列 78 → 104 —— 状态词变成 `<阶段>·<状态>`（`开发·进行中` 六个字 + 图标槽），
		 *  78px 会把词头截掉。宽度只按最长词形给，没有被截的阶段不受影响。
		 *  m0.140：分隔符前后各加一个空格，最长词形变成 `开发 · 进行中`（六个字 + 两个空格 + 图标槽），
		 *  104 装不下 → 116。 */
		const LIST_COLUMN_PX = Object.freeze({ id: 110, status: 116, executor: 104, ops: 40 });
		const LIST_COLUMN_SETS = Object.freeze({
			active: Object.freeze([
				Object.freeze({ key: "id", label: "ID", width: LIST_FIXED_ID_COLUMN }),
				Object.freeze({ key: "title", label: "标题", width: LIST_FIXED_TITLE_COLUMN }),
				Object.freeze({ key: "status", label: "状态", width: LIST_FIXED_STATUS_COLUMN }),
				Object.freeze({ key: "executor", label: "执行者", width: LIST_FIXED_EXECUTOR_COLUMN }),
				Object.freeze({ key: "ops", label: "", width: LIST_FIXED_OPS_COLUMN })
			])
		});
		function listSectionOf() {
			return "active";
		}
		function listColumnsOf() {
			return LIST_COLUMN_SETS.active;
		}
		function listHeadersOf() {
			return listColumnsOf().map((column) => column.label);
		}
		/** 窄屏把状态徽标并进标题行的阈值（**容器宽度**，不是视口）：< 1000 收起整列、徽标内联。
		 *  两档验收宽度（720 / 900）都在内联侧，1200 在独立列侧；边界取 1000 便于断言。 */
		const LIST_STATUS_COLLAPSE_MAX_PX = 999;
		/** 状态放在哪：`column`（独立列，缺省）/ `inline`（标题行尾）。宽度缺省或非正数 ⇒ 独立列，
		 *  单独渲染 `TaskList`（面板用例、评审工具）因此逐像素沿用宽屏形态。 */
		function listStatusPlacementOf(width) {
			const total = Number(width);
			if (!(total > 0)) return "column";
			return total <= LIST_STATUS_COLLAPSE_MAX_PX ? "inline" : "column";
		}
		function inlineFullLabelOf(width) {
			const total = Number(width);
			return total > 0 && total >= LIST_INLINE_FULL_LABEL_MIN_PX;
		}
		/** 按落点取列集合：`inline` 时把 `status` 整列去掉 —— 网格模板由列集合 join 出来，
		 *  所以列没了轨道也没了。**不做**「保留列 + display:none」：那样宽度不释放，等于没省。 */
		function phoneCompactViewportOf() {
			if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
			try {
				return window.matchMedia(`(pointer: coarse) and (max-width: ${LIST_MOBILE_MAX_WIDTH_PX}px)`).matches === true;
			} catch {
				return false;
			}
		}
		function listColumnsFor(section, placement = "column", width = null, mobile = false) {
			const columns = listColumnsOf();
			if (placement !== "inline") return columns;
			const phone = mobile === true;
			const narrow = phone && Number(width) > 0 && Number(width) <= LIST_INLINE_ULTRA_MAX_PX;
			return columns
				.filter((column) => column.key !== "status" && column.key !== "executor")
				.map((column) => column.key === "id"
					? { ...column, width: phone ? (narrow ? LIST_INLINE_COMPACT_ID_COLUMN : LIST_INLINE_ID_COLUMN) : LIST_FIXED_ID_COLUMN }
					: column.key === "ops"
						? { ...column, width: LIST_INLINE_OPS_COLUMN }
						: column);
		}
		function listGridTemplateOf(section, nodes, placement = "column", width = null, mobile = false) {
			return listColumnsFor(listSectionOf(), placement, width, mobile).map((column) => column.width).join(" ");
		}
		/** 标题列在给定表格宽度下占多少（测试与人工核对共用这一个口径）。 */
		function listTitleShareOf(section, width, placement = "column", mobile = false) {
			const columns = listColumnsFor(section, placement, width, mobile);
			const fixed = columns
				.filter((column) => column.key !== "title")
				.reduce((sum, column) => {
					const match = /^minmax\(0,\s*([\d.]+)px\)$/.exec(String(column.width));
					return sum + (match ? Number(match[1]) : 0);
				}, 0);
			const gaps = Math.max(0, columns.length - 1) * LIST_GAP_PX;
			const total = Number(width);
			if (!(total > 0)) return 0;
			return Math.max(0, total - fixed - gaps) / total;
		}
		/** 表格在容器宽度 W 下的布局读数（测试断言「无横向滚动」的口径）：
		 *  每列都是 `minmax(0, …)` ⇒ 列可以被压到 0，表格恒等于容器宽；
		 *  唯一压不下去的是列间距。`overflow` 为真就等于「会出横向滚动」。 */
		function listLayoutOf(section, width, placement = "column", mobile = false) {
			const columns = listColumnsFor(section, placement, width, mobile);
			const gaps = Math.max(0, columns.length - 1) * LIST_GAP_PX;
			const total = Number(width);
			const compressible = columns.every((column) => String(column.width).startsWith("minmax(0,"));
			return { layoutWidth: Math.max(0, total), minContentWidth: gaps, overflow: !compressible || gaps > total };
		}

		const DEFAULT_VIEW = "tree";
		function normalizeViewOf(view) {
			return view === "flat" ? "flat" : "tree";
		}

		/** 行菜单三个动作的判定：**能点不能点不在菜单上表达**，点下去再由弹窗讲「为什么不能 + 下一步怎么办」。
		 *  判据本身与 `ops` / 权限那份同源（归档只认整棵 L1 树、删除只认叶子且非进行中、挂起要理由且不在收件箱上），
		 *  这里只负责把它翻成人话；`reason` 与 `next` 两段都要单独能读懂，不写错误码这类实现词。 */
		function archivePlanOf(node) {
			if (!node) return { ok: false, reason: "这一行已经不在当前列表里了", next: "刷新列表后再试" };
			if (node.section === "archived") return { ok: false, reason: "这一行不在当前活跃板上", next: "刷新列表后再试" };
			if ((node.parentId ?? null) !== null) return { ok: false, reason: "归档的单位是整棵 L1 树，这一行只是其中的一层", next: "到它所在的场景行上归档，会把这一行一起带走" };
			if (node.removed === true) return { ok: false, reason: "这一行已经作废了", next: "作废的行不参与归档，也不用再归档" };
			if (isMailboxNode(node)) return { ok: false, reason: "收件箱行不参与归档", next: "收件箱只是收事的地方；要归档请选它的子项或所在场景" };
			if (!isSettledNode(node)) return { ok: false, reason: "这一行还没收口", next: "等它做完再来归档；还在推进的活不该离开活跃板" };
			if (isPendingReview(node)) return { ok: false, reason: "这一行还在待验收", next: "先验收或驳回，再归档" };
			return { ok: true, reason: "", next: "" };
		}

		/** 能不能归档（导出给用例）：与行菜单同一份判定。 */
		function canArchiveNode(node) {
			return archivePlanOf(node).ok;
		}

		/** 能不能删除（软删）：与 `ops.removeNode` 的拒绝同源 —— 叶子、且不是「进行中」。
		 *  已收口不再挡：删除是软删，作废后节点与它的历史仍在板文件里、`detail` 仍取得到。
		 *  「还有活节点引用它的产物」（`ref-referenced`）面板判不了（行数据不带 refs），交给服务端拒、把原话带回来。 */
		function removePlanOf(node) {
			if (!node) return { ok: false, reason: "这一行已经不在当前列表里了", next: "刷新列表后再试" };
			if (node.section === "archived") return { ok: false, reason: "这一行不在当前活跃板上", next: "刷新列表后再试" };
			if (node.removed === true) return { ok: false, reason: "这一行已经作废了", next: "作废的行不能再删一次" };
			const children = Number(node.childCount ?? 0);
			if (children > 0) return { ok: false, reason: `这一行还有 ${children} 个子节点`, next: "先把子节点收口或移走，再删这一行" };
			if (node.status === "inprocess") return { ok: false, reason: "这一行正在进行中", next: "先让它停手（等执行方交活或打回），再删" };
			return { ok: true, reason: "", next: "" };
		}

		/** 行菜单「挂起」的可用性：与 `/tasks/set` 的 `field="block"` 同源 —— 服务端要求理由有效文本，
		 *  收件箱行不表达受阻，归档行与已作废行写不进去。
		 *  已挂起的行不在这里覆盖理由：那会静默改掉上一次「在等什么」，解除与改由详情页负责。 */
		function blockPlanOf(node) {
			if (!node) return { ok: false, reason: "这一行已经不在当前列表里了", next: "刷新列表后再试" };
			if (node.section === "archived") return { ok: false, reason: "这一行不在当前活跃板上", next: "刷新列表后再试" };
			if (node.removed === true) return { ok: false, reason: "这一行已经作废了", next: "作废的行不能再挂起" };
			if (isMailboxNode(node)) return { ok: false, reason: "收件箱行不表达受阻", next: "收件箱只是收事的地方；真要等人，请在它的子项上挂起" };
			if (node.block === true) return { ok: false, reason: "这一行已经在挂起中", next: "要改理由或解除，打开详情页做 —— 解除要写清为什么可以继续" };
			return { ok: true, reason: "", next: "" };
		}

		/** 行菜单「完成」的可用性：只收口 L1 场景流程（flow=scenario）的交付阶段（stage=delivery）。
		 *  开发阶段由团队提交进入交付；交付阶段只能由用户在面板点完成。 */
		function completePlanOf(node) {
			if (!node) return { ok: false, reason: "这一行已经不在当前列表里了", next: "刷新列表后再试" };
			if (node.section === "archived" || node.removed === true) return { ok: false, reason: "这一行已经不在当前活跃板上了", next: "刷新列表后再试" };
			if (node.flow !== "scenario" || node.stage !== "delivery") return { ok: false, reason: "任务不在交付阶段", next: "开发完成后由团队提交进入交付，再由你点完成" };
			if (node.status === "completed") return { ok: false, reason: "任务已经完成", next: "已完成的交付不需要再点一次" };
			if (node.block === true) return { ok: false, reason: "任务挂起中", next: "先解除挂起再完成" };
			return { ok: true, reason: "", next: "" };
		}

		/** 底层工种三值（m0.101：`verify` 退场 —— 验收是 `imp` 流程的第二阶段）。
		 *  **显示名与「工种不能再挂子节点」的判定都从这一处派生**，各写一份的分叉最难查。 */
		const WORK_KINDS = Object.freeze(["analysis", "impl", "report"]);

		/** 已退场的 kind（m0.101）：存量节点还在板上，显示名与「不能再挂子节点」的判定要继续认它。 */
		const LEGACY_KINDS = Object.freeze(["verify"]);
		const isWorkKind = (kind) => WORK_KINDS.includes(kind) || LEGACY_KINDS.includes(kind);

		/** 内建默认的 kind 显示名（m0.98.4；m0.101 起各叫各的）：**与 `src/kind-labels.js` 的
		 *  `DEFAULT_KIND_LABELS` 同内容**。服务端随响应下发同一份表；这里是「没下发」时的兜底。 */
		const DEFAULT_KIND_LABELS = Object.freeze({
			display: Object.freeze({
				scenario: "场景",
				project: "场景",
				module: "模块",
				analysis: "调研",
				impl: "实现",
				report: "汇报",
				verify: "验收"
			}),
			choice: Object.freeze({ impl: "实现", report: "汇报" })
		});

		/** 服务端下发的 `{ display, choice }` → 两张表各自与默认合并（下发优先，缺项回落默认）。
		 *  **两张表分开合**：行内显示名与下拉措辞是两套词汇，合成一张会让下拉出现三个「任务」。 */
		function kindLabelTableOf(kindLabels) {
			const display = kindLabels?.display && typeof kindLabels.display === "object" ? kindLabels.display : null;
			const choice = kindLabels?.choice && typeof kindLabels.choice === "object" ? kindLabels.choice : null;
			return {
				display: { ...DEFAULT_KIND_LABELS.display, ...(display ?? {}) },
				choice: { ...DEFAULT_KIND_LABELS.choice, ...(choice ?? {}) }
			};
		}

		/** 行内 / 详情里的 kind 显示名（m0.96）。**兜底原样显示原值**：kind 可以扩展，
		 *  静默吞成「任务」会让界面再也看不出它是什么。`kindLabelTable` 缺省时用内建默认表。 */
		function kindLabelOf(kind, kindLabelTable = null) {
			if (!kind) return "—";
			const table = kindLabelTable?.display ?? DEFAULT_KIND_LABELS.display;
			return table[kind] ?? String(kind);
		}

		/** 触控目标最小尺寸（iOS HIG）：捕获带与关闭按钮都按它兜底。 */
		/** 面板只在这些预设下自动出现（协议模式 / dev-team / 标准模式都不该看到团队面板）。
		 *  客户端插件没有 config 通道，白名单写死在 bundle 里是最小实现。 */
		const PANEL_PRESETS = Object.freeze(["moss-team"]);
		/** 预设 → 是否允许面板。`null`（老会话没有该投影）按「非 moss-team」处理，避免任何未知预设都显示面板。
		 *  `readerAvailable === false` 表示客户端拿不到会话投影（服务缺失），此时放行并交给 body 兜底，
		 *  绝不因为「读不到」就把老 moss-team 会话的面板全关掉。 */
		function panelPresetPlan({ preset = null, readerAvailable = true } = {}) {
			if (!readerAvailable) return { allow: true, reason: "preset-source-missing" };
			const value = typeof preset === "string" ? preset : null;
			if (value === null) return { allow: false, reason: "preset-unknown" };
			return PANEL_PRESETS.includes(value) ? { allow: true, reason: `preset:${value}` } : { allow: false, reason: `preset:${value}` };
		}
		/** 从会话快照里取 agentPreset（客户端投影，wire view 已开放）。 */
		function presetOfSessionState(state, sessionId) {
			const entry = state?.byId?.[sessionId];
			const value = entry?.projectionValues?.agentPreset;
			return typeof value === "string" ? value : null;
		}
		const COOPERATIVE_DEFAULT_TTL_MS = 60 * 60 * 1000;
		const COOPERATIVE_ENDPOINT = "/moss-team/cooperative-mode";
		function cooperativeRootIdOf({ sessionId = null, sessions = null } = {}) {
			const id = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!id) return null;
			try {
				if (typeof sessions?.subagentAddress === "function" && sessions.subagentAddress(id)) return null;
			} catch { /* ignore address lookup failures */ }
			const snapshot = teamModelListSnapshotOf(sessions?.list ?? sessions);
			if (!snapshot) return id;
			const row = snapshot.byId?.[id];
			if (!row) return id;
			if (row.parentId) return null;
			if (row.origin === "subagent" || row.origin === "addressed-child" || row.isSubagent === true) return null;
			return id;
		}
		function cooperativeTimeMsOf(value) {
			if (typeof value === "number" && Number.isFinite(value)) return value;
			if (typeof value === "string" && value.trim() !== "") {
				const numeric = Number(value);
				if (Number.isFinite(numeric)) return numeric;
				const parsed = Date.parse(value);
				if (Number.isFinite(parsed)) return parsed;
			}
			return null;
		}
		function cooperativeRemainingMsOf(expiresAt, now) {
			const expires = cooperativeTimeMsOf(expiresAt);
			if (expires === null) return null;
			const serverNow = cooperativeTimeMsOf(now);
			const base = serverNow === null ? Date.now() : serverNow;
			return expires - base;
		}
		async function cooperativeRequestOf(fetchImpl, sessionId, method = "GET", enabled = undefined, signal = undefined) {
			const rootId = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!rootId) throw new Error("缺少团队根会话");
			const caller = fetchImpl ?? (typeof fetch === "function" ? fetch : null);
			if (typeof caller !== "function") throw new Error("当前环境不支持网络请求");
			const upper = String(method || "GET").toUpperCase();
			const url = upper === "POST" ? COOPERATIVE_ENDPOINT : `${COOPERATIVE_ENDPOINT}?sessionId=${encodeURIComponent(rootId)}`;
			const init = { method: upper, credentials: "same-origin", cache: "no-store" };
			if (signal !== undefined) init.signal = signal;
			if (upper === "POST") {
				init.headers = { "Content-Type": "application/json" };
				init.body = JSON.stringify({ sessionId: rootId, enabled: enabled === true });
			}
			const response = await caller(url, init);
			let payload = null;
			try { payload = await response.json(); } catch { payload = null; }
			if (!response || response.ok !== true || !payload || payload.ok !== true || !payload.state) {
				const message = payload?.error?.message || (response && response.status ? `HTTP ${response.status}` : "响应无效");
				throw new Error(message);
			}
			return payload;
		}
		const TOUCH_MIN = 44;
		const COOPERATIVE_FEEDBACK_MS = 7000;
		const COOPERATIVE_FEEDBACK_ON_TEXT = "用户开启了协同模式，务必按照协同模式指南进行协同。";
		const COOPERATIVE_FEEDBACK_OFF_TEXT = "用户关闭了协同模式，目前无法及时响应，请团队自行进行迭代。";
		function cooperativeFeedbackOf(kind, state = {}, now = null) {
			if (kind !== "on" && kind !== "off" && kind !== "expired") return null;
			const on = kind === "on";
			const title = on ? "协同模式已开启" : kind === "expired" ? "协同模式已到期自动关闭" : "协同模式已关闭";
			const description = on ? "团队会在下一次模型请求时收到开启提示。" : "团队会在下一次模型请求时收到关闭提示。";
			const quote = on ? COOPERATIVE_FEEDBACK_ON_TEXT : COOPERATIVE_FEEDBACK_OFF_TEXT;
			let meta = null;
			if (on) {
				const ttl = Number(state?.ttlMs);
				const ttlMinutes = Number.isFinite(ttl) && ttl > 0 ? Math.max(1, Math.round(ttl / 60000)) : null;
				const remaining = cooperativeRemainingMsOf(state?.expiresAt, now);
				const remainingMinutes = remaining === null ? null : Math.max(0, Math.ceil(remaining / 60000));
				if (ttlMinutes !== null && remainingMinutes !== null) meta = `有效期约 ${ttlMinutes} 分钟（剩余约 ${remainingMinutes} 分钟）`;
				else if (remainingMinutes !== null) meta = `剩余约 ${remainingMinutes} 分钟`;
				else if (ttlMinutes !== null) meta = `有效期约 ${ttlMinutes} 分钟`;
			}
			return { kind, title, description, meta, quote, mark: on ? "✓" : kind === "expired" ? "!" : "i" };
		}
		const COOPERATIVE_SNAPSHOT_SOURCE_KIND = "moss-team-cooperative-mode";
		const COOPERATIVE_SNAPSHOT_NODE_KIND = "moss-cooperative-snapshot";
		const COOPERATIVE_SNAPSHOT_CONTEXT_ID = "moss-team-cooperative-mode";
		const COOPERATIVE_SNAPSHOT_KNOWN_FORMS = Object.freeze(["instructions", "catalog", "snapshot", "notice", "relay", "recall"]);
		let cooperativeSnapshotRegistration = { status: "idle", error: null };
		function cooperativeSnapshotSurfaceKindOf(op) {
			if (op === "append") return "append";
			if (!op || typeof op !== "object" || Array.isArray(op)) return null;
			const keys = Object.keys(op);
			if (keys.length !== 3 || !Object.prototype.hasOwnProperty.call(op, "op") || !Object.prototype.hasOwnProperty.call(op, "startSeq") || !Object.prototype.hasOwnProperty.call(op, "endSeq")) return null;
			if (op.op !== "replace") return null;
			const validSeq = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
			if (!validSeq(op.startSeq) || !validSeq(op.endSeq) || op.startSeq > op.endSeq) return null;
			return "replace";
		}
		function cooperativeSnapshotFormOf(source) {
			const form = source && typeof source === "object" && typeof source.form === "string" && source.form.length > 0 ? source.form : null;
			return form !== null && COOPERATIVE_SNAPSHOT_KNOWN_FORMS.includes(form) ? form : null;
		}
		function cooperativeSnapshotStateOfEvent(event) {
			try {
				if (!event || typeof event !== "object" || event.type !== "user/message") return null;
				if (cooperativeSnapshotSurfaceKindOf(event.surfaceOp) === null) return null;
				const data = event.data;
				if (!data || typeof data !== "object") return null;
				const source = data.source;
				if (!source || typeof source !== "object" || source.kind !== COOPERATIVE_SNAPSHOT_SOURCE_KIND) return null;
				const seq = typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : 0;
				const time = typeof event.time === "number" && Number.isFinite(event.time) ? event.time : 0;
				return {
					kind: "context",
					seq,
					time,
					content: Array.isArray(data.content) ? data.content : [],
					source,
					producer: { role: "inject", label: COOPERATIVE_SNAPSHOT_SOURCE_KIND },
					form: cooperativeSnapshotFormOf(source)
				};
			} catch {
				return null;
			}
		}
		function cooperativeSnapshotReplacementOf(event) {
			return cooperativeSnapshotStateOfEvent(event);
		}
		function cooperativeSnapshotOf(event) {
			return cooperativeSnapshotStateOfEvent(event);
		}
		function cooperativeSnapshotFallbackStateOf(event) {
			const seq = event && typeof event.seq === "number" && Number.isFinite(event.seq) ? event.seq : 0;
			const time = event && typeof event.time === "number" && Number.isFinite(event.time) ? event.time : 0;
			return {
				kind: "context",
				seq,
				time,
				content: [],
				source: { kind: COOPERATIVE_SNAPSHOT_SOURCE_KIND, form: "snapshot", sections: [] },
				producer: { role: "inject", label: COOPERATIVE_SNAPSHOT_SOURCE_KIND },
				form: "snapshot"
			};
		}
		function cooperativeViewNodeOf(context) {
			const state = context && context.state;
			if (!state || typeof state !== "object") return null;
			const matches = context && Array.isArray(context.matches) ? context.matches : [];
			const latest = matches.length > 0 ? matches[matches.length - 1] : null;
			const location = latest && latest.location ? latest.location : (context && context.start && context.start.location ? context.start.location : { kind: "unresolved" });
			const anchorSeq = typeof state.seq === "number" && Number.isFinite(state.seq) ? state.seq : (latest && latest.event && typeof latest.event.seq === "number" ? latest.event.seq : 0);
			return {
				key: context.key,
				kind: "context",
				id: context.id,
				target: "chat",
				anchorSeq,
				location,
				visibility: "visible",
				data: state
			};
		}
		const COOPERATIVE_SNAPSHOT_DEFINITION = Object.freeze({
			kind: COOPERATIVE_SNAPSHOT_NODE_KIND,
			target: "chat",
			match(event) {
				return cooperativeSnapshotStateOfEvent(event) === null ? null : { id: COOPERATIVE_SNAPSHOT_CONTEXT_ID, role: "start", exclusive: true };
			},
			start(_context, match) {
				return cooperativeSnapshotStateOfEvent(match && match.event) ?? cooperativeSnapshotFallbackStateOf(match && match.event);
			},
			update(context, match) {
				const next = cooperativeSnapshotStateOfEvent(match && match.event);
				const previous = context && context.state;
				if (next === null) return previous ?? cooperativeSnapshotFallbackStateOf(match && match.event);
				if (previous && typeof previous.seq === "number" && next.seq < previous.seq) return previous;
				return next;
			},
			buildViewNode(context) {
				return cooperativeViewNodeOf(context);
			}
		});
		function cooperativeConversationServiceOf(ctx) {
			if (!ctx || typeof ctx !== "object") return null;
			try {
				if (ctx.uiConversation && typeof ctx.uiConversation === "object") return ctx.uiConversation;
			} catch { /* optional service */ }
			try {
				if (typeof ctx.get === "function") {
					const service = ctx.get("uiConversation");
					if (service && typeof service === "object") return service;
				}
			} catch { /* optional service */ }
			return null;
		}
		function cooperativeSnapshotRegistrationOf() {
			return { status: cooperativeSnapshotRegistration.status, error: cooperativeSnapshotRegistration.error };
		}
		function registerCooperativeSnapshotConversation(ctx) {
			const service = cooperativeConversationServiceOf(ctx);
			if (!service) {
				if (cooperativeSnapshotRegistration.status === "idle") cooperativeSnapshotRegistration = { status: "unavailable", error: null };
				return false;
			}
			try {
				const events = service.events;
				if (!events || typeof events.register !== "function") {
					cooperativeSnapshotRegistration = { status: "unavailable", error: "uiConversation.events.register is unavailable" };
					return false;
				}
				events.register(COOPERATIVE_SNAPSHOT_DEFINITION);
				cooperativeSnapshotRegistration = { status: "registered", error: null };
				return true;
			} catch (error) {
				cooperativeSnapshotRegistration = { status: "failed", error: String(error && error.message ? error.message : error) };
				return false;
			}
		}
		/** 右滑关闭阈值：位移 ≥80px，或快速滑动（速度 ≥0.5px/ms，位移 ≥24px）。 */
		const SWIPE_CLOSE_PX = 80;
		const SWIPE_CLOSE_VELOCITY = 0.5;
		const SWIPE_FAST_MIN_PX = 24;

		const color = {
			primary: "var(--dsw-alias-label-primary, #1a1a2e)",
			secondary: "var(--dsw-alias-label-secondary, #555)",
			caption: "var(--dsw-alias-label-caption, #888)",
			border: "var(--dsw-alias-border-l1, #e2e8f0)",
			// 控件边界借 `label-tertiary` 当色，是因为 border 族在两套主题下都到不了 3:1（明 1.45 / 暗 2.50 已是整族上限）。
			// 它只许给非文本元素：边框、分隔线、焦点环；文字一律 `secondary` —— 明色 3.71 撑不住正文的 4.5。
			edge: "var(--dsw-alias-label-tertiary, #81858c)",
			// 警示边框：宿主 `state-warn-primary` 单用明色只有 2.15，往 `label-primary` 混一档才过 3:1（明 4.95 / 暗 11.25）。
			warning: "color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 60%, var(--dsw-alias-label-primary, #1a1a2e))",
			bg: "var(--dsw-alias-bg-layer-2)",
			soft: "var(--dsw-alias-bg-layer-1, #f7f8fa)",
			danger: "var(--dsw-alias-state-error-primary, #c0392b)"
		};

		// m0.62.33：字号 / 行高统一成常量表（组件里不再写裸数字），两张表都冻结。
		const FONT_SIZE = Object.freeze({ tag9: "9px", micro10: "10px", xs11: "11px", xxs12: "12px", xs13: "13px", s14: "14px", title15: "15px", base16: "16px", l18: "18px", xl24: "24px", hero: "clamp(20px, 6vw, 30px)" });
		const LINE_HEIGHT = Object.freeze({ tag14: "14px", caption16: "16px", label17: "17px", base18: "18px", body20: "20px", text22: "22px", title26: "26px", hero32: "32px", tight: "1", heroTight: "1.1", packed: 1.5, prose: 1.6, markdown: 1.68 });
		const buttonBase = { boxSizing: "border-box", height: "28px", borderRadius: "4px", fontSize: FONT_SIZE.xs13, padding: "0 12px", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "4px", lineHeight: LINE_HEIGHT.tight, fontFamily: "inherit", cursor: "pointer" };
		const BUTTON_NEUTRAL = Object.freeze({ border: `1px solid ${color.border}`, background: color.soft, color: color.primary, fontWeight: 500 });
		const BUTTON_SELECTED = Object.freeze({ border: `1px solid ${color.primary}`, background: color.primary, color: color.bg, fontWeight: 600 });
		const styles = {
			root: {
				position: "relative",
				isolation: "isolate",
				boxSizing: "border-box",
				display: "flex",
				flexDirection: "column",
				height: "100%",
				minHeight: 0,
				overflow: "hidden",
				padding: "20px 24px",
				color: color.primary,
				fontSize: FONT_SIZE.s14,
				lineHeight: LINE_HEIGHT.text22
			},
			buttonBase,
			body: {
				display: "flex",
				flexDirection: "column",
				flex: "1 1 auto",
				minHeight: 0,
				overflow: "hidden"
			},
			bodyContent: {
				display: "flex",
				flexDirection: "column",
				flex: "1 1 auto",
				minHeight: 0,
				overflow: "hidden"
			},
			header: {
				display: "flex",
				alignItems: "center",
				justifyContent: "space-between",
				flexWrap: "wrap",
				gap: "12px",
				marginBottom: "16px",
				flex: "0 0 auto"
			},
			headerControls: {
				display: "flex",
				alignItems: "center",
				justifyContent: "flex-end",
				flexWrap: "wrap",
				gap: "8px",
				marginLeft: "auto"
			},
			buttonActive: { ...BUTTON_SELECTED },
			cooperativeButton: { position: "relative", boxSizing: "border-box", height: "28px", borderRadius: "6px", padding: "0 12px", display: "inline-flex", alignItems: "center", justifyContent: "center", background: "var(--moss-coop-bg)", color: "var(--moss-coop-fg)", border: "1px solid var(--moss-coop-border)", boxShadow: "var(--moss-coop-shadow)", fontWeight: 500, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.tight, fontFamily: "inherit", cursor: "pointer", flex: "0 0 auto", whiteSpace: "nowrap", isolation: "isolate", overflow: "hidden" },
			cooperativeLabel: { position: "relative", zIndex: 1, display: "inline-block", whiteSpace: "nowrap" },
			listToolbar: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px", flex: "0 0 auto", minWidth: 0 },
			listToolGroup: { boxSizing: "border-box", height: "var(--moss-list-control-height, 28px)", display: "inline-flex", alignItems: "center", gap: "2px", padding: "1px", border: `1px solid ${color.border}`, borderRadius: "6px", background: color.soft, flex: "0 0 auto" },
			listToolButton: { boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "0 0 auto", width: "28px", minWidth: "28px", height: "calc(var(--moss-list-control-height, 28px) - 4px)", padding: 0, ...BUTTON_NEUTRAL, borderRadius: "6px" },
			listToolButtonActive: { boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flex: "0 0 auto", width: "28px", minWidth: "28px", height: "calc(var(--moss-list-control-height, 28px) - 4px)", padding: 0, ...BUTTON_SELECTED, borderRadius: "6px" },
			title: { margin: 0, fontSize: FONT_SIZE.l18, fontWeight: 600, lineHeight: LINE_HEIGHT.title26 },

			button: { ...buttonBase, ...BUTTON_NEUTRAL },
			grid: {
				display: "grid",
				gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
				gap: "10px",
				marginBottom: "18px"
			},
			card: {
				border: `1px solid ${color.border}`,
				borderRadius: "4px",
				background: color.soft,
				padding: "12px 14px",
				minWidth: 0
			},
			cardLabel: { color: color.secondary, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			cardValue: { fontSize: FONT_SIZE.xl24, fontWeight: 600, lineHeight: LINE_HEIGHT.hero32, marginTop: "2px" },
			heroGrid: {
				display: "grid",
				gridTemplateColumns: "repeat(6, minmax(0, 1fr))",
				gap: "10px",
				marginBottom: "12px"
			},
			heroGridNarrow: { gridTemplateColumns: "repeat(3, minmax(0, 1fr))" },
			boardWarning: { display: "flex", flexDirection: "column", gap: "2px", margin: "0 0 8px", padding: "6px 10px", border: `1px solid ${color.danger}`, borderRadius: "4px", background: color.soft, color: color.danger },
			filtersCompact: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", overflowX: "auto", overflowY: "hidden", maxWidth: "100%", gap: "6px", paddingBottom: "0px" },
			heroCard: {
				border: `1px solid ${color.border}`,
				borderRadius: "4px",
				background: color.soft,
				padding: "12px 12px",
				minWidth: 0,
				display: "flex",
				flexDirection: "column",
				gap: "2px"
			},
			heroLabel: {
				color: color.secondary,
				fontSize: FONT_SIZE.xxs12,
				lineHeight: LINE_HEIGHT.label17,
				overflowWrap: "anywhere"
			},
			heroValue: {
				fontSize: FONT_SIZE.hero,
				fontWeight: 700,
				lineHeight: LINE_HEIGHT.heroTight,
				whiteSpace: "nowrap",
				fontVariantNumeric: "tabular-nums"
			},
			sectionTitle: { fontSize: FONT_SIZE.s14, fontWeight: 600, margin: "0 0 8px" },
			note: { color: color.caption, fontSize: FONT_SIZE.xxs12, marginTop: "12px" },
			empty: {
				border: `1px dashed ${color.edge}`,
				borderRadius: "4px",
				padding: "28px 16px",
				textAlign: "center",
				color: color.secondary
			},
			footer: { color: color.caption, fontSize: FONT_SIZE.xxs12, marginTop: "18px", flex: "0 0 auto" },
			listSection: {
				marginTop: "22px",
				display: "flex",
				flexDirection: "column",
				flex: "1 1 auto",
				minHeight: 0,
				overflow: "visible"
			},
			menu: { position: "absolute", zIndex: 10001, minWidth: "180px", background: color.bg, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "4px", boxShadow: "0 8px 24px rgba(0,0,0,.2)" },
			menuItem: { display: "block", width: "100%", textAlign: "left", border: 0, borderRadius: "4px", background: "transparent", color: color.primary, padding: "7px 10px", fontSize: FONT_SIZE.xxs12, cursor: "pointer" },
			menuItemDisabled: { color: color.caption, cursor: "not-allowed", opacity: 0.65 },
			menuItemDanger: { color: color.danger, fontWeight: 600 },
			modalOverlay: { position: "absolute", inset: 0, zIndex: 10002, background: "color-mix(in srgb, currentColor 35%, transparent)", display: "flex", alignItems: "center", justifyContent: "center", padding: "12px" },
			modal: { boxSizing: "border-box", width: "min(360px, calc(100% - 0px))", maxHeight: "calc(100% - 24px)", overflow: "auto", background: color.bg, color: color.primary, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "16px", display: "flex", flexDirection: "column", gap: "10px" },
			modalTitle: { margin: 0, fontSize: FONT_SIZE.title15 },
			modalLabel: { display: "flex", flexDirection: "column", gap: "4px", fontSize: FONT_SIZE.xxs12, color: color.secondary },
			modalInput: { height: "32px", boxSizing: "border-box", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20, padding: "0 10px", fontFamily: "inherit" },
			// 弹窗里的多行理由框：撑满内容区、默认三行高、允许纵向拖拽。与单行 modalInput 同一套边框与字号。
			modalTextarea: { boxSizing: "border-box", width: "100%", minHeight: "64px", resize: "vertical", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20, padding: "8px 10px", fontFamily: "inherit" },
			selectInput: { height: "32px", boxSizing: "border-box", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20, padding: "0 30px 0 10px", fontFamily: "inherit", cursor: "pointer", appearance: "none", WebkitAppearance: "none", MozAppearance: "none", backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23888' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`, backgroundRepeat: "no-repeat", backgroundPosition: "right 10px center", backgroundSize: "10px 6px" },
			modalActions: { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" },
			// m0.63.389：宽度与列模板的 ops 列（40px）对齐，且 minWidth 归零 —— 以前写着 48px，
			// 固定列比列宽多 8px，窄容器下每行都会往外顶一截。
			rowOps: { display: "flex", justifyContent: "center", alignItems: "center", width: "100%", minWidth: 0, padding: 0, boxSizing: "border-box" },
			listHeader: {
				display: "flex",
				alignItems: "center",
				justifyContent: "flex-end",
				flexWrap: "wrap",
				gap: "8px",
				marginBottom: "8px",
				padding: "8px 0",
				flex: "0 0 auto",
				"--moss-list-control-height": "28px"
			},
			listTitle: { margin: 0, lineHeight: LINE_HEIGHT.text22, flex: "0 1 auto" },
			archiveTag: { color: color.caption, fontSize: FONT_SIZE.tag9, lineHeight: LINE_HEIGHT.tag14, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "0 3px", marginRight: "4px", flex: "0 0 auto" },
			// m34.5.3：事件流里「节点 id + 标题」是个可点链接（点开详情抽屉），但不抢视觉。
			linkButton: { border: "none", background: "transparent", padding: 0, font: "inherit", color: color.accent ?? color.primary, cursor: "pointer", textAlign: "left" },
			// m34.5.2：已作废标签（只在服务端把该行标成 removed 时出现；灰显，与「归档根」区分开）
			removedTag: { color: color.caption, fontSize: FONT_SIZE.tag9, lineHeight: LINE_HEIGHT.tag14, border: `1px dashed ${color.border}`, borderRadius: "4px", padding: "0 3px", marginRight: "4px", flex: "0 0 auto", textDecoration: "line-through" },
			treeToggle: {
				border: "none",
				background: "transparent",
				color: "inherit",
				cursor: "pointer",
				padding: 0,
				margin: "-3px 0",
				width: "24px",
				height: "24px",
				flex: "0 0 24px",
				display: "inline-flex",
				alignItems: "center",
				justifyContent: "center",
				borderRadius: "4px"
			},
			treeIconBox: { width: "16px", height: "16px", display: "inline-flex", alignItems: "center", justifyContent: "center" },
			treeLeafSlot: { width: "24px", height: "24px", flex: "0 0 24px", display: "inline-block", margin: "-3px 0" },
			filters: {
				display: "flex",
				flexWrap: "wrap",
				justifyContent: "flex-end",
				alignItems: "center",
				gap: "8px",
				marginLeft: "auto",
				maxWidth: "100%",
				flex: "0 1 auto"
			},
			activityWrap: {
				position: "relative",
				display: "inline-flex",
				alignItems: "stretch",
				flex: "none",
				height: "var(--moss-list-control-height, 28px)",
				boxSizing: "border-box",
				border: BUTTON_NEUTRAL.border,
				borderRadius: "6px",
				background: BUTTON_NEUTRAL.background,
				color: BUTTON_NEUTRAL.color,
				fontWeight: BUTTON_NEUTRAL.fontWeight
			},
			activityWrapActive: { ...BUTTON_SELECTED },
			activityMain: {
				...buttonBase,
				height: "100%",
				padding: "0 8px 0 12px",
				border: "none",
				borderRadius: "5px 0 0 5px",
				color: "inherit",
				fontWeight: "inherit",
				gap: 0,
				whiteSpace: "nowrap"
			},
			activityMainActive: { fontWeight: BUTTON_SELECTED.fontWeight },
			activityMainLabel: { display: "inline-block" },
			activityCount: { display: "inline-block", marginLeft: "3px", fontWeight: 400, color: color.secondary, fontVariantNumeric: "tabular-nums" },
			activityCaret: {
				...buttonBase,
				width: "34px",
				minWidth: "34px",
				height: "100%",
				padding: 0,
				border: "none",
				borderLeft: `1px solid ${color.border}`,
				borderRadius: "0 5px 5px 0",
				color: "inherit",
				fontWeight: "inherit",
				gap: 0
			},
			activityChevron: { display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none", transition: "transform 120ms ease" },
			activityPopover: {
				position: "absolute",
				top: "calc(100% + 4px)",
				right: 0,
				zIndex: 10020,
				minWidth: "168px",
				maxWidth: "calc(100vw - 16px)",
				boxSizing: "border-box",
				padding: "4px",
				border: `1px solid ${color.border}`,
				borderRadius: "4px",
				background: color.bg,
				color: color.primary,
				boxShadow: "0 8px 24px rgba(0,0,0,.2)",
				display: "flex",
				flexDirection: "column",
				gap: "0"
			},
			activityOption: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				width: "100%",
				minHeight: "32px",
				boxSizing: "border-box",
				border: "1px solid transparent",
				borderRadius: "4px",
				color: color.primary,
				padding: "6px 8px",
				fontFamily: "inherit",
				fontSize: FONT_SIZE.xxs12,
				lineHeight: LINE_HEIGHT.base18,
				textAlign: "left",
				whiteSpace: "nowrap",
				cursor: "pointer"
			},
			activityOptionSelected: { background: color.soft, border: `1px solid ${color.border}`, fontWeight: 600 },
			activityCheck: {
				width: "15px",
				height: "15px",
				flex: "none",
				boxSizing: "border-box",
				display: "inline-flex",
				alignItems: "center",
				justifyContent: "center",
				border: `1px solid ${color.edge}`,
				borderRadius: "3px",
				fontSize: FONT_SIZE.xs11,
				lineHeight: LINE_HEIGHT.tight
			},
			activityCheckChecked: { background: color.primary, border: `1px solid ${color.primary}`, color: color.bg },
			activityOptionLabel: { flex: "1 1 auto" },
			activityOptionCount: { color: color.secondary, fontSize: FONT_SIZE.xs11, fontWeight: 400, fontVariantNumeric: "tabular-nums" },
			eventsMenuHeader: { display: "flex", alignItems: "center", gap: "4px", padding: "0 0 4px", marginBottom: "2px", borderBottom: `1px solid ${color.border}`, minWidth: 0 },
			eventsOptionGrid: { display: "flex", flexWrap: "wrap", gap: "6px", alignContent: "flex-start", minWidth: 0 },
			listScroll: {
				flex: "1 1 auto",
				minHeight: 0,
				// m0.63.389：列表永不横向滚 —— 各列都能压（见 LIST_COLUMN_SETS 的 minmax(0, …)），
				// 超长内容靠各单元格自己的省略号收口，所以这里直接关掉横向滚动。
				overflowX: "hidden",
				overflowY: "auto",
				paddingRight: "16px",
				boxSizing: "border-box"
			},
			// 事件视图（m34.5.9）：根吃满面板剩余高度，**只有事件流主体**滚 ——
			// 筛选条与「看全板」留在滚动区之外，长列表时操作条不跟着滚走。
			// 与抽屉事件区（m0.63.295 的「默认 5 条 + 展开才滚」）是两套口径：这里是面板内一屏滚，不折叠。
			eventsView: { display: "flex", flexDirection: "column", gap: "8px", flex: "1 1 auto", minHeight: 0, overflow: "hidden" },
			eventsScroll: {
				flex: "1 1 auto",
				minHeight: 0,
				maxHeight: "100%",
				overflowY: "auto",
				overflowX: "hidden",
				scrollbarWidth: "thin",
				scrollbarColor: `${color.border} transparent`,
				overscrollBehavior: "contain",
				paddingRight: "2px"
			},

			filter: {
				...buttonBase,
				height: "var(--moss-list-control-height, 28px)",
				...BUTTON_NEUTRAL,
				whiteSpace: "nowrap"
			},
			filterActive: { ...BUTTON_SELECTED },
			table: { borderTop: `1px solid ${color.border}`, width: "100%", maxWidth: "100%", minWidth: 0 },
			headRow: {
				display: "grid",
				gridTemplateColumns: "110px minmax(150px, 1fr) 78px 56px 110px 92px 48px",
				gap: "8px",
				padding: "8px 0",
				color: color.caption,
				fontSize: FONT_SIZE.xs11,
				borderBottom: `1px solid ${color.border}`
			},
			// 标题单元格（m0.63.182）：竖排「标题 / brief」，minWidth 0 让省略号在 grid 列内正常工作
			rowTitleCell: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 },
			/** 窄屏的标题行：标题在左、状态徽标在右（`space-between` 把它顶到列右缘）。
			 *  标题 span 自带 `min-width: 0` + 省略号 ⇒ 宽度不够时先截标题，徽标完整。 */
			rowTitleLine: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", minWidth: 0 },
			rowSuffix: { display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "4px", flex: "0 0 auto", marginLeft: "auto", minWidth: 0, textAlign: "right" },
			rowBrief: { display: "block", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "inherit", opacity: 0.6, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.tight },
			row: {
				display: "grid",
				gridTemplateColumns: "110px minmax(150px, 1fr) 78px 56px 110px 92px 48px",
				gap: "8px",
				alignItems: "center",
				padding: "8px 0",
				borderBottom: `1px solid ${color.border}`,
				minWidth: 0
			},
			rowId: { color: color.caption, fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: FONT_SIZE.xxs12, display: "flex", alignItems: "center", minWidth: 0 },
			rowIdText: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			reasonButton: { width: "12px", height: "12px", padding: 0, border: 0, background: "transparent", color: "inherit", display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "help", flex: "0 0 12px" },
			tooltip: { position: "absolute", zIndex: 10000, boxSizing: "border-box", background: color.primary, color: color.bg, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "8px 10px", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.packed, whiteSpace: "normal", wordBreak: "break-word", boxShadow: "0 6px 20px rgba(0,0,0,.28)", pointerEvents: "none" },

			rowTitle: { color: color.primary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			// m0.63.211：标题是 flex 行（图标 + 文字），居中对齐；省略号落在**文字**那一层，
			// 所以图标不会被裁、也不会随文字长度抖动（之前文字是裸文本 + 图标 inline，靠 vertical-align 对齐）。
			// `overflow: visible`：标题文字自己收口（`rowTitleText` 的 ellipsis + minWidth 0），这一层不再裁。
			// 裁着的话标题末尾 ⓘ 的命中区会被 22px 行内容带切掉上下各 1.67px，撑到 24 也点不到边缘。
			rowTitleClickable: { color: color.primary, display: "flex", alignItems: "center", gap: "4px", minWidth: 0, overflow: "visible", borderRadius: "4px" },
			// m0.96：`flex: 0 1 auto` —— 标题文字贴着内容收口，末尾的 ⓘ 才紧跟标题（`1 1 auto` 会把 ⓘ 顶到列右缘，
			// 短标题时会与文字脱开，看着像另一列的东西）。省略仍靠 `minWidth: 0` + overflow。
			rowTitleText: { flex: "0 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			badge: { borderRadius: "4px", padding: "1px 8px", fontSize: FONT_SIZE.xs11, textAlign: "center", whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "4px" },
			// 状态行的 chip（m0.63.295）：「状态」「受阻 / 等用户」「排队」「等 X」同高一档 24px，
			// 由状态行 flex + alignItems:center 摆在同一水平线上（以前是行内基线对齐，几个 chip 顶边差 1.5–2px）。
			// 字号与行高不在这里重复声明：渲染时叠在 `kvValue` 上取同一档（13px / 20px），
			// 与 295 之前的 `kvValue` 逐像素一致，也不给字号表多出一处无人认领的引用。
			statusRow: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" },
			statusChip: { boxSizing: "border-box", minHeight: "24px", padding: "0 8px" },
			// 标题行里的收件箱徽标：18×18 的方盒给信封留位，不撑高标题行或窄列。
			// 底色不在样式里：由注入样式表的 `MAILBOX_MARK_CSS` 按主题给（浅色衬底、深色透明）。
			mailboxBadge: { boxSizing: "border-box", width: "18px", height: "18px", flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", borderRadius: "4px" },
			/** 列表状态列的 chip 几何：水平内边距 + 圆角 + border-box（描边与文字色从 `statusToneOf` 取）。
			 *  `2px 11px` 是给 1px 描边留出的补偿：边框盒总尺寸与「3px 12px 无边框」逐像素一致。
			 *  内边距走面板既有的一档（6 / 8 / 10 / 12 / 14px），这里取 12px：文字两侧留白够、块不扁。
			 *  与 `statusChip` 分开：那个是抽屉状态行里 24px 高、与「受阻 / 排队」并排的档，这里是紧凑的一行字。 */
			statusTag: { boxSizing: "border-box", padding: "2px 11px", borderRadius: "4px", lineHeight: LINE_HEIGHT.tight },
			// 事件行的徽标列（m0.63.295）：定宽 + 文案左对齐 —— 「派单」2 字与「验收通过」4 字的徽标框同宽，
			// 徽标框左沿、徽标文字、下面「谁 · 时间」三条竖线因此落在同一列上。
			eventBadgeRow: { display: "flex", alignItems: "center", minHeight: "22px" },
			// 事件流头行（m34.5.14）：`<id> · <title>` 在左、`谁 · 时间` 在右，**一行**不换行。
			eventHeadRow: { display: "flex", alignItems: "baseline", gap: "8px", minHeight: "22px", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden" },
			eventHeadNode: { display: "inline-flex", alignItems: "baseline", gap: "4px", minWidth: 0, overflow: "hidden", whiteSpace: "nowrap", fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20 },
			eventHeadMeta: { marginLeft: "auto", flexShrink: 0, color: color.caption, fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, whiteSpace: "nowrap" },
			eventGrave: { color: color.caption, fontSize: FONT_SIZE.micro10, opacity: 0.8 },
			// 「阶段未知」段（m0.98.6）：比正常文字更弱一档（caption + 透明度）+ 前置 `?` 小标记。
			// 它说的是「历史里没有这个信息」，不是数据坏了 —— 所以不给红/黄这类错误态配色。
			eventStageUnknown: { color: color.caption, opacity: 0.72, whiteSpace: "nowrap" },
			eventStageUnknownMark: { display: "inline-block", marginRight: "3px", padding: "0 3px", border: `1px dashed ${color.caption}`, borderRadius: "4px", textAlign: "center" },
			// 事件流的两段（m0.108）：`当前：X` 是近似值（只有节点现在的阶段），给一条虚线底边提示「不是当时」；
			// `X → Y` 是事件自带的事实，不加修饰。两者与抽屉里那段（`验收` / `? 阶段未知`）形态不同，能分辨。
			eventStageCurrent: { color: color.caption, borderBottom: `1px dashed ${color.caption}`, whiteSpace: "nowrap" },
			eventStageChange: { color: color.caption, whiteSpace: "nowrap" },
			eventBadge: { boxSizing: "border-box", minWidth: "96px", justifyContent: "flex-start", padding: "2px 8px" },
			// 事件区（m0.63.295）：默认只露最近几条、容器不带 maxHeight（长事件列表不再把抽屉撑成一长页）；
			// 展开后才有定高滚动。只给 maxHeight 不给 height —— 短内容高度自适应、不留空白（同 mdRoot 写法）。
			eventList: { display: "grid", gap: "12px", minWidth: 0 },
			eventListScroll: { maxHeight: "min(320px, 38vh)", overflowY: "auto", scrollbarWidth: "thin", scrollbarColor: `${color.border} transparent`, overscrollBehavior: "contain", paddingRight: "2px" },
			// 验收输入框（m0.63.239）直接复用 reasonInput 的形态，只额外让它在支持的浏览器上随内容长高
			//（field-sizing: content）；不新增字号 / 行高引用，免得样式表多一档没人认领的键。
			rowMeta: { color: color.secondary, fontSize: FONT_SIZE.xxs12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			// 阶段流 info 按钮（m0.96）：标题末尾的 ⓘ。按钮只承载 hover / focus 的 tooltip，
			// 所以去掉按钮外观、光标用 `help`（与状态列的原因 ⓘ 同档）；居中在标题行上。
			// 命中区靠内边距撑到 ≥24×24（WCAG 2.5.8），再用等量负 margin 抵消 —— 视觉位置、与标题文字的间距、行高三者都不动。
			// 字形本身 13.33×13.33，水平各补 6px、垂直各补 6px 才够 24；左边原有 marginLeft 2px 里已含 6px 内边距的补偿。
			flowMark: { display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "0 0 auto", marginLeft: "-4px", marginRight: "-6px", marginTop: "-6px", marginBottom: "-6px", padding: "6px", border: 0, background: "transparent", color: color.caption, cursor: "help", borderRadius: "4px" },
			rowActionsCell: { display: "flex", alignItems: "center", gap: "4px", minWidth: 0, flexWrap: "wrap" },
			statusSelect: { width: "58px", height: "24px", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs11 },
			rowAction: { ...buttonBase, width: "24px", height: "24px", minWidth: "24px", padding: 0, border: "none", background: "transparent", color: color.primary },
			weightInput: { width: "44px", height: "26px", boxSizing: "border-box", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20, padding: "0 4px", fontFamily: "inherit", textAlign: "center" },
			emptyFill: { minHeight: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "6px", padding: "32px 24px", textAlign: "center", color: color.secondary },
			emptyIcon: { display: "inline-flex", alignItems: "center", justifyContent: "center", width: "40px", height: "40px", boxSizing: "border-box", marginBottom: "4px", borderRadius: "10px", border: `1px solid ${color.border}`, background: color.soft, color: color.secondary },
			emptyTitle: { color: color.primary, fontSize: FONT_SIZE.xs13, fontWeight: 500, lineHeight: LINE_HEIGHT.base18 },
			emptyHint: { maxWidth: "280px", color: color.caption, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			emptyAction: { border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, padding: "6px 14px", fontSize: FONT_SIZE.xs13, cursor: "pointer" },
			delayWarning: { display: "flex", flexDirection: "column", gap: "4px", marginBottom: "10px", padding: "8px 10px", borderRadius: "6px", border: `1px solid ${color.warning}`, background: "color-mix(in srgb, currentColor 4%, transparent)", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18, color: color.primary },
			delayWarningTitle: { fontWeight: 600 },
			delayWarningItem: { color: color.secondary, overflowWrap: "anywhere" },
			migrationDock: { display: "flex", flexDirection: "column", gap: "6px", boxSizing: "border-box", width: "100%", marginBottom: "8px", padding: "8px 10px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l1,#e2e8f0)", background: "color-mix(in srgb, currentColor 4%, transparent)", color: "var(--dsw-alias-label-primary,#1a1a2e)", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			migrationDockText: { overflowWrap: "anywhere" },
			migrationDockActions: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
			migrationDockButton: { flex: "0 0 auto", padding: "3px 10px", borderRadius: "6px", border: "1px solid rgba(127,127,127,.4)", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16 },
			migrationDockStatus: { flex: "1 1 160px", minWidth: 0, opacity: .85, fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16 },
			listError: { color: color.danger, fontSize: FONT_SIZE.xxs12, padding: "10px 0" },
			listRetryButton: { flex: "0 0 auto", border: `1px solid ${color.edge}`, borderRadius: "4px", background: "transparent", color: color.primary, padding: "2px 8px", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.base18, cursor: "pointer" },
			configRoot: { display: "flex", flexDirection: "column", gap: "16px", padding: 0, color: color.primary, fontSize: FONT_SIZE.xs13, maxWidth: "1040px", width: "100%", minWidth: 0 },
			configTitle: { margin: 0, fontSize: FONT_SIZE.l18, fontWeight: 600, lineHeight: LINE_HEIGHT.title26 },
			configNote: { color: color.secondary, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			configError: { color: color.danger, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			configGroup: { display: "flex", flexDirection: "column", gap: "10px", border: `1px solid ${color.edge}`, borderRadius: "4px", padding: "14px 16px", background: color.soft, minWidth: 0 },
			configGroupTitle: { margin: 0, fontWeight: 600, fontSize: FONT_SIZE.xs13 },
			configField: { display: "flex", flexDirection: "column", gap: "4px" },
			configLabel: { color: color.secondary, fontSize: FONT_SIZE.xxs12 },
			configInfo: { color: color.secondary, cursor: "help", marginLeft: "4px" },
			configInput: { border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, padding: "5px 8px", minWidth: 0 },
			// 只读项的外观：`readOnly` 只做到「能选中复制」，复用输入框的底色仍会让人去点、去改。
			// 区分交给底色：边框与可编辑项同色（`color.edge`，非文本 3:1），底色取页面（透明），输入框则是 `color.bg`。
			// 边框必须可见：透明边框会让连续几行值堆在一起、分不清哪行是哪个字段（m0.75.17）。
			// 文字用 `color.secondary` 这条宿主 token（亮主题 #61666b、暗主题 #cfd3d6），比正文弱一档：
			// 单个十六进制值无法同时满足白底 ≥4.5（需 L ≤ 0.183）与暗底 ≥4.5（需 L ≥ 0.233），所以必须跟着主题走。
			// 实测对比度：白底 5.80 · chip 底 #f6f8fa 5.37 · 暗底 #232324 10.43 · 暗底 #2c2c2e 9.27。
			// 焦点环不在这里：只读项仍可 Tab 聚焦，环由注入样式表的 `:focus-visible` 规则给（见 `ensureLayoutStyles`）。
			configInputReadonly: { border: `1px solid ${color.edge}`, borderRadius: "4px", background: "transparent", color: color.secondary, fontSize: FONT_SIZE.xs13, padding: "5px 8px", minWidth: 0, cursor: "text" },
			configTable: { display: "flex", flexDirection: "column", gap: "4px", border: `1px solid ${color.edge}`, borderRadius: "4px", padding: "10px 12px" },
			configRow: { display: "grid", gridTemplateColumns: "minmax(90px, 140px) minmax(0, 1fr) minmax(0, 1fr) 110px", gap: "8px", fontSize: FONT_SIZE.xxs12, alignItems: "center" },
			configActions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px" },
			configHint: { border: `1px solid ${color.warning}`, borderRadius: "4px", padding: "8px 10px", fontSize: FONT_SIZE.xs13, color: color.primary, background: color.soft },
			configFieldHead: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0" },
			configStateChip: { marginLeft: "6px", padding: "0 6px", borderRadius: "4px", border: "1px solid", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18, whiteSpace: "nowrap" },
			configRestore: { marginLeft: "6px", padding: 0, border: "none", background: "transparent", color: color.secondary, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18, cursor: "pointer", textDecoration: "underline" },
			configDirtyBar: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", border: `1px solid ${color.warning}`, borderRadius: "4px", padding: "6px 10px", fontSize: FONT_SIZE.xs13, color: color.primary, background: color.soft },
			// 左侧 3px 色条代替底色：宿主没有 `--dsw-alias-state-error-bg` 这条 token，写它等于不生效。
			configErrorSummary: { display: "flex", flexDirection: "column", gap: "2px", border: `1px solid ${color.danger}`, borderLeft: `3px solid ${color.danger}`, borderRadius: "4px", padding: "8px 10px", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18, color: color.danger },
			// 摘要里的逐条跳转（m0.75.4）：按钮要抹掉宿主按钮的默认外观，颜色沿用 danger（不新立语义色，
			// 那要重过三档对比度），下划线告诉眼睛这一条可点。
			configErrorLink: { border: "none", background: "transparent", padding: 0, font: "inherit", color: color.danger, textAlign: "left", cursor: "pointer", textDecoration: "underline", textUnderlineOffset: "2px" },
			configDiscardCard: { display: "flex", flexDirection: "column", gap: "6px", border: `1px solid ${color.warning}`, borderRadius: "4px", padding: "10px 12px", background: color.soft },
			configGrid: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "12px 16px", alignItems: "start", minWidth: 0 },
			configGridWide: { gridTemplateColumns: "repeat(2, minmax(0, 1fr))" },
			configFieldWide: { gridColumn: "1 / -1" },
			configGroupHighlight: { border: `1px solid ${color.primary}` },
			configNumberInput: { width: "100%", maxWidth: "220px", boxSizing: "border-box" },
			configTextInput: { width: "100%", boxSizing: "border-box" },
			configTextareaWide: { width: "100%", boxSizing: "border-box", minWidth: 0 },
			configDetails: { border: `1px solid ${color.border}`, borderRadius: "4px", padding: "8px 12px", background: color.soft },
			configSummary: { cursor: "pointer", color: color.primary, fontWeight: 600 },
			settingsOverlay: { position: "absolute", inset: 0, zIndex: 30000, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, overflow: "hidden", background: color.bg, color: color.primary, boxSizing: "border-box" },
			settingsShell: { position: "relative", display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, minWidth: 0, overflow: "hidden", background: color.bg, color: color.primary },
			settingsConfirmBackdrop: { position: "absolute", inset: 0, zIndex: 20, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px", background: "rgba(0,0,0,0.35)", boxSizing: "border-box" },
			settingsHeader: { flex: "0 0 auto", display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px", padding: "16px 20px 12px", borderBottom: `1px solid ${color.border}`, background: color.bg },
			settingsHeading: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 auto" },
			settingsClose: { width: "32px", height: "32px", minWidth: "32px", boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, border: `1px solid ${color.border}`, borderRadius: "4px", background: color.soft, color: color.primary, cursor: "pointer", flex: "0 0 auto" },
			settingsBody: { flex: "1 1 auto", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch", padding: "16px 20px 24px", boxSizing: "border-box" },
			settingsContent: { width: "100%", maxWidth: "1040px", margin: "0 auto", minWidth: 0 },
			settingsFooter: { flex: "0 0 auto", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 10px", padding: "10px 20px calc(10px + env(safe-area-inset-bottom, 0px))", borderTop: `1px solid ${color.border}`, background: color.bg, boxSizing: "border-box", maxWidth: "100%" },
			settingsNote: { background: color.soft, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "8px 10px" },
			panelFooter: { flex: "0 0 auto", display: "flex", alignItems: "center", gap: "8px", marginTop: "12px", padding: "8px 0", borderTop: `1px solid ${color.border}`, boxSizing: "border-box", minWidth: 0 },
			panelFooterHint: { marginTop: 0, flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", alignSelf: "center" },
			settingsGear: { width: "32px", height: "32px", minWidth: "32px", boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, border: "1px solid transparent", borderRadius: "4px", background: "transparent", color: color.secondary, cursor: "pointer", flex: "0 0 auto", marginLeft: "auto", marginRight: "-7px" },
			// ── 详情抽屉（m0.59.3）──────────────────────────────────────────
			drawer: {
				boxSizing: "border-box",
				display: "flex",
				flexDirection: "column",
				minHeight: 0,
				background: color.bg,
				border: `1px solid ${color.border}`,
				boxShadow: "0 12px 32px rgba(0,0,0,.24), 0 2px 8px rgba(0,0,0,.12)",
				overflow: "hidden"
			},
			drawerOverlay: { position: "absolute", inset: 0, zIndex: 10003, boxSizing: "border-box" },
			drawerHeader: { display: "flex", alignItems: "flex-start", gap: "8px", padding: "12px 14px 8px", borderBottom: `1px solid ${color.border}`, flex: "0 0 auto" },
			drawerTitleBox: { flex: "1 1 auto", minWidth: 0 },
			drawerId: { color: color.caption, fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16 },
			drawerTitle: { fontSize: FONT_SIZE.s14, fontWeight: 600, lineHeight: LINE_HEIGHT.body20, overflowWrap: "anywhere" },
			// ④ 内容区独立滚动 + iOS 惯性滚动；overscrollBehavior 防止滚到底带动整页
			drawerBody: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch", overscrollBehavior: "contain", padding: "10px 14px 16px", display: "flex", flexDirection: "column", gap: "14px" },
			// ④ 底部操作区固定（不参与滚动），顶部有一条分隔线
			drawerFooter: { flex: "0 0 auto", borderTop: `1px solid ${color.border}`, background: color.bg, padding: "10px 14px calc(10px + env(safe-area-inset-bottom, 0px))", display: "flex", flexDirection: "column", gap: "8px" },
			// 受阻原因（m0.63.109）：容器作为定位锚点；展开面板**绝对定位在它上方**（bottom:100%），
			// 因此展开/收起都不会推动下面的按钮——按钮位置与展开前一致。面板内部自己滚动。
			// 展开控件（m0.63.109 追加）：只有箭头，没有底色/边框（用户嫌方块按钮丑）。
			// 点击区固定 20×20；字号颜色继承，不新增字号档。
			// ⑤ 关闭按钮 44×44（iOS HIG 最小触控目标）
			drawerCloseButton: { ...buttonBase, width: "44px", height: "44px", minWidth: "44px", padding: 0, flex: "0 0 auto", border: "none", background: "transparent", color: color.primary, fontSize: FONT_SIZE.base16, lineHeight: LINE_HEIGHT.tight },
			attachmentViewerCloseButton: { width: "44px", height: "44px", minWidth: "44px", minHeight: "44px", padding: 0, flex: "0 0 auto", border: "none", background: "transparent", borderRadius: "10px" },
			attachmentViewerOverlay: { position: "absolute", inset: "8px", zIndex: 10030, boxSizing: "border-box", display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0, background: color.bg, border: `1px solid ${color.border}`, borderRadius: "12px", boxShadow: "0 12px 32px rgba(0,0,0,.24), 0 2px 8px rgba(0,0,0,.12)", overflow: "hidden", color: color.primary },
			// 全屏态的文案是「← 返回」（四个字符）：固定 44px 宽塞不下会折成两行，所以**宽度自适应 + nowrap**，
			// 高度与最小宽度都不动（触控目标仍 ≥44）；非全屏的「✕」方块保持原样，不受这里影响。
			// m0.63.82：只改宽度与换行，不改尺寸下限。
			drawerCloseButtonFull: { width: "auto", minWidth: "44px", padding: "0 10px", whiteSpace: "nowrap" },
			// 区块卡片（m0.62.40）：底色 + 边框 + 圆角 + padding，让每个分区自成一块；
			// 只用既有 token（`color.soft` 底 + `color.border` 边），不引入新色值。
			drawerSection: { display: "grid", gap: "10px", background: color.soft, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "12px 14px", minWidth: 0 },
			drawerSectionTitle: { fontSize: FONT_SIZE.xs11, fontWeight: 600, color: color.caption, letterSpacing: ".04em", textTransform: "uppercase", lineHeight: LINE_HEIGHT.caption16 },
			// 字段改成「标签在上、值在下」的单列（m0.62.40）：原来的 `72px minmax(0,1fr)` 两列网格
			// 会把标签压在左侧，用户读起来像表格；单列 + kvItem 分组后标签是值的「标题」。
			kv: { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "12px", fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20 },
			kvItem: { display: "grid", gap: "4px", minWidth: 0 },
			kvKey: { color: color.caption, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.base18 },
			kvValue: { color: color.primary, overflowWrap: "anywhere", fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20 },
			// 说明块视口（m0.62.34）：内容长时**自己滚**，不把抽屉撑高。
// 只给 maxHeight 不给 height —— 短内容高度自适应、不留空白；超限才出现滚动条。
mdRoot: { display: "grid", gap: "8px", color: color.primary, overflowWrap: "anywhere", lineHeight: LINE_HEIGHT.markdown, fontSize: FONT_SIZE.xs13, maxHeight: "min(320px, 38vh)", overflowY: "auto", scrollbarWidth: "thin", scrollbarColor: `${color.border} transparent`, paddingRight: "2px" },
			mdParagraph: { whiteSpace: "pre-wrap" },
			mdList: { margin: 0, paddingLeft: "18px", display: "grid", gap: "4px" },
			mdListItem: { whiteSpace: "pre-wrap" },
			mdStrong: { fontWeight: 600 },
			mdEm: { fontStyle: "italic" },
			mdStrike: { textDecoration: "line-through", opacity: 0.8 },
			mdCode: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: FONT_SIZE.xs11, background: color.soft, border: `1px solid ${color.border}`, borderRadius: "4px", padding: "0 4px" },
			// 表格（m30.3.5）：真 <table>（thead/tbody），外层 div 管横向滚动 —— 窄抽屉里不撑破布局。
			// 字号与行高沿用 mdRoot（不新增字号档），只加边框与对齐。
			mdTableWrap: { overflowX: "auto", maxWidth: "100%" },
			mdTable: { borderCollapse: "collapse", width: "100%" },
			mdTableCell: { border: `1px solid ${color.border}`, padding: "4px 8px", textAlign: "left", verticalAlign: "top" },
			mdTableHeadCell: { border: `1px solid ${color.border}`, padding: "4px 8px", textAlign: "left", verticalAlign: "top", fontWeight: 600, background: color.soft },
			attachmentViewer: { position: "relative", flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", background: color.bg, color: color.primary, overflow: "hidden", paddingBottom: "calc(52px + env(safe-area-inset-bottom, 0px))" },
			attachmentViewerToolbar: { flex: "0 0 auto", minWidth: 0, display: "flex", alignItems: "center", gap: "8px", padding: "10px 14px", borderBottom: `1px solid ${color.border}`, background: color.bg },
			attachmentViewerTitleBox: { flex: "1 1 auto", minWidth: 0, display: "grid", gap: "2px" },
			attachmentViewerBody: { flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "row", overflow: "hidden" },
			attachmentViewerBodyNarrow: { flexDirection: "column" },
			attachmentViewerMain: { flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "row", alignItems: "stretch", overflow: "hidden", position: "relative" },
			attachmentViewerContent: { flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", overflow: "hidden", boxSizing: "border-box" },
			attachmentViewerCanvas: { flex: "1 1 auto", minHeight: 0, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden", position: "relative", background: color.bg },
			attachmentViewerImg: { display: "block", maxWidth: "100%", maxHeight: "100%", objectFit: "contain", transformOrigin: "center center", userSelect: "none", WebkitUserSelect: "none", touchAction: "none", pointerEvents: "auto" },
			attachmentViewerMd: { flex: "1 1 auto", minHeight: 0, minWidth: 0, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch", overscrollBehavior: "contain", background: color.bg },
			attachmentViewerState: { flex: "1 1 auto", minHeight: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "12px", padding: "24px 18px", textAlign: "center", color: color.secondary, overflowY: "auto" },
			attachmentViewerInfoDock: { position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 3, display: "flex", flexDirection: "column", background: color.soft, borderTop: `1px solid ${color.border}`, borderRadius: "12px 12px 0 0", boxShadow: "0 -8px 24px rgba(0,0,0,.18)", overflow: "hidden", boxSizing: "border-box", paddingBottom: "env(safe-area-inset-bottom, 0px)" },
			attachmentViewerInfoToggle: { position: "relative", flex: "0 0 auto", width: "100%", height: "52px", minHeight: "52px", maxHeight: "52px", boxSizing: "border-box", padding: "14px 14px 6px", borderRadius: 0, border: "none", borderTop: `1px solid ${color.border}`, background: color.soft, display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", textAlign: "left" },
			attachmentViewerInfoHandle: { position: "absolute", top: "4px", left: "50%", width: "32px", height: "4px", marginLeft: "-16px", borderRadius: "999px", background: color.border },
			attachmentViewerInfoPanel: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch", overscrollBehavior: "contain", padding: "4px 14px 14px", display: "grid", alignContent: "start", gap: "12px", background: color.soft, borderTop: `1px solid ${color.border}` },
			attachmentViewerInfoFields: { display: "grid", gap: "10px", minWidth: 0 },
			attachmentViewerInfoRow: { display: "grid", gap: "2px", minWidth: 0 },
			attachmentViewerMeta: { display: "grid", gap: "8px", minWidth: 0, paddingTop: "10px", borderTop: `1px solid ${color.border}` },
			pill: { display: "inline-flex", alignItems: "center", gap: "4px", maxWidth: "100%", border: `1px solid ${color.border}`, borderRadius: "4px", padding: "1px 8px", fontSize: FONT_SIZE.xs11, color: color.primary, background: color.soft },
			refRow: { display: "grid", gridTemplateColumns: "minmax(0, 1fr) 72px 118px 44px", gap: "8px", alignItems: "center", padding: "5px 6px", border: `1px solid ${color.border}`, borderRadius: "4px", background: color.soft, fontSize: FONT_SIZE.xxs12, cursor: "pointer" },
			refMissing: { opacity: 0.5, borderStyle: "dashed", cursor: "not-allowed" },
			refName: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace" },
			refMeta: { color: color.secondary, fontSize: FONT_SIZE.xs11, textAlign: "right", whiteSpace: "nowrap" },
			refState: { fontSize: FONT_SIZE.xs11, textAlign: "right", whiteSpace: "nowrap" },
			actionsRow: { display: "flex", flexWrap: "wrap", gap: "8px" },
			// 操作面板即抽屉（m0.63.109 定稿）：只有一个面板节点，收起只露头部一行，展开向上长高。
			// 过渡只作用在内容区的 max-height 上（同一节点伸缩，不切换组件、不叠第二层）。
			operationPanel: { position: "relative", display: "flex", flexDirection: "column", gap: "8px", overflow: "hidden", transition: "max-height 180ms ease" },
			operationReason: { overflowY: "hidden", transition: "max-height 180ms ease", overscrollBehavior: "contain", color: color.primary },
			// 横杠是唯一开关：拖拽条外形，行为是点击；不要文本光标、不要手型（点击反馈由 aria 与高度变化体现）。
			operationHandleRow: { display: "flex", alignItems: "center", justifyContent: "center", width: "100%", marginTop: "-4px" },
			operationHandle: { display: "flex", alignItems: "center", justifyContent: "center", width: "44px", height: "24px", minWidth: "44px", minHeight: "24px", margin: "0 auto", padding: 0, border: "none", background: "transparent", cursor: "default", userSelect: "none", WebkitUserSelect: "none", touchAction: "manipulation", fontFamily: "inherit", color: "inherit" },
			operationGrip: { display: "block", width: "32px", height: "4px", borderRadius: "4px", background: color.border },
			// 受阻原因底部抽屉（m0.63.109 定稿）：固定覆盖视口、遮罩半透明、内容可滚；
			// 出现/消失用 transform 过渡（不用 height 动画，避免触发布局）。
			// 抽屉内的底部面板（m0.63.109 定稿）：遮罩与面板都**相对抽屉卡片**定位，不覆盖整个宿主页面。
			actionGroup: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" },
			actionPrimary: { ...buttonBase, border: `1px solid ${color.primary}`, background: color.primary, color: color.bg, fontWeight: 600 },
			actionDanger: { ...buttonBase, border: `1px solid ${color.danger}`, background: color.bg, color: color.danger },
			reasonInput: { minHeight: "96px", maxHeight: "240px", boxSizing: "border-box", width: "100%", border: `1px solid ${color.edge}`, borderRadius: "4px", background: color.bg, color: color.primary, fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.body20, padding: "8px 10px", fontFamily: "inherit", resize: "vertical" },
			hint: { color: color.caption, fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16 },
			nodeLink: { color: color.secondary, textDecoration: "underline", textDecorationColor: color.border, textUnderlineOffset: "2px", cursor: "pointer" },
			actionError: { color: color.danger, fontSize: FONT_SIZE.xxs12 }
		};

		function card(label, value) {
			return h(
				"div",
				{ style: styles.card, key: label },
				h("div", { style: styles.cardLabel }, label),
				h("div", { style: styles.cardValue }, value === null || value === undefined ? "-" : String(value))
			);
		}

		const TASK_ERROR_TEXT = Object.freeze({
			list: "任务列表暂时无法读取，请稍后重试",
			operation: "操作未完成，请稍后重试",
			network: "无法连接任务服务，请稍后重试",
			unavailable: "任务服务暂时不可用，请稍后重试"
		});

		function taskUserErrorTextOf(raw, code = "", context = "operation") {
			const isList = context === "list";
			const rawText = raw === null || raw === undefined ? "" : String(raw).trim();
			const codeText = code === null || code === undefined ? "" : String(code).trim();
			const lowerCode = codeText.toLowerCase();
			const audit = lowerCode.includes("audit") || rawText.toLowerCase().includes("audit") || rawText.includes("审计");
			if (audit) return isList ? TASK_ERROR_TEXT.list : TASK_ERROR_TEXT.operation;
			const network = lowerCode === "network" || lowerCode === "offline" || lowerCode === "fetch-unavailable" || lowerCode === "unreachable" || lowerCode === "timeout" || lowerCode === "timedout" || /failed to fetch|networkerror|network request failed|load failed|fetch failed|econn(?:refused|reset|aborted|res)|etimedout|enotfound|eai_again|socket hang up|connection (?:refused|reset|closed)|timed? ?out|aborted|network/i.test(rawText);
			if (network) return TASK_ERROR_TEXT.network;
			const statusMatch = /\bhttp\s*\/?\s*(\d{3})\b/i.exec(rawText) || /^http-(\d{3})$/i.exec(lowerCode) || /^(\d{3})$/.exec(lowerCode);
			const status = statusMatch ? Number(statusMatch[1]) : null;
			const unavailable = (status !== null && status >= 500 && status <= 599) || /bad gateway|service unavailable|gateway timeout|internal server error|upstream (?:error|unavailable)|http 5\d\d/i.test(rawText);
			if (unavailable) return TASK_ERROR_TEXT.unavailable;
			const hasChinese = /[\u4e00-\u9fff]/.test(rawText);
			const technical = !hasChinese || /(?:^|\n)\s*at\s+\S+:\d+|typeerror|referenceerror|syntaxerror|unexpected token|cannot read propert|is not defined|is not a function|traceback|\bERR_[A-Z_]+|\b(?:internal|unknown)[_ -]?error\b|审计|sqlite|exception|stack trace/i.test(rawText) || /^(?:http|fetch|network|error|failed|unknown|invalid|unauthorized|forbidden|not[_ -]?found)\b/i.test(rawText);
			if (hasChinese && !technical) return rawText;
			return isList ? TASK_ERROR_TEXT.list : TASK_ERROR_TEXT.operation;
		}

		function focusTaskNode(node) {
			if (!node || typeof node.focus !== "function") return false;
			try { node.focus({ preventScroll: true }); return true; } catch { try { node.focus(); return true; } catch { return false; } }
		}

		/** 会话级概览 store：key 为 global 或 session:<id>，各自独立缓存、订阅与轮询。 */
		/** 请求里要不要带 sessionId（= 让 host 按会话工作区解析板）。
		 *  m0.62.27：**唯一判据**，list / summary / detail 全走它，避免「列表读 A 板、详情读 B 板」串数据。
		 *  - 真实会话 id → 带（host 用会话 cwd 解析板）；
		 *  - `null`/空 → 不带（host 回退配置板）；
		 *  - `"panel"` → **不带**：全局面板的「会话 id」只是个占位，host 的 resolveRequest 会当作不存在的会话
		 *    直接拒（invalid-workspace），所以全局面板统一按配置板走，与详情口径一致。 */
		function boardSessionParam(sessionId) {
			const value = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!value || value === "panel") return null;
			return value;
		}

		const summaryStores = new Map();
		function getSummaryStore(key, sessionId) {
			const existing = summaryStores.get(key);
			if (existing) return existing;
			// 面板的「活跃」档 = 活跃文件里的**全部**节点（含已收口但还没归档的）。
			// status=active 的语义是「未收口」（isSettled 取反），那是 tasks_list 工具给 agent 的默认口径；
			// 面板直接用它，「已完成」就永远是 0 条 —— 38 个做完的任务在面板上完全看不见（m0.63.72）。
			// 这里做一次**请求参数映射**，不动 src/list-view.js 的 isActive 定义（agent 侧默认口径不变）。
			// 两档对双文件模型的**位置**：活跃 = 活跃文件里的全部节点（含已收口未归档的）；
			const query = (extra = {}) => {
				const params = [];
				const boardSession = boardSessionParam(sessionId);
				if (boardSession) params.push(`sessionId=${encodeURIComponent(boardSession)}`);
				params.push(`status=${encodeURIComponent(PANEL_STATUS_QUERY.active)}`);
				// m0.60.36：列表行里的 ReasonIcon 要用 reason —— 面板**显式**要它（渐进式披露的按需取那一半）。
				// m0.60.36：**只有列表**需要 reason（行内 ReasonIcon）；summary 只要计数，不带这个参数。
				// **fields 是白名单（替换而非追加）**：传了之后每行只返回这些字段，
				// 所以必须把列表渲染要用的骨架字段一起列上 —— 只传 reason 会让标题/状态/权重全空。
				if (extra.reason) params.push(`fields=${encodeURIComponent(LIST_FIELDS_WITH_REASON)}`);
				return `?${params.join("&")}`;
			};
			let state = { kind: "loading" };
			let explicitRefreshInFlight = false;
			let refs = 0;
			let timer = null;
			const listeners = new Set();
			const emit = () => {
				for (const listener of listeners) listener();
			};
			const setState = (next) => {
				state = { ...next, section: "active" };
				emit();
			};
			const load = async ({ soft = false } = {}) => {
				/** 失败落点：静默（自动）刷新且手上还有好数据时只挂提示，不切 error 分支。 */
				const fail = (rawMessage, code = "") => {
					const raw = rawMessage === null || rawMessage === undefined ? "" : String(rawMessage).trim();
					const errorCode = code ? String(code) : null;
					const message = taskUserErrorTextOf(raw, errorCode ?? "", "list");
					if (soft && state.kind === "ok") { setState({ ...state, softError: message, softErrorCode: errorCode, softErrorRaw: raw || null }); return; }
					setState({ kind: "error", message, errorCode, errorRaw: raw || null });
				};
				try {
					const response = await fetch(ENDPOINT + query(), { credentials: "same-origin", cache: "no-store" });
					const data = await response.json().catch(() => null);
					if (!response.ok || !data || data.ok !== true) {
						const message = data && data.error && data.error.message ? data.error.message : `HTTP ${response.status}`;
						fail(message, data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown"));
						return;
					}
					let list = null;
					let listError = null;
					let listErrorCode = null;
					let listErrorRaw = null;
					// 阶段展示名表随列表响应一起来（m0.95.7）：状态词与阶段流 tooltip 都读它，
					// 面板不自己维护 code→中文 —— 面板也不为每个节点再发一次请求。
					let flows = null;
					// kind 显示名两张表（m0.98.4）也随同一次响应下来：行内词与下拉措辞，面板不写死。
					let kindLabels = null;
					try {
						const listResponse = await fetch(LIST_ENDPOINT + query({ reason: true }), { credentials: "same-origin", cache: "no-store" });
						const listData = await listResponse.json().catch(() => null);
						if (!listResponse.ok || !listData || listData.ok !== true) {
							const raw = listData && listData.error && listData.error.message ? String(listData.error.message) : `HTTP ${listResponse.status}`;
							const code = listData?.error?.code ?? (listResponse.status ? `http-${listResponse.status}` : "unknown");
							listErrorRaw = raw;
							listErrorCode = code;
							listError = taskUserErrorTextOf(raw, code, "list");
						} else {
							list = Array.isArray(listData.nodes) ? listData.nodes : [];
							flows = listData.flows && typeof listData.flows === "object" ? listData.flows : null;
							kindLabels = listData.kindLabels && typeof listData.kindLabels === "object" ? listData.kindLabels : null;
						}
					} catch (error) {
						const raw = String((error && error.message) || error);
						const code = error?.code ?? "network";
						listErrorRaw = raw;
						listErrorCode = code;
						listError = taskUserErrorTextOf(raw, code, "list");
					}
					setState({ kind: "ok", data, list, flows, kindLabels, listError, listErrorCode, listErrorRaw, softError: null, softErrorCode: null, softErrorRaw: null });
				} catch (error) {
					const message = String((error && error.message) || error);
					fail(message, error?.code ?? "network");
				}
			};
			const onFocus = () => load({ soft: true });
			const onVisible = () => {
				if (!document.hidden) load({ soft: true });
			};
			const store = {
				subscribe(listener) {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				getSnapshot() {
					return state;
				},
				start() {
					if (refs++ > 0) return;
					load({ soft: true });
					timer = setInterval(() => load({ soft: true }), 5000);
					window.addEventListener("focus", onFocus);
					document.addEventListener("visibilitychange", onVisible);
				},
				stop() {
					if (--refs > 0) return;
					if (timer !== null) clearInterval(timer);
					timer = null;
					window.removeEventListener("focus", onFocus);
					document.removeEventListener("visibilitychange", onVisible);
				},
				refresh() {
					if (explicitRefreshInFlight) return Promise.resolve(false);
					explicitRefreshInFlight = true;
					setState({ kind: "loading" });
					const pending = load();
					return Promise.resolve(pending).finally(() => { explicitRefreshInFlight = false; });
				},
				refreshSoft() {
					if (explicitRefreshInFlight) return Promise.resolve(false);
					explicitRefreshInFlight = true;
					return Promise.resolve(load({ soft: true })).finally(() => { explicitRefreshInFlight = false; });
				}
			};
			summaryStores.set(key, store);
			return store;
		}

		function useSummaryStore(store) {
			const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
			React.useEffect(() => {
				store.start();
				return () => store.stop();
			}, [store]);
			return [state, store.refresh, store.refreshSoft];
		}

		function Chevron({ id, expanded }) {
			return h(
				"svg",
				{
					width: 14,
					height: 14,
					viewBox: "0 0 24 24",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.75,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					"aria-hidden": true,
					style: { transform: expanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 120ms" }
				},
				h("path", { d: "m9 18 6-6-6-6" })
			);
		}

		function ReasonIcon({ id, reason }) {
			const [pos, setPos] = React.useState(null);
			const tooltipId = `moss-reason-${String(id ?? "").replace(/[^a-zA-Z0-9_-]/g, "-")}`;
			const show = (event) => {
				const rect = event.currentTarget.getBoundingClientRect();
				const panel = panelRect(event.currentTarget);
				const max = Math.min(280, panel.width - 24);
				const center = rect.left - panel.left + rect.width / 2;
				let left = center;
				let transform = "translate(-50%, -100%)";
				if (center - max / 2 < 8) { left = rect.left - panel.left; transform = "translate(0, -100%)"; }
				else if (center + max / 2 > panel.width - 8) { left = rect.right - panel.left; transform = "translate(-100%, -100%)"; }
				let top = rect.top - panel.top - 8;
				if (top < 8) { top = rect.bottom - panel.top + 8; transform = transform.replace("-100%", "0"); }
				setPos({ left, top, width: max, transform });
			};
			const hide = () => setPos(null);
			return h(
				"span",
				{ style: { display: "inline-flex", alignItems: "center", flex: "0 0 auto" } },
				h(
					"button",
					{
						type: "button",
						"aria-label": `查看 ${id ?? ""} 的原因`,
						"aria-describedby": tooltipId,
						"data-moss-reason": true,
						style: styles.reasonButton,
						onClick: (event) => { event.stopPropagation(); show(event); },
						onMouseEnter: show,
						onMouseLeave: hide,
						onFocus: show,
						onBlur: hide,
						onKeyDown: (event) => {
							if (event.key === "Escape") hide();
						}
					},
					h(
						"svg",
						{
							width: 12,
							height: 12,
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.75,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							"aria-hidden": true
						},
						h("circle", { cx: 12, cy: 12, r: 10 }),
						h("path", { d: "M12 16v-4" }),
						h("path", { d: "M12 8h.01" })
					)
				),
				pos
					? h(PanelLayer, null, h(
							"span",
							{ id: tooltipId, role: "tooltip", "data-moss-tooltip": true, style: { ...styles.tooltip, left: `${pos.left}px`, top: `${pos.top}px`, width: `${pos.width}px`, transform: pos.transform } },
							reason
						))
					: null
			);
		}

		function EmptyState({ message, hint, onClear }) {
			const boardEmpty = !onClear;
			return h(
				"div",
				{ style: styles.emptyFill, "data-moss-empty": true, "data-moss-empty-kind": boardEmpty ? "board" : "filter" },
				boardEmpty
					? h(
							"div",
							{ style: styles.emptyIcon, "aria-hidden": "true", "data-moss-empty-icon": true },
							h("svg", { width: 20, height: 20, viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }, h("path", { d: "M4 5.5h12" }), h("path", { d: "M4 10h12" }), h("path", { d: "M4 14.5h7" }))
						)
					: null,
				h("div", { style: styles.emptyTitle, "data-moss-empty-title": true }, message),
				hint ? h("div", { style: styles.emptyHint, "data-moss-empty-hint": true }, hint) : null,
				onClear ? h("button", { type: "button", "data-moss-clear-filter": true, style: styles.emptyAction, onClick: onClear }, "清除筛选") : null
			);
		}

		let createPortal = null;
		try { createPortal = require("react-dom").createPortal; } catch { createPortal = null; }
		const PanelPortalContext = typeof React.createContext === "function" ? React.createContext(null) : { Provider: null };
		function PanelLayer({ children }) {
			const panelRootRef = React.useContext(PanelPortalContext);
			const target = panelRootRef !== null ? panelRootRef.current : (typeof document === "undefined" ? null : document.querySelector("[data-moss-panel]"));
			return createPortal && target ? createPortal(children, target) : children;
		}
		function panelRect(anchor) {
			const panel = anchor?.closest?.("[data-moss-panel]") ?? document.querySelector("[data-moss-panel]");
			return panel?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
		}
		function menuPlacementOf({ anchor, panel, menuWidth = 190, menuHeight = 100, gap = 4, margin = 4 } = {}) {
			const width = Math.max(0, Number(panel?.width) || 0);
			const height = Math.max(0, Number(panel?.height) || 0);
			const leftEdge = Number(panel?.left) || 0;
			const topEdge = Number(panel?.top) || 0;
			const inset = Math.max(0, Number(margin) || 0);
			const innerWidth = Math.max(0, width - inset * 2);
			const innerHeight = Math.max(0, height - inset * 2);
			const boxWidth = Math.min(Math.max(0, menuWidth), innerWidth);
			const wantedHeight = Math.max(0, menuHeight);
			const maxLeft = inset + innerWidth - boxWidth;
			const left = Math.max(inset, Math.min((Number(anchor?.right) || 0) - leftEdge - boxWidth + inset, maxLeft));
			const belowStart = Math.max(inset, Math.min((Number(anchor?.bottom) || 0) - topEdge + gap, height - inset));
			const aboveEnd = Math.max(inset, Math.min((Number(anchor?.top) || 0) - topEdge - gap, height - inset));
			const belowAvail = Math.max(0, height - inset - belowStart);
			const aboveAvail = Math.max(0, aboveEnd - inset);
			let placement = "below";
			let top = belowStart;
			let maxHeight = belowAvail;
			if (belowAvail >= wantedHeight) { placement = "below"; top = belowStart; maxHeight = wantedHeight; }
			else if (aboveAvail >= wantedHeight) { placement = "above"; top = aboveEnd - wantedHeight; maxHeight = wantedHeight; }
			else if (belowAvail >= aboveAvail) { placement = "below"; top = belowStart; maxHeight = belowAvail; }
			else { placement = "above"; top = inset; maxHeight = aboveAvail; }
			const usedHeight = Math.min(maxHeight, wantedHeight);
			const maxTop = Math.max(inset, height - inset - usedHeight);
			top = Math.max(inset, Math.min(top, maxTop));
			return { left, top, width: boxWidth, maxHeight, placement, margin: inset };
		}
		function menuOwnsEventTarget(target, menuEl, triggerEl) {
			const owns = (el) => { try { return Boolean(el && typeof el.contains === "function" && el.contains(target)); } catch { return false; } };
			return owns(menuEl) || owns(triggerEl);
		}
		function liveMenuAnchorOf(triggerEl, fallback = null) {
			try {
				const box = triggerEl && triggerEl.isConnected !== false && typeof triggerEl.getBoundingClientRect === "function" ? triggerEl.getBoundingClientRect() : null;
				if (box && box.width > 0 && box.height > 0) return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
			} catch {}
			return fallback;
		}
		function restoreMenuTriggerFocus(triggerEl) {
			try {
				if (triggerEl && triggerEl.isConnected !== false && typeof triggerEl.focus === "function") { triggerEl.focus({ preventScroll: true }); return true; }
			} catch {}
			return false;
		}
		// 面板只声明「这是面板发起的」，**不编造 agent 名**（m0.62.43）：
		// 真名由 host 按 sessionId 解析（agentTeams.membership）；解析不到时审核历史记 unknown。
		// 以前这里写死 agent: "dev-parser"，于是 reviews[].by 永远是一个不存在的人。
		const PANEL_ACTOR = { sessionId: "panel" };
		/** 写请求：**板由 URL 的 sessionId 决定，身份由 body 的 PANEL_ACTOR 决定**（m0.62.39）。
		 *  两条口径分工固定、不许混：
		 *  · URL  `?sessionId=` → host `resolveRequest` 解析出**哪块板**，与 GET 读路由同一条路径；
		 *  · body `sessionId`   → 只是 actor 身份，`"panel"` 由 host 映射成**该板**的 bindings.leader。
		 *  以前只给 body 不给 URL：resolved.options 退回配置板，于是「读会话板、写配置板」——
		 *  会话 cwd 与配置板不同时，改的是**另一个工作区的同名节点**（或 not-found）。
		 *  `boardSessionParam` 归一：全局面板（null / "panel"）不带，与列表/详情同口径。 */
		async function postTask(path, payload, sessionId) {
			const boardSession = boardSessionParam(sessionId);
			const url = boardSession ? `${path}?sessionId=${encodeURIComponent(boardSession)}` : path;
			const response = await fetch(url, {
				method: "POST",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ...payload, ...PANEL_ACTOR })
			});
			const data = await response.json().catch(() => null);
			if (!data || data.ok !== true) {
				const message = data?.error?.message || `HTTP ${response.status}`;
				const error = new Error(message);
				error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
				error.rawMessage = message;
				throw error;
			}
			return data;
		}

			/** 视口 → 抽屉形态。**一律覆盖式**：抽屉浮在面板之上，左栏宽度 / 滚动位置 / 行高都不参与重排。
			 *  桌面 ≥1024：右侧悬浮卡 420px，距右/上 16px；平板 768–1023：宽 60%，左边缘露出可见列表；手机 <768：全屏覆盖。 */
			/** 档位按**容器（面板）宽度**算，不是 window.innerWidth —— 面板只占侧栏几百像素时，
			 *  用视口宽度会把手机档错判进来（截图里那个满屏抽屉就是这么来的）。
			 *  形态一律「侧栏式」：上下贴容器边界、右侧贴边、只给左侧两角圆角、阴影朝左投。 */
			/** 卡片宽度：**基准是容器宽度的 75%**，两侧各有一条边界：比例 / 列表下限 / 防超宽上限。 */
			const DRAWER_RATIO = 0.75;
			const DRAWER_MAX_W = 900;
			/** 列表侧最小宽度：窄容器下它优先于 75% 的比例（卡片让出宽度给列表）。 */
			const LIST_MIN_W = 120;

			/** 列表请求要的字段集：**骨架 + 长字段**。
			 *  服务端把 `fields` 当**追加**（骨架 ∪ fields，queries.js:80），所以这里只列骨架之外还要的键。
			 *  历史教训：曾经它有「替换骨架」的语义，只传 reason 会把 title/status 全裁空（实测整列标题空白）。
			 *  `refs` 是验收确认框要显示的产物路径（m0.63.239）—— 每条路径几十字节，比再取一次详情便宜。 */
			const LIST_FIELDS_WITH_REASON = [
				"id", "title", "status", "kind", "weight", "agent", "block",
				"section", "parent", "parentId", "depth", "archivedOn", "reason", "refs",
				// m0.63.244：「已完成」档按有效时间倒序要用这两个（排序键 completeTime → done → updateTime）
				"completeTime", "done",
			].join(",");

			/** 容器宽度归一：非数字/非正数时兜底 900，否则按实际值算。 */
			function normalizeContainerWidth(containerWidth) {
				const value = Number(containerWidth);
				if (!Number.isFinite(value) || value <= 0) return 900;
				return Math.round(value);
			}

			/** 卡片宽度（不含档位覆盖）：min(防超宽上限, 比例, 容器 − 列表下限)，最后夹进容器。 */
			function drawerWidthOf(containerWidth) {
				const width = normalizeContainerWidth(containerWidth);
				const byListFloor = Math.max(0, width - LIST_MIN_W);
				const card = Math.min(DRAWER_MAX_W, Math.round(width * DRAWER_RATIO), byListFloor);
				return Math.max(0, Math.min(card, width));
			}

			/** 档位按**容器（面板）宽度**算。优先级：全屏档（<560）> 卡片宽度 > 捕获带 44 > 硬约束夹进容器。 */
			function detailLayoutOf(containerWidth) {
				const width = normalizeContainerWidth(containerWidth);
				let card = drawerWidthOf(width);
				// ① 窄档（<900）：直接全宽覆盖（H5 常规做法），capture = 0，靠关闭按钮 / 右滑关闭。
				//    m0.60.32.6：mid 档（560–900）原来还是「抽屉 + 露出列表」，用户反馈侧栏没修好 ⇒ 一并并进全屏，只留 wide（≥900）侧栏式。
				if (width < 900) card = width;
				// ② 捕获带 = 露出的那条列表；不足 TOUCH_MIN 时从卡片里再让出来。
				let capture = Math.max(0, width - card);
				if (capture > 0 && capture < TOUCH_MIN) {
					const widened = Math.min(TOUCH_MIN, width);
					card = width - widened;
					capture = widened;
				}
				// ③ 硬约束（最后一道）：卡片永不超出容器。
				card = Math.max(0, Math.min(card, width));
				capture = Math.max(0, width - card);
				const fullscreen = card >= width;
				const mode = width >= 900 ? "wide" : "narrow";
				const captureInteractive = !fullscreen && capture > 0 && mode !== "wide";
				return { mode, width: card, capture, captureInteractive, fullscreen, radius: fullscreen ? "0" : "4px 0 0 4px" };
			}


		/** 松手时是否关闭：位移过阈值，或「快速滑动」——纯函数，单测直接喂样本。 */
		function swipeShouldClose({ dx = 0, dt = 0 } = {}) {
			const distance = Math.max(0, Number(dx) || 0);
			if (distance >= SWIPE_CLOSE_PX) return true;
			if (distance < SWIPE_FAST_MIN_PX) return false;
			const ms = Math.max(1, Number(dt) || 1);
			return distance / ms >= SWIPE_CLOSE_VELOCITY;
		}
		/** 拖动过程中的卡片样式：跟手右移 + 轻微淡出（不做动画，松手才回到 0 或关闭）。 */
		function drawerDragStyleOf(dragX = 0) {
			const shift = Math.max(0, Number(dragX) || 0);
			if (!shift) return null;
			return { transform: `translate3d(${shift}px,0,0)`, opacity: Math.max(0.35, 1 - shift / 400), transition: "none" };
		}
		/** 返回键：打开抽屉时压一条历史；popstate 只关抽屉、不退页面。
		 *  m0.62.12 三条修复：
		 *  ① 换节点（A→B）不再「dispose + push」叠深栈，改用 retarget → history.replaceState 原地改标记，栈深恒为 1；
		 *  ② dispose 时若已压栈就 back() 回滚，不留残条（关抽屉/卸载时栈回到宿主那一层）；
		 *  ③ listener 只认领自己那条（event.state.mossTasksDrawer === 当前 id），宿主自己 popstate 不会被误当成「用户要关抽屉」。 */
		function createDrawerHistory(win) {
			let pushed = false;
			let listener = null;
			let done = false;
			let expectedId = null;
			let onCloseRef = null;
			const fire = () => { if (done) return; done = true; const fn = onCloseRef; onCloseRef = null; fn?.(); };
			const claims = (event) => expectedId !== null && event?.state?.mossTasksDrawer === expectedId;
			const detach = () => {
				if (listener && win?.removeEventListener) win.removeEventListener("popstate", listener);
				listener = null;
			};
			return {
				get pushed() { return pushed; },
				get id() { return expectedId; },
				push(id, onClose) {
					if (!win?.history?.pushState || !win?.addEventListener) return false;
					try { win.history.pushState({ mossTasksDrawer: id }, ""); } catch { return false; }
					pushed = true;
					done = false;
					expectedId = id;
					onCloseRef = onClose;
					listener = (event) => {
						// ③ 认领 event.state：popstate 的 state 是「退回后所在条目」的状态。
						//   · 仍是我们的条目（state.mossTasksDrawer === 当前 id）→ 不是用户按返回，忽略；
						//   · 已经不是我们的条目（宿主自己的条目 / 没有标记）→ 用户按了返回或宿主导航了，
						//     关抽屉并清掉 pushed，避免「抽屉关了、压的那条还在栈里」。
						if (claims(event)) return;
						pushed = false;
						expectedId = null;
						detach();
						fire();
					};
					win.addEventListener("popstate", listener);
					return true;
				},
				/** 换节点：原地替换标记，不加深历史栈（栈深恒为 1）。 */
				retarget(id, onClose) {
					if (!pushed) return false;
					try {
						if (!win?.history?.replaceState) return false;
						win.history.replaceState({ mossTasksDrawer: id }, "");
					} catch { return false; }
					expectedId = id;
					if (onClose) onCloseRef = onClose;
					return true;
				},
				/** 用户主动关闭：撤掉自己压的那条历史（会触发 popstate → 走同一个 onClose，只触发一次）。 */
				unwind(onClose) {
					if (onClose) onCloseRef = onClose;
					if (!pushed) { fire(); return false; }
					pushed = false;
					expectedId = null;
					// 先摘掉 listener 再 back()：这条 popstate 是我们自己制造的，不该再被处理一次
					detach();
					try { win.history.back(); } catch { /* 忽略 */ }
					fire();
					return true;
				},
				dispose() {
					const wasPushed = pushed;
					detach();
					pushed = false;
					expectedId = null;
					onCloseRef = null;
					done = true;
					// ② 回滚：卸载/切换时若还压着一条，就退回去，避免残留 {mossTasksDrawer:"A"}
					if (wasPushed) { try { win.history.back(); } catch { /* 忽略 */ } }
				}
			};
		}

		function drawerCardStyleOf(layout, dragX = 0) {
			const fullscreen = layout?.fullscreen === true;
			return {
				...styles.drawer,
				position: "absolute",
				top: 0,
				bottom: 0,
				right: 0,
				left: "auto",
				width: `${layout?.width ?? 420}px`,
				maxWidth: "100%",
				borderRadius: layout?.radius ?? "4px 0 0 4px",
				boxShadow: "-8px 0 24px rgba(0,0,0,.24)",
				// ① 安全区：顶部/底部各吃一条 env(safe-area-inset-*)，标题栏与操作区不被刘海/手势条压住
				paddingTop: "env(safe-area-inset-top, 0px)",
				paddingBottom: "env(safe-area-inset-bottom, 0px)",
				paddingLeft: fullscreen ? "env(safe-area-inset-left, 0px)" : undefined,
				paddingRight: fullscreen ? "env(safe-area-inset-right, 0px)" : undefined,
				// ② 拖动跟手：位移与淡出都由 dragX 现算，松手才决定关闭或归位
				...drawerDragStyleOf(dragX)
			};
		}

			/** 捕获带：只盖住露出来的那条列表（capture 宽度），透明、点它收起。
			 *  不渲染的两种情形：capture 为 0（没有缺口）；或 captureInteractive === false（宽档——列表必须可点可滚，
			 *  否则那 25% 的列表被 zIndex 10003 的透明层盖住，点行变成收起抽屉，m0.62.25 的用户报障就是这个）。 */
			function drawerCaptureStyleOf(layout) {
				const capture = layout?.capture ?? 0;
				if (!capture) return null;
				if (layout?.captureInteractive === false) return null;
				return {
					position: "absolute",
					top: 0,
					bottom: 0,
					left: 0,
					width: `${capture}px`,
					zIndex: 10003,
					background: "transparent",
					boxSizing: "border-box"
				};
			}

			/** 抽屉外壳：有捕获带就包一层（点捕获带关闭），否则直接返回卡片（左栏完全可点可滚）。 */
			function drawerShellOf(layout, card, onDismiss) {
				const capture = drawerCaptureStyleOf(layout);
				if (!capture) return card;
				return h("div", {
					style: capture,
					className: "moss-drawer-capture",
					"data-moss-drawer-capture": true,
					"data-moss-drawer-mode": layout?.mode ?? "wide",
					"data-moss-drawer-capture-width": String(layout?.capture ?? 0),
					onClick: (event) => { if (event.target === event.currentTarget) onDismiss?.(); }
				}, card);
			}


		// ── 面板内打开文件：复用右侧栏文档预览（m0.62.4）────────────────────────
		// 地址格式照上游 `@deepseek-ai/dsh-util-workspace-path` 内联（各 UI 包都这么做）：
		//   dsh-resource://file/session/<encoded sessionId>/<encoded path>，`:` 保持字面（盘符）。
		const FILE_ADDRESS_PREFIX = "dsh-resource://file/";
		let previewBridge = null;   // 由 apply(ctx) 注入右侧栏导航能力
		let panelSettingsCtx = null;

		function encodeSegment(segment) {
			return encodeURIComponent(segment).replace(/%3A/gi, ":");
		}
		function encodePath(path) {
			return String(path ?? "").split("/").map(encodeSegment).join("/");
			}
		/** 地址构造：见本段顶部注释（内联上游 dsh-util-workspace-path 的实现）。 */
		function normalizeSlashes(value) {
			// 反斜杠用 charCode 拼，避免字面量在复制/生成过程中被改坏（同 detail.js 的写法）
			return String(value ?? "").split(String.fromCharCode(92)).join("/");
		}
		function stripDotSlash(value) {
			let text = value;
			while (text.startsWith("./")) text = text.slice(2);
			return text;
		}
		function sessionFileAddress(sessionId, path) {
			const normalized = stripDotSlash(normalizeSlashes(path));
			return `${FILE_ADDRESS_PREFIX}session/${encodeSegment(sessionId)}/${encodePath(normalized)}`;
		}
		/** 点击附件的打算（纯函数，便于单测）：能开就给 address，不能开给一句提示。
		 *  打不开的三种情形都只提示、不打开空白预览：文件不存在 / 没有会话上下文 / 当前环境没有右侧栏通道。
		 *  m0.62.17：地址一律用**绝对路径**（`session/<sid>/<absPath>` 里绝对路径合法且与根无关）。
		 *  旧实现把绝对路径按「板根」缩成相对——那是 workspaceRoot（dirname(baseDir)）的推导，
		 *  与会话 cwd 是两套来源，两者不等时上游会解析到错位置；上游所有调用点传的都是会话 cwd。 */
		function refOpenPlanOf(ref, options = {}) {
			const label = refNameOf(ref?.path) || String(ref?.path ?? "");
			if (!ref || ref.exists !== true) return { action: "hint", hint: `${ref?.path ?? label} 不存在，无法打开` };
			if (!ref.absPath) return { action: "hint", hint: `${label} 缺少解析后的绝对路径，无法打开` };
			if (!options.sessionId) return { action: "hint", hint: `全局面板没有会话上下文，无法打开右侧栏预览；路径（已复制）：${ref.absPath ?? ref.path}`, copy: ref.absPath ?? ref.path };
			if (!previewBridge) return { action: "hint", hint: `当前环境没有右侧栏预览通道；已复制路径：${ref.path}`, copy: ref.path };
			return { action: "open", address: sessionFileAddress(options.sessionId, ref.absPath), hint: `已在右侧栏打开 ${label}` };
		}


			/** 触发面：默认只有标题列能开详情（点状态/徽标/权重/执行者/行尾按钮都不该误开）。
			 *  **窄屏例外**：容器 < 560（narrow 档）时触控目标太小，保留整行触发——刻意的取舍，
			 *  窄屏下点状态/权重也会开抽屉；宽档一律只认标题列。 */
			function rowHandlersOf({ mode, id, onSelect }) {
				const pick = () => { onSelect?.(id); };
				const fromControl = (event) => !!event?.target?.closest?.("button, a, input, select, textarea, [data-moss-no-open]");
				const onTitleClick = (event) => { event?.stopPropagation?.(); if (fromControl(event)) return; pick(); };
				const title = {
					role: "button",
					tabIndex: 0,
					"aria-label": "查看详情",
					"data-moss-row-open": id,
					onClick: onTitleClick,
					onKeyDown: (event) => {
						if (event?.key !== "Enter" && event?.key !== " " && event?.key !== "Spacebar") return;
						if (fromControl(event)) return;
						event.preventDefault?.();
						pick();
					}
				};
				return { mode: "title", row: {}, title };
			}

			/** 行点击 → 详情会话口径（m0.62.27）：列表行只带 id，会话必须由面板自己补。
			 *  TaskList 的行点击只调 `onSelect(id)`，所以 clicked 恒为 undefined；若让它直接决定
			 *  fetchDetail 的 sessionId，详情就退化成「不带 sessionId」= 配置板（host 的 base），
			 *  而列表走的是会话板——两个 cwd 不同的工作区里节点 id 会撞名（Yws 的 m0.2.1 与
			 *  本仓的 m0.2.1 是不同节点），于是「点 A 板的行、抽屉里是 B 板的节点」。
			 *  面板会话优先：同一面板里 list / summary / detail 共用一条板解析路径。 */
			function detailSessionOf(clickedSessionId, panelSessionId) {
				return clickedSessionId ?? panelSessionId ?? null;
			}

			function nextSelection(current, id, sessionId) {
				if (!id) return null;
				if (current && current.id === id) return null;
				return { id, sessionId: sessionId ?? current?.sessionId ?? null };
			}

		/** 字节数 → 人读：34 B / 1.2 KB / 3.4 MB。 */
		function formatBytes(bytes) {
			if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
			if (bytes < 1024) return `${bytes} B`;
			if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
			return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
		}

		function padLocalTimePart(n) {
			return String(n).padStart(2, "0");
		}

		function localPartsFromDate(date) {
			return {
				year: date.getFullYear(),
				month: date.getMonth() + 1,
				day: date.getDate(),
				hours: date.getHours(),
				minutes: date.getMinutes(),
				seconds: date.getSeconds(),
				milliseconds: date.getMilliseconds(),
				dateOnly: false
			};
		}

		function parseLocalDateTimePartsOf(value) {
			if (value instanceof Date) {
				if (Number.isNaN(value.getTime())) return null;
				return localPartsFromDate(value);
			}
			if (typeof value === "number") {
				if (!Number.isFinite(value)) return null;
				const date = new Date(value);
				return Number.isNaN(date.getTime()) ? null : localPartsFromDate(date);
			}
			if (typeof value !== "string") return null;
			const text = value.trim();
			if (!text) return null;
			const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
			if (dateOnly) {
				const year = Number(dateOnly[1]); const month = Number(dateOnly[2]); const day = Number(dateOnly[3]);
				const date = new Date(year, month - 1, day, 0, 0, 0, 0);
				if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
				return { ...localPartsFromDate(date), dateOnly: true };
			}
			const zoned = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
			if (zoned) {
				const year = Number(zoned[1]); const month = Number(zoned[2]); const day = Number(zoned[3]);
				const hours = Number(zoned[4]); const minutes = Number(zoned[5]); const seconds = Number(zoned[6] ?? 0);
				const milliseconds = Number(((zoned[7] ?? "") + "000").slice(0, 3));
				const probe = new Date(Date.UTC(year, month - 1, day, hours, minutes, seconds, milliseconds));
				if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day || probe.getUTCHours() !== hours || probe.getUTCMinutes() !== minutes || probe.getUTCSeconds() !== seconds || probe.getUTCMilliseconds() !== milliseconds) return null;
				let offsetMinutes = 0;
				if (zoned[8].toUpperCase() !== "Z") {
					const sign = zoned[8][0] === "+" ? 1 : -1;
					const digits = zoned[8].slice(1).replace(":", "");
					const offsetHours = Number(digits.slice(0, 2)); const offsetMins = Number(digits.slice(2, 4));
					if (offsetHours > 23 || offsetMins > 59) return null;
					offsetMinutes = sign * (offsetHours * 60 + offsetMins);
				}
				return localPartsFromDate(new Date(probe.getTime() - offsetMinutes * 60000));
			}
			const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(text);
			if (local) {
				const year = Number(local[1]); const month = Number(local[2]); const day = Number(local[3]);
				const hours = Number(local[4]); const minutes = Number(local[5]); const seconds = Number(local[6] ?? 0);
				const milliseconds = Number(((local[7] ?? "") + "000").slice(0, 3));
				const date = new Date(year, month - 1, day, hours, minutes, seconds, milliseconds);
				if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hours || date.getMinutes() !== minutes || date.getSeconds() !== seconds || date.getMilliseconds() !== milliseconds) return null;
				return localPartsFromDate(date);
			}
			return null;
		}

		function localTimePartsOf(value) {
			return parseLocalDateTimePartsOf(value);
		}

		function formatLocalDateTimeOf(value) {
			const parts = localTimePartsOf(value);
			if (!parts) return null;
			const date = `${parts.year}-${padLocalTimePart(parts.month)}-${padLocalTimePart(parts.day)}`;
			return parts.dateOnly ? date : `${date} ${padLocalTimePart(parts.hours)}:${padLocalTimePart(parts.minutes)}`;
		}

		function formatLocalTimeOf(value) {
			const parts = localTimePartsOf(value);
			if (!parts) return null;
			return `${padLocalTimePart(parts.month)}-${padLocalTimePart(parts.day)} ${padLocalTimePart(parts.hours)}:${padLocalTimePart(parts.minutes)}`;
		}

		function localDateStampOf(value = new Date()) {
			const parts = localTimePartsOf(value);
			if (!parts) return "";
			return `${parts.year}-${padLocalTimePart(parts.month)}-${padLocalTimePart(parts.day)}`;
		}

		/** ISO / 本地 datetime / 纯日期 → 本地 MM-DD HH:mm（缺值给 —）。 */
		function formatTime(iso) {
			const text = String(iso ?? "");
			if (!text.trim()) return "—";
			const formatted = formatLocalTimeOf(iso);
			return formatted ?? text;
		}

		/** refs 路径 → 文件名（末段）。 */
		function refNameOf(path) {
			const parts = String(path ?? "").split("/");
			return parts[parts.length - 1] || String(path ?? "");
		}

		/** 一条 ref → 路径字符串。**两种形状都要认**（m0.63.251 的兜底，m0.63.252 之后只剩一层防御）：
		 *  · 契约上 `refs` 一律是**字符串数组**（列表骨架、节点字段、`/tasks-detail` 同一个形状）；
		 *  · 探测对象 `{path, exists, isDirectory, bytes, mtime, absPath}` 只在 `/tasks-detail` 的 `refInfo` 里，
		 *    或由老版本接口/手工夹具混进来 —— 把对象直接当 React child 渲染会抛错并黑掉整块面板。 */
		function refPathOf(ref) {
			if (typeof ref === "string") return ref;
			const path = ref?.path;
			return typeof path === "string" ? path : "";
		}
		/** refs 列表 → 去空后的路径字符串数组；任何入口（行内 / 行菜单 / 详情页）都先过它再进弹窗。 */
		function refPathsOf(refs) {
			return (Array.isArray(refs) ? refs : []).map(refPathOf).filter((path) => path !== "");
		}

		/** 代码类扩展名（m0.63.86）：这些文件不进附件列表 —— 用户要的是「别把代码逐条铺开」，不是「看不见」。 */
		const CODE_REF_EXTENSIONS = Object.freeze([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".cs", ".xaml", ".json", ".yml", ".yaml", ".css", ".html", ".map"]);
		/** 这条 ref 是不是代码文件（按扩展名，大小写不敏感；目录不算代码）。 */
		function isCodeRefPath(ref) {
			if (ref?.isDirectory) return false;
			const p = String(typeof ref === "string" ? ref : ref?.path ?? "").toLowerCase();
			return CODE_REF_EXTENSIONS.some((ext) => p.endsWith(ext));
		}
		/** 这条 ref 能不能进附件区（m0.122 放宽）：**非目录** ∧ 不是绝对路径。
		 *  工作区内的相对路径一律显示 —— `tasks/…`（板目录基准）与 `Copilots/…`、`docs/…`、`../Copilots/…`
		 *  （工作区根 / 板目录的上一级）都在内，因为服务端 `refCandidates` 就是按这两个基准解析的。
		 *  仍不显示的两类（各有用例钉住，别一放宽就顺手放进来）：
		 *   · 目录（`isDirectory`）—— 点开没有意义；
		 *   · 绝对路径（`D:/…`、`/…`、UNC `//…`）—— 板外的文件不该混进附件区。
		 *  反斜杠先归一：refs 由人手写，Windows 风格分隔符不该让一条登记过的文件凭空消失。 */
		function isWorkspaceRef(ref) {
			if (ref?.isDirectory === true) return false;
			const raw = String(typeof ref === "string" ? ref : ref?.path ?? "").trim();
			if (!raw) return false;
			const slashed = raw.split(String.fromCharCode(92)).join("/");
			if (/^[A-Za-z]:/.test(slashed) || slashed.startsWith("/")) return false;
			return slashed.replace(/^\.\//, "").length > 0;
		}
		/** 把 refs 拆成「能显示的行」与「折叠掉的代码文件」；顺序保持登记顺序。
		 *
		 *  m0.122：范围从「只收 `tasks/` 下的材料」放宽到「工作区内的路径」，目录与绝对路径仍先被过滤
		 *  （不计数、不折叠、不渲染）；剩下的再按 m0.63.86 的口径把代码文件折成一行。
		 *  `refs` 数据本身不动：数据保留，这里只决定显示。 */
		function refsDisplayPlanOf(refs) {
			const visible = [];
			const folded = [];
			for (const ref of refs ?? []) {
				if (!isWorkspaceRef(ref)) continue;
				(isCodeRefPath(ref) ? folded : visible).push(ref);
			}
			return { visible, folded };
		}
		function attachmentDisplayFileNameOf(path) {
			const parts = String(path ?? "").trim().replaceAll("\\", "/").split("/").filter(Boolean);
			return parts[parts.length - 1] ?? String(path ?? "");
		}
		function normalizedAttachmentPathKeyOf(value) {
			const raw = String(value ?? "").trim().replaceAll("\\", "/");
			if (!raw) return "";
			const drive = /^[A-Za-z]:/.test(raw) ? raw.slice(0, 2).toLowerCase() : "";
			const rooted = raw.startsWith("/");
			const stack = [];
			for (const segment of raw.slice(drive ? 2 : 0).split("/")) {
				if (!segment || segment === ".") continue;
				if (segment === "..") { if (stack.length && stack[stack.length - 1] !== "..") stack.pop(); else if (!rooted) stack.push(".."); continue; }
				stack.push(segment);
			}
			return `${drive || (rooted ? "/" : "")}${stack.join("/").toLowerCase()}`;
		}
		function attachmentRefsDisplayLabelsOf({ attachmentNames = [], refs = [] } = {}) {
			const groups = new Map();
			for (const name of attachmentNames) {
				const base = attachmentDisplayFileNameOf(name);
				if (!groups.has(base)) groups.set(base, []);
				groups.get(base).push({ kind: "deliverable" });
			}
			refs.forEach((ref, index) => {
				const base = attachmentDisplayFileNameOf(refPathOf(ref));
				if (!groups.has(base)) groups.set(base, []);
				groups.get(base).push({ kind: "ref", index, base, segments: String(refPathOf(ref)).trim().replaceAll("\\", "/").split("/").filter((s) => s && s !== ".") });
			});
			const labels = new Map();
			for (const [base, members] of groups) {
				const refMembers = members.filter((member) => member.kind === "ref");
				if (members.length <= 1) { for (const member of refMembers) labels.set(member.index, refNameOf(refPathOf(refs[member.index]))); continue; }
				for (const member of refMembers) {
					const segments = member.segments;
					let label = "";
					for (let depth = 2; depth <= Math.max(2, segments.length); depth += 1) {
						const candidate = segments.slice(Math.max(0, segments.length - depth)).join("/") || base;
						const collidesRef = refMembers.some((other) => other !== member && (other.segments.slice(Math.max(0, other.segments.length - depth)).join("/") || base) === candidate);
						const collidesDeliverable = members.some((deliverable) => deliverable.kind === "deliverable" && candidate === base);
						if (!collidesRef && !collidesDeliverable) { label = candidate; break; }
					}
					labels.set(member.index, label || segments.join("/") || base);
				}
			}
			return labels;
		}
		function attachmentDisplayModelOf({ attachments = [], refs = [] } = {}) {
			const live = (attachments ?? []).filter((file) => file && file.exists !== false).map((file) => ({ ...file, tags: attachmentTagStringListOf(file.tags) }));
			const nodes = [];
			const parent = [];
			const addNode = (node) => { const id = nodes.length; nodes.push(node); parent.push(id); return id; };
			live.forEach((file, index) => addNode({ kind: "deliverable", file, fileIndex: index, absKeys: [normalizedAttachmentPathKeyOf(file.path ?? file.absPath)].filter(Boolean), tags: file.tags }));
			let refCount = 0;
			for (const raw of refs ?? []) {
				const ref = raw && typeof raw === "object" ? raw : { path: refPathOf(raw) };
				const pathText = refPathOf(ref);
				const pathKey = normalizedAttachmentPathKeyOf(pathText);
				if (!pathKey) continue;
				addNode({ kind: "ref", ref, refIndex: refCount, pathText, pathKey, absKeys: [normalizedAttachmentPathKeyOf(ref.absPath)].filter(Boolean), tags: attachmentTagStringListOf(ref.tags) });
				refCount += 1;
			}
			const findRoot = (id) => { let current = id; while (parent[current] !== current) { parent[current] = parent[parent[current]]; current = parent[current]; } return current; };
			const union = (a, b) => { let ra = findRoot(a); let rb = findRoot(b); if (ra === rb) return; if (ra > rb) { const swap = ra; ra = rb; rb = swap; } parent[rb] = ra; };
			const pathOwner = new Map();
			const absOwner = new Map();
			for (let id = 0; id < nodes.length; id += 1) {
				const node = nodes[id];
				if (node.kind === "ref") {
					if (pathOwner.has(node.pathKey)) union(id, pathOwner.get(node.pathKey)); else pathOwner.set(node.pathKey, id);
				}
				for (const key of node.absKeys) {
					if (absOwner.has(key)) union(id, absOwner.get(key)); else absOwner.set(key, id);
				}
			}
			const groups = new Map();
			for (let id = 0; id < nodes.length; id += 1) {
				const root = findRoot(id);
				if (!groups.has(root)) groups.set(root, []);
				groups.get(root).push(nodes[id]);
			}
			const outAttachments = [];
			const outRefs = [];
			for (const members of groups.values()) {
				const deliverables = members.filter((member) => member.kind === "deliverable");
				const refMembers = members.filter((member) => member.kind === "ref");
				const orderedMembers = deliverables.length
					? [...deliverables, ...refMembers.filter((member) => member.ref.exists !== true), ...refMembers.filter((member) => member.ref.exists === true)]
					: members;
				const tags = attachmentTagStringListOf(orderedMembers.flatMap((member) => member.tags));
				if (deliverables.length) {
					const first = deliverables[0];
					outAttachments.push({ sort: first.fileIndex, value: { ...first.file, tags } });
					continue;
				}
				if (!refMembers.length) continue;
				const canonical = refMembers.find((member) => member.ref.exists === true) ?? refMembers[0];
				outRefs.push({ sort: Math.min(...refMembers.map((member) => member.refIndex)), value: { ...canonical.ref, path: canonical.pathText, tags } });
			}
			return { attachments: outAttachments.sort((a, b) => a.sort - b.sort).map((entry) => entry.value), refs: outRefs.sort((a, b) => a.sort - b.sort).map((entry) => entry.value) };
		}

		/** GET /tasks-detail?id=…[&cursor=…]；失败抛错，由调用方转成抽屉里的错误行。
		 *  sessionId 口径与列表/摘要完全一致（含 "panel"），避免两块板串了。
		 *  m34.5：`cursor` 传上一页的 `nextCursor` 取更早的事件（详情默认只给最近 50 条）。 */
		async function fetchDetail(id, sessionId, options = {}) {
			const cursor = typeof options?.cursor === "string" && options.cursor.trim() ? options.cursor.trim() : null;
			const boardSession = boardSessionParam(sessionId);
			const query = [
				`id=${encodeURIComponent(id)}`,
				boardSession ? `sessionId=${encodeURIComponent(boardSession)}` : null,
				cursor ? `cursor=${encodeURIComponent(cursor)}` : null,
			].filter(Boolean).join("&");
			const response = await fetch(`${DETAIL_ENDPOINT}?${query}`, { credentials: "same-origin", cache: "no-store" });
			const data = await response.json().catch(() => null);
			if (!data || data.ok !== true) {
				const message = data?.error?.message || `HTTP ${response.status}`;
				const error = new Error(message);
				error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
				error.rawMessage = message;
				throw error;
			}
			return data;
		}
		/** GET /tasks-attachment?id=…[&name=…]：任务目录下的文档类交付物（report/verify/analysis）。
		 *  不带 name 列出三个白名单文件（含 exists/bytes/path）。m0.62.53 起不再取正文：点了用右侧栏预览打开。 */
		/** 把「面板 vs 会话」的判断集中到一处：列表 / 详情 / 附件都走同一个 boardSessionParam。 */
		function boardSessionUrl(base, sessionId) {
			const param = boardSessionParam(sessionId);
			return param ? `${base}&sessionId=${encodeURIComponent(param)}` : base;
		}
		const ATTACHMENT_TAG_BUILTINS = Object.freeze(["调查", "交付", "验收"]);
		function attachmentTagStringListOf(raw) {
			if (!Array.isArray(raw)) return [];
			const out = [];
			for (const item of raw) {
				if (typeof item !== "string") continue;
				const tag = item.trim();
				if (!tag || out.includes(tag)) continue;
				out.push(tag);
			}
			return out;
		}
		function attachmentTagLibraryViewOf(raw) {
			if (raw && typeof raw === "object" && !Array.isArray(raw)) {
				const builtins = attachmentTagStringListOf(raw.builtins);
				return { builtins: builtins.length ? builtins : [...ATTACHMENT_TAG_BUILTINS], custom: attachmentTagStringListOf(raw.custom) };
			}
			return { builtins: [...ATTACHMENT_TAG_BUILTINS], custom: attachmentTagStringListOf(raw) };
		}
		function attachmentTagLibraryMetaOf(view) {
			const field = view?.editable?.attachmentTagLibrary;
			const raw = field && typeof field === "object" ? field : {};
			const fallback = attachmentTagLibraryViewOf(Array.isArray(raw.custom) ? raw : view?.config?.workflow?.attachmentTagLibrary);
			const builtins = attachmentTagStringListOf(raw.builtins);
			const max = Number(raw.max);
			const maxTagLength = Number(raw.maxTagLength);
			return {
				key: "attachmentTagLibrary",
				label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "附件标签库",
				builtins: builtins.length ? builtins : fallback.builtins,
				custom: attachmentTagStringListOf(raw.custom),
				max: Number.isFinite(max) && max > 0 ? Math.floor(max) : 32,
				maxTagLength: Number.isFinite(maxTagLength) && maxTagLength > 0 ? Math.floor(maxTagLength) : 32,
				description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : "内置「调查 / 交付 / 验收」固定可用且不可删除或改名；自定义标签可增删，最多 32 个，每个 1–32 码点，不允许重复；保存后立即生效，无需重启 DSH。删除自定义标签不会清除已有附件上的旧标签。",
			};
		}
		function attachmentTagInputErrorOf(raw, { custom = [], builtins = ATTACHMENT_TAG_BUILTINS, max = 32, maxTagLength = 32 } = {}) {
			const tag = String(raw ?? "").trim();
			if (!tag) return "标签不能为空";
			if (/[\u0000-\u001f\u007f]/.test(tag)) return "标签不能包含控制字符";
			if ([...tag].length > maxTagLength) return `单个标签最长 ${maxTagLength} 码点`;
			if (builtins.includes(tag)) return `内置标签「${tag}」已存在，不能重复添加`;
			if (custom.includes(tag)) return `标签「${tag}」已存在`;
			if (custom.length >= max) return `最多 ${max} 个自定义标签`;
			return null;
		}
		function hostMarkdownTextOf(primitives) {
			const component = primitives?.MarkdownText ?? null;
			if (typeof component === "function") return component;
			if (component && typeof component === "object" && [Symbol.for("react.memo"), Symbol.for("react.forward_ref"), Symbol.for("react.lazy")].includes(component.$$typeof)) return component;
			return null;
		}
		function attachmentMarkdownAssetPathOf(raw) {
			if (typeof raw !== "string") return null;
			let text = raw.trim();
			if (text.startsWith("<") && text.endsWith(">")) text = text.slice(1, -1).trim();
			if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;
			let decoded;
			try { decoded = decodeURIComponent(text); } catch { decoded = text; }
			if (typeof decoded !== "string" || !decoded.trim() || /[\u0000-\u001f\u007f]/.test(decoded)) return null;
			if (decoded.startsWith("/") || decoded.startsWith("\\") || /^[A-Za-z]:/.test(decoded) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(decoded)) return null;
			if (decoded.includes("\\") || decoded.includes("?") || decoded.includes("#")) return null;
			const segments = decoded.split("/");
			const stack = [];
			for (const segment of segments) {
				if (!segment || segment === ".") continue;
				if (segment === "..") { if (!stack.length) return null; stack.pop(); continue; }
				stack.push(segment);
			}
			if (!stack.length) return null;
			if (/%[0-9a-fA-F]{2}/.test(text)) {
				if (segments.some((segment) => segment === "..") || /%(2e|2f|5c)/i.test(decoded)) return null;
			}
			return decoded;
		}
		function attachmentMarkdownAssetOriginOf(explicit) {
			const candidate = explicit !== undefined ? explicit : (typeof window !== "undefined" && window.location ? window.location.origin : "");
			if (typeof candidate !== "string" || !candidate.trim()) return null;
			try {
				const parsed = new URL(candidate);
				return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
			} catch {
				return null;
			}
		}
		function attachmentMarkdownAssetUrlOf({ nodeId, source, name, asset, sessionId = null, baseOrigin = undefined } = {}) {
			const origin = attachmentMarkdownAssetOriginOf(baseOrigin);
			if (!origin) return null;
			const idText = typeof nodeId === "string" ? nodeId.trim() : "";
			const sourceText = typeof source === "string" ? source.trim() : "";
			const nameText = typeof name === "string" ? name.trim() : "";
			if (!idText || !nameText || (sourceText !== "deliverable" && sourceText !== "ref")) return null;
			const path = attachmentMarkdownAssetPathOf(asset);
			if (!path) return null;
			const relative = attachmentViewUrlOf({ nodeId: idText, source: sourceText, name: nameText, asset: path, sessionId });
			try {
				const url = new URL(relative, origin);
				return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
			} catch {
				return null;
			}
		}
		async function fetchAttachments(id, sessionId) {
			const url = boardSessionUrl(`${ATTACHMENT_ENDPOINT}?id=${encodeURIComponent(id)}`, sessionId);
			const response = await fetch(url, { credentials: "same-origin", cache: "no-store" });
			const data = await response.json().catch(() => null);
			if (!data || data.ok !== true) {
				const message = data?.error?.message || `HTTP ${response.status}`;
				const error = new Error(message);
				error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
				error.rawMessage = message;
				throw error;
			}
			const files = Array.isArray(data.files) ? data.files : [];
			return { files: files.map((file) => ({ ...file, tags: attachmentTagStringListOf(file?.tags) })), tagLibrary: attachmentTagLibraryViewOf(data.tagLibrary) };
		}

		const ATTACHMENT_VIEW_IMAGE_EXTS = Object.freeze(["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"]);
		const ATTACHMENT_VIEW_MD_EXTS = Object.freeze(["md", "markdown"]);
		const ATTACHMENT_VIEWER_MIN_SCALE = 0.25;
		const ATTACHMENT_VIEWER_MAX_SCALE = 8;
		const ATTACHMENT_VIEWER_ZOOM_STEP = 1.25;
		const ATTACHMENT_VIEWER_MAX_ZOOM = 2;
		function attachmentViewerExtOf(name) {
			const base = refNameOf(String(name ?? ""));
			const dot = base.lastIndexOf(".");
			return dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
		}
		function attachmentViewerKindOf(name) {
			const ext = attachmentViewerExtOf(name);
			if (ATTACHMENT_VIEW_MD_EXTS.includes(ext)) return "markdown";
			if (ATTACHMENT_VIEW_IMAGE_EXTS.includes(ext)) return "image";
			return null;
		}
		function attachmentViewerTypeLabelOf(item) {
			const ext = attachmentViewerExtOf(item?.displayName ?? item?.name ?? "");
			const suffix = ext ? `（${ext.toUpperCase()}）` : "";
			return item?.kind === "image" ? `图片${suffix}` : `Markdown${suffix}`;
		}
		function attachmentViewerItemsOf({ attachments = [], refs = [] } = {}) {
			const items = [];
			for (const file of attachments ?? []) {
				if (!file || file.exists === false || file.isDirectory === true) continue;
				const name = String(file.name ?? "");
				const kind = attachmentViewerKindOf(name);
				if (!kind) continue;
				items.push({ key: `deliverable:${name}`, source: "deliverable", name, requestName: name, displayName: refNameOf(name), kind, records: [file], bytes: file.bytes, metadata: file.metadata, tags: attachmentTagStringListOf(file.tags) });
			}
			for (const ref of refsDisplayPlanOf(refs).visible) {
				if (!ref || ref.exists !== true || ref.isDirectory === true || isCodeRefPath(ref)) continue;
				const raw = String(ref.path ?? "");
				const kind = attachmentViewerKindOf(raw);
				if (!kind) continue;
				items.push({ key: `ref:${raw}`, source: "ref", name: raw, requestName: raw, path: raw, displayName: refNameOf(raw), kind, records: [ref], bytes: ref.bytes, metadata: ref.metadata, tags: attachmentTagStringListOf(ref.tags) });
			}
			return items;
		}
		function attachmentViewUrlOf({ nodeId, source, name, asset = null, sessionId } = {}) {
			const assetPart = typeof asset === "string" && asset ? `&asset=${encodeURIComponent(asset)}` : "";
			const base = `${ATTACHMENT_VIEW_ENDPOINT}?id=${encodeURIComponent(nodeId ?? "")}&source=${encodeURIComponent(source ?? "")}&name=${encodeURIComponent(name ?? "")}${assetPart}`;
			return boardSessionUrl(base, sessionId);
		}
		async function fetchAttachmentView({ nodeId, source, name, item, sessionId, signal } = {}) {
			const kind = item?.kind ?? attachmentViewerKindOf(name ?? item?.name);
			const url = attachmentViewUrlOf({ nodeId, source: source ?? item?.source, name: name ?? item?.requestName ?? item?.name, sessionId });
			const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
			if (response?.ok === false || (Number(response?.status) >= 400)) {
				let message = `HTTP ${response?.status ?? "错误"}`;
				try {
					const data = await response.json();
					if (data?.error?.message) message = String(data.error.message);
				} catch { /* 响应不是 JSON 时保留状态码提示 */ }
				const error = new Error(message);
				error.code = response?.status ?? null;
				throw error;
			}
			const contentType = String(response?.headers?.get?.("content-type") ?? response?.headers?.get?.("Content-Type") ?? "");
			if (kind === "image") {
				const blob = typeof response?.blob === "function" ? await response.blob() : null;
				if (!blob) throw new Error("图片响应为空");
				const objectUrl = URL.createObjectURL(blob);
				return { kind: "image", blob, objectUrl, size: Number(blob.size) || 0, contentType };
			}
			const text = typeof response?.text === "function" ? await response.text() : "";
			return { kind: "markdown", text: String(text ?? ""), contentType };
		}
		function attachmentViewerSourceLabelOf(source) {
			return source === "deliverable" ? "交付物" : "引用";
		}
		const ATTACHMENT_INFO_PANEL_ID = "moss-attachment-info-panel";
		function attachmentViewerInfoSummaryOf(item) {
			const name = String(item?.displayName ?? item?.name ?? "");
			const type = attachmentViewerTypeLabelOf(item);
			const size = item?.bytes !== null && item?.bytes !== undefined && Number.isFinite(Number(item.bytes)) ? formatBytes(Number(item.bytes)) : "—";
			return [name, type, size].filter(Boolean).join(" · ");
		}
		function attachmentViewerMetadataRowsOf(metadata) {
			if (!metadata) return [];
			const rows = [];
			if (Array.isArray(metadata)) {
				for (const entry of metadata) {
					if (!entry || typeof entry !== "object") continue;
					const label = entry.label ?? entry.key ?? "";
					const value = entry.value;
					if (!label || value === null || value === undefined || value === "") continue;
					rows.push({ key: String(entry.key ?? entry.id ?? label), label: String(label), value: String(value) });
				}
				return rows;
			}
			if (typeof metadata === "object") {
				for (const [key, value] of Object.entries(metadata)) {
					if (value === null || value === undefined || value === "") continue;
					rows.push({ key, label: key, value: String(value) });
				}
			}
			return rows;
		}
		function attachmentViewerInfoOf(item, options = {}) {
			const rows = [
				{ key: "name", label: "文件名", value: String(item?.displayName ?? item?.name ?? "") },
				{ key: "type", label: "类型", value: attachmentViewerTypeLabelOf(item) },
				{ key: "size", label: "大小", value: Number.isFinite(Number(item?.bytes)) && item?.bytes !== null && item?.bytes !== undefined ? formatBytes(Number(item.bytes)) : "—" },
				{ key: "source", label: "来源", value: attachmentViewerSourceLabelOf(item?.source) },
			];
			const width = Number(options?.naturalWidth);
			const height = Number(options?.naturalHeight);
			if (item?.kind === "image" && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
				rows.push({ key: "dimensions", label: "图片尺寸", value: `${Math.round(width)} × ${Math.round(height)}` });
			}
			const metadata = attachmentViewerMetadataRowsOf(options?.metadata ?? item?.metadata);
			return { title: "附件信息", summary: attachmentViewerInfoSummaryOf(item), rows, metadata, emptyMetadata: metadata.length === 0 };
		}
		function attachmentViewerClampScaleOf(scale) {
			const value = Number(scale);
			if (!Number.isFinite(value)) return 1;
			return Math.min(ATTACHMENT_VIEWER_MAX_SCALE, Math.max(ATTACHMENT_VIEWER_MIN_SCALE, value));
		}
		function attachmentViewerRotateOf(rotation, delta = 0) {
			const value = (Number(rotation) || 0) + (Number(delta) || 0);
			return ((Math.round(value) % 360) + 360) % 360;
		}
		function attachmentViewerBaseSizeOf(naturalWidth, naturalHeight, stageWidth, stageHeight) {
			const nw = Number(naturalWidth), nh = Number(naturalHeight), sw = Number(stageWidth), sh = Number(stageHeight);
			if (![nw, nh, sw, sh].every((n) => Number.isFinite(n) && n > 0)) return { width: 0, height: 0 };
			const ratio = Math.min(sw / nw, sh / nh);
			return { width: nw * ratio, height: nh * ratio };
		}
		function attachmentViewerPanBoundsOf(transform, metrics = {}) {
			const scale = attachmentViewerClampScaleOf(transform?.scale);
			const rotation = attachmentViewerRotateOf(transform?.rotation);
			const baseWidth = Number(metrics?.baseWidth) || 0;
			const baseHeight = Number(metrics?.baseHeight) || 0;
			const stageWidth = Number(metrics?.stageWidth) || 0;
			const stageHeight = Number(metrics?.stageHeight) || 0;
			if (!(baseWidth > 0 && baseHeight > 0 && stageWidth > 0 && stageHeight > 0)) return { maxX: 0, maxY: 0 };
			const swapped = Math.round(rotation / 90) % 2 !== 0;
			const boxWidth = (swapped ? baseHeight : baseWidth) * scale;
			const boxHeight = (swapped ? baseWidth : baseHeight) * scale;
			return { maxX: Math.max(0, (boxWidth - stageWidth) / 2), maxY: Math.max(0, (boxHeight - stageHeight) / 2) };
		}
		function attachmentViewerClampPanOf(transform, metrics = {}) {
			const scale = attachmentViewerClampScaleOf(transform?.scale);
			const rotation = attachmentViewerRotateOf(transform?.rotation);
			const bounds = attachmentViewerPanBoundsOf({ ...transform, scale, rotation }, metrics);
			const x = Number(transform?.x) || 0;
			const y = Number(transform?.y) || 0;
			return { scale, rotation, x: Math.min(bounds.maxX, Math.max(-bounds.maxX, x)), y: Math.min(bounds.maxY, Math.max(-bounds.maxY, y)) };
		}
		function attachmentViewerResetTransformOf() {
			return { scale: 1, rotation: 0, x: 0, y: 0 };
		}
		function attachmentViewerWheelFactorOf(deltaY, step = 1.12) {
			const delta = Number(deltaY) || 0;
			if (delta === 0) return 1;
			const base = Number(step) > 0 ? Number(step) : 1.12;
			return delta < 0 ? base : 1 / base;
		}
		function attachmentViewerWheelZoomOf(transform, deltaY, options = {}) {
			const current = attachmentViewerClampPanOf(transform, options);
			const factor = attachmentViewerWheelFactorOf(deltaY, options.step);
			const nextScale = attachmentViewerClampScaleOf(current.scale * factor);
			const ratio = nextScale / current.scale;
			const pointerX = Number(options.pointerX) || 0;
			const pointerY = Number(options.pointerY) || 0;
			const x = current.x * ratio + (1 - ratio) * pointerX;
			const y = current.y * ratio + (1 - ratio) * pointerY;
			return attachmentViewerClampPanOf({ ...current, scale: nextScale, x, y }, options);
		}
		function attachmentViewerZoomToOf(transform, nextScale, options = {}) {
			const current = attachmentViewerClampPanOf(transform, options);
			const scale = attachmentViewerClampScaleOf(nextScale);
			const ratio = scale / current.scale;
			return attachmentViewerClampPanOf({ ...current, scale, x: current.x * ratio, y: current.y * ratio }, options);
		}
		function attachmentViewerDoubleClickOf(transform, options = {}) {
			const current = attachmentViewerClampPanOf(transform, options);
			const isFit = Math.abs(current.scale - 1) < 0.001 && Math.abs(current.x) < 0.5 && Math.abs(current.y) < 0.5;
			if (isFit) return attachmentViewerClampPanOf({ ...current, scale: Math.min(ATTACHMENT_VIEWER_MAX_SCALE, ATTACHMENT_VIEWER_MAX_ZOOM), x: 0, y: 0 }, options);
			return attachmentViewerClampPanOf({ ...current, scale: 1, x: 0, y: 0 }, options);
		}
		function attachmentViewerTouchMovePlanOf({ gesture = null, swipe = null, touches = [], insideProtected = false, cancelable = true } = {}) {
			const canCancel = cancelable !== false;
			if (gesture && (gesture.mode === "pinch" || gesture.mode === "pan")) {
				return { axis: swipe?.axis ?? null, guard: Boolean(swipe?.guard), prevent: canCancel, wantsPrevent: true, reason: gesture.mode };
			}
			if (!swipe) return { axis: null, guard: false, prevent: false, wantsPrevent: false, reason: "no-swipe" };
			const list = Array.isArray(touches) ? touches : (touches ? Array.from(touches) : []);
			const touch = list[0];
			const dx = Number(touch?.clientX) - Number(swipe.x);
			const dy = Number(touch?.clientY) - Number(swipe.y);
			let axis = swipe.axis ?? null;
			let guard = Boolean(swipe.guard) || Boolean(insideProtected);
			if (!axis && list.length === 1 && Number.isFinite(dx) && Number.isFinite(dy)) {
				if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) axis = "x";
				else if (Math.abs(dy) > 8) axis = "y";
			}
			const wantsPrevent = axis === "x" && !guard && list.length === 1 && Number.isFinite(dx) && Number.isFinite(dy);
			return { axis, guard, prevent: wantsPrevent && canCancel, wantsPrevent, reason: wantsPrevent ? (canCancel ? "horizontal" : "non-cancelable") : (guard ? "protected" : axis === "y" ? "vertical" : "unclassified") };
		}

		/** 底部抽屉的进入位移（m0.63.109 定稿）：从视口下方滑上来，出现/消失都靠 transform 过渡。 */
		/** 展开态内容区上限（m0.63.109 定稿）：52vh，够看十几行。 */
		const OPERATION_EXPANDED_MAX = "40vh";
		/** 收起态也要能看清「在等什么」：按同一套行高口径露 2 行（不写死像素，也不是 0）。 */
		const COLLAPSED_REASON_LINES = 3;
		/** 详情（m30.3.2）：默认折叠到 8 行，展开用与说明区同一个上限。 */
		const COLLAPSED_DETAIL_LINES = 8;
		/** 事件区（m0.63.295）：默认只露最近 5 条（一屏内不滚），点「展开全部」才进定高滚动。 */
		const EVENT_PREVIEW_COUNT = 5;
		const SHEET_ENTER_TRANSFORM = "translateY(100%)";
		const SHEET_OPEN_TRANSFORM = "translateY(0)";
		// 内容区四主区真实顺序（底部操作 footer 固定在滚动区外）。
		const DRAWER_SECTIONS = ["状态", "详情", "附件", "事件", "操作"];

		/** 面板动作 → 请求：approve / reject 打 /tasks-review；unblock 复用既有的 /tasks/set。
		 *  驳回缺理由在这里先拦一道（服务端也会拦，报 reason-required）。 */

		/** 抽屉本体：**无 hooks 的纯函数**（抽屉状态在 SummaryView，测试可直接调用断言 DOM）。 */
		// ── 说明（reason）的最小 Markdown 渲染（m0.62.29）────────────────────────
		// 只支持这几种语法：**粗体**、`行内代码`、行首 "- " / "1. " 列表、空行分段。
		// **返回 React 元素数组**，绝不拼 HTML 字符串 —— reason 是用户输入，
		// 用元素树把「内容」与「结构」分开，注入在结构上就不可能生效（不依赖"记得转义"）。
		/** `reviews[].decision` → 中文文案（m0.63.149）。
		 *  · `block` 是 leader 强制置挡（规则要求 force+理由），文案用中性「强制」，不写团队角色名；
		 *  · 未知取值一律给中文兜底，**不回显英文枚举**——用户不该在界面上看到 block/reopen 这种代码值。 */
		const REVIEW_DECISION_LABELS = Object.freeze({
			approve: "同意",
			reject: "驳回",
			unblock: "解除阻塞",
			block: "置挡",
			reopen: "打回重做"
		});
		/** 一条 review 的显示文案；`forced:true` 时补「强制」（不写团队角色名，别队没有 leader 这套）。 */
		function reviewLabelOf(review) {
			const decision = String(review?.decision ?? "").trim();
			const base = REVIEW_DECISION_LABELS[decision] ?? (decision ? "其他审核记录" : "审核记录");
			return review?.forced === true ? `${base}（强制）` : base;
		}

		/** 记录类型 → 文案 / 字形 / 配色（m30.3.1：**唯一映射**，别在渲染处散落 if/else）。
		 *  m34.5.1：时间线读的是 `node.events` 的 **11 种事件类型**；旧 records 的 7 种留着兼容历史形状，
		 *  但**兜底不许再用「评论」**——那会把「交活 / 派单 / 阻塞」全伪装成正常记录（真机发现的缺陷）。 */
		const RECORD_TYPE_META = Object.freeze({
			// —— 事件类型（node.events，11 种）——
			created: Object.freeze({ label: "创建", mark: "＋", tone: Object.freeze({ fg: "#3a5a7a", bg: "#eaf1f8" }) }),
			arranged: Object.freeze({ label: "派单", mark: "→", tone: Object.freeze({ fg: "#5b3f8b", bg: "#f1ebfa" }) }),
			completed: Object.freeze({ label: "交活", mark: "✓", tone: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" }) }),
			reopened: Object.freeze({ label: "打回", mark: "↺", tone: Object.freeze({ fg: "#8a6d3b", bg: "#fcf3e2" }) }),
			reviewed: Object.freeze({ label: "验收通过", mark: "签", tone: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" }) }),
			reviewed_to: Object.freeze({ label: "验收改派", mark: "⇢", tone: Object.freeze({ fg: "#5b3f8b", bg: "#f1ebfa" }) }),
			blocked: Object.freeze({ label: "阻塞", icon: "block", tone: BLOCK_TONE }),
			unblocked: Object.freeze({ label: "解除阻塞", mark: "✓", tone: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" }) }),
			changed: Object.freeze({ label: "修改", mark: "✎", tone: QUEUED_TONE }),
			comment: Object.freeze({ label: "评论", mark: "✎", tone: QUEUED_TONE }),
			removed: Object.freeze({ label: "作废", mark: "✕", tone: Object.freeze({ fg: "#8a6d3b", bg: "#fcf3e2" }) }),
			// —— 旧 records 形状（历史数据 / 兼容渲染）——
			block: Object.freeze({ label: "阻塞", icon: "block", tone: BLOCK_TONE }),
			unblock: Object.freeze({ label: "解除阻塞", mark: "✓", tone: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" }) }),
			// 说明追加（m0.63.235）：与「评论」区分开 —— 它不是新写的意见，而是把旧说明往后接了一段
			"reason-amend": Object.freeze({ label: "追加说明", mark: "＋", tone: Object.freeze({ fg: "#5b3f8b", bg: "#f1ebfa" }) }),
			accept: Object.freeze({ label: "验收通过", mark: "签", tone: Object.freeze({ fg: "#2f6b3b", bg: "#eaf5ec" }) }),
			reject: Object.freeze({ label: "驳回", mark: "退", tone: Object.freeze({ fg: "#8a6d3b", bg: "#fcf3e2" }) }),
			"review-canceled": Object.freeze({ label: "取消待验收", mark: "撤", tone: Object.freeze({ fg: "#8a6d3b", bg: "#fcf3e2" }) }),
		});
		/** 未知类型的中性兜底：**不是「评论」**。写成独立常量，是为了让「兜底文案」一眼可改、也可被测到。 */
		const OTHER_EVENT_META = Object.freeze({ label: "其他事件", mark: "·", tone: Object.freeze({ fg: "#5a5a5a", bg: "#f0f0f0" }) });
		/** 事件类型里「理由可空」的那些：空时**不渲染理由行**，而不是显示「（无理由）」。 */
		const REASON_OPTIONAL_TYPES = new Set(["created", "arranged", "completed", "reviewed", "reviewed_to", "changed", "removed"]);
		function recordMetaOf(type) {
			return RECORD_TYPE_META[String(type ?? "")] ?? OTHER_EVENT_META;
		}

		/** 「在等谁」的展示文案。键是 `waitFor` 的取值（m0.63.237 起写侧只发这个键，读侧归一也在服务端做完）：
		 *  user / leader / member 三个都在用 —— `member` 是「等某个成员」的打回挡。 */
		const BLOCKED_TO_LABELS = Object.freeze({ user: "用户", leader: "leader", member: "成员" });
		/** 身份文案（m0.63.280）：事件的 `by` 归一为 `user / leader / member / system / member:<name>`
		 *  与 `user:<name> / leader:<name>`（`events.js` 的 `actorOf`）。界面上「用户」不能写成 `user`。 */
		function actorTextOf(by) {
			const raw = String(by ?? "").trim();
			if (!raw) return "—";
			if (raw === "user") return "用户";
			if (raw === "leader") return "leader";
			if (raw === "member") return "成员";
			if (raw === "system") return "系统";
			const named = /^(user|leader|system|member):(.+)$/.exec(raw);
			if (!named) return raw;
			const who = named[1] === "user" ? "用户" : named[1] === "member" ? "成员" : named[1];
			return `${who} ${named[2].trim()}`;
		}
		/** 旧词（`blockedBy`）：只给没有事件的旧板兜底。它的 `manual` 分不清 leader 与用户，
		 *  所以**有事件时一律以事件的 `by` 为准**（m0.63.280）。 */
		const BLOCKED_BY_LABELS = Object.freeze({
			review: "系统（待验收）", manual: "leader", propagate: "系统（全部子任务受阻）",
			user: "用户", leader: "leader", member: "成员", system: "系统",
		});
		/** 最近一条 `blocked` 事件：置挡原因与「谁置的」都从它取（字段只有旧词，且已被事件取代）。 */
		function lastBlockedEventOf(node, page = null) {
			const events = Array.isArray(page?.items) ? page.items : (Array.isArray(node?.events?.items) ? node.events.items : []);
			return events.find((event) => event?.type === "blocked") ?? null;
		}
		function blockedByTextOf(node) {
			const event = lastBlockedEventOf(node);
			if (event) {
				// 上浮挡的机制名不在 `by` 里（只会是 system）：靠 `blockedBy=propagate` 保留辨识。
				if (String(event.by ?? "") === "system" && String(node?.blockedBy ?? "") === "propagate") return "系统（全部子任务受阻）";
				return actorTextOf(event.by);
			}
			const legacy = node?.blockedBy;
			return BLOCKED_BY_LABELS[String(legacy ?? "")] ?? (legacy ? String(legacy) : null);
		}
		/** 验收标记的显示批：`pending` → 待验收（等签字），`accepted` → 已验收。缺键不显示（不涉及验收）。 */
		function reviewStateTextOf(node) {
			const state = reviewedOf(node);
			return state ? REVIEWED_LABELS[state] : null;
		}
		/** 最近一条验收事件：详情页要给「谁在什么时候签的」。事件已按 seq 倒序（recordsOf）。 */
		function lastAcceptOf(detail) {
			return recordsOf(detail).find((record) => record.type === "accept") ?? null;
		}

		/** 事件分页（m34.5）：详情抽屉读 `node.events` 的页对象，决定要不要显示「载入更多」。 */
		function eventsPageOfDetail(detail) {
			const page = detail?.node?.events ?? detail?.events ?? null;
			if (!page || !Array.isArray(page.items)) return { items: [], hasMore: false, nextCursor: null };
			return { items: page.items, hasMore: page.hasMore === true, nextCursor: page.nextCursor ?? null };
		}

		/** 把「载入更多」取到的更早几页并进详情（纯函数）：按 seq 去重，保持最新在前。
		 *  不改原对象 —— 渲染层拿合并结果，状态里保留服务端原样，回退只需丢掉 pages。 */
		function withMoreEvents(detail, pages = []) {
			const base = eventsPageOfDetail(detail);
			const extra = (Array.isArray(pages) ? pages : []).flatMap((page) => (Array.isArray(page?.items) ? page.items : []));
			if (!extra.length) return detail;
			const seen = new Set();
			const items = [];
			for (const item of [...base.items, ...extra]) {
				const key = item?.seq ?? `${item?.type}:${item?.at}`;
				if (seen.has(key)) continue;
				seen.add(key);
				items.push(item);
			}
			const last = (Array.isArray(pages) ? pages[pages.length - 1] : null) ?? {};
			// 事件总数（m0.63.295）：页对象自带 `total`，合并后的页对象也要保住它 ——
			// 「展开全部 N 条」的 N 取全量条数，翻过页之后不能用已载入条数顶替。
			const total = [detail?.node?.events?.total, detail?.events?.total, last.total]
				.map((value) => Number(value))
				.find((value) => Number.isFinite(value));
			return {
				...detail,
				node: {
					...(detail?.node ?? {}),
					events: { items, hasMore: last.hasMore === true, nextCursor: last.nextCursor ?? null, ...(Number.isFinite(total) ? { total } : {}) },
				},
			};
		}

		/** accept 弹窗的「下一验收人」选项（m34.5）：普通任务只到 leader / 结束；`kind=report` 才给「交给用户」。 */
		function nextReviewerOptionsOf(node) {
			const isReport = String(node?.kind ?? "") === "report";
			const options = [
				{ value: "leader", label: "等 leader 复核" },
				{ value: "member", label: "等成员复核" },
				{ value: "end", label: "链到此结束（已验收）" },
			];
			return isReport ? [...options.slice(0, 2), { value: "user", label: "交给用户看" }, options[2]] : options;
		}

		/** 作废（m34.5）：末条事件是 `removed` 的节点默认隐藏，开关后可显示。 */
		function isRemovedNode(node) {
			const events = Array.isArray(node?.events?.items) ? node.events.items : [];
			if (!events.length) return false;
			return events[0]?.type === "removed";
		}

		/** 报告类标记（m34.5）：`kind=report` 的链尾固定到用户。 */
		function reportMarkOf(node) {
			return String(node?.kind ?? "") === "report" ? "报告" : null;
		}

		/** 置挡原因（m34.5）：从末条 `blocked` 事件取，不再读已下线的 `lastBlockReason`。 */
		function blockReasonFromEvents(node, page = null) {
			const events = Array.isArray(page?.items) ? page.items : (Array.isArray(node?.events?.items) ? node.events.items : []);
			const hit = events.find((event) => event?.type === "blocked") ?? null;
			if (!hit) return null;
			const text = hit.comment ?? hit.blockReason ?? null;
			return typeof text === "string" && text.trim() ? text.trim() : null;
		}

		/** 详情时间线（m34.1.2）：数据源只剩 `detail.events`（分页：`items` 最新在前）。
		 *  这里把事件翻成时间线原来的形状（type/at/by/reason/blockReason），渲染代码不用改；
		 *  完整的分页加载（「载入更多」）属于 m34.5。 */
		const EVENT_LABEL_TYPE = Object.freeze({
			blocked: "block",
			unblocked: "unblock",
			reviewed: "accept",
			reopened: "comment",
			completed: "comment",
			arranged: "comment",
		});
		function recordsOf(detail, { flows = null } = {}) {
			// 两条详情路由的事件位置不同：`/tasks-details`(node.events) 与 `/tasks-detail`(顶层同形)，
			// 这里两处都认，别让面板因为走哪条路由而空着。
			const page = detail?.node?.events ?? detail?.events;
			const items = Array.isArray(page?.items) ? page.items : [];
			// 接口给的是「最新在前」，但这里仍按 seq/at 再排一次：渲染顺序不该依赖调用方的输入次序。
			const sorted = [...items].sort((a, b) => {
				const sa = Number(a?.seq); const sb = Number(b?.seq);
				if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sb - sa;
				const ta = Date.parse(String(a?.at ?? "")); const tb = Date.parse(String(b?.at ?? ""));
				return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
			});
			// 阶段段在**排好序的全量事件**上推（m0.97）：调用方可能只渲染前几条或按类型筛，
			// 反推必须看完整时间线，否则「页内无跃迁」这个判据会失真。
			const stageTexts = eventStageTextsOf(detail?.node ?? null, sorted, flows);
			return sorted.map((event, index) => {
				const stage = stageTexts?.[index] ?? null;
				return {
					type: EVENT_LABEL_TYPE[event?.type] ?? event?.type ?? "comment",
					eventType: event?.type ?? null,
					at: event?.at ?? null,
					by: event?.by ?? null,
					reason: event?.comment ?? null,
					...(stage?.text ? { stageText: stage.text } : {}),
					...(stage?.reason ? { stageUnknown: stage.reason, stageTitle: stage.title } : {}),
					...(Array.isArray(event?.to) && event.to.length ? { to: [...event.to] } : {}),
					...(typeof event?.blockReason === "string" && event.blockReason.trim() ? { blockReason: event.blockReason } : {}),
				};
			});
		}

		/** 时间展示：按浏览器本地时区输出 `YYYY-MM-DD HH:mm`（纯日期只给日期）；空值返回 null，无效串保持原样。 */
		function timeTextOf(value) {
			if (typeof value === "string") {
				if (!value.trim()) return null;
				const formatted = formatLocalDateTimeOf(value);
				return formatted ?? value;
			}
			if (value instanceof Date || typeof value === "number") {
				return formatLocalDateTimeOf(value);
			}
			return null;
		}

		/** 把文本里的节点 id（m0 / m0.1 / m0.63.45）切成可点元素；当前节点自己的 id 不链接，
		 *  文件路径里的同名片段（前后是 / - .）也不链接。调用方没给 onOpenNode 时原样返回字符串。 */
		function splitNodeLinks(text, options = {}) {
			const source = String(text ?? "");
			const onOpenNode = options?.onOpenNode;
			if (typeof onOpenNode !== "function") return [source];
			const current = options?.currentNodeId ?? null;
			const pattern = new RegExp("m" + String.fromCharCode(92) + "d+(?:" + String.fromCharCode(92) + "." + String.fromCharCode(92) + "d+)*", "g");
			const out = [];
			let last = 0;
			let key = 0;
			for (const hit of source.matchAll(pattern)) {
				const at = hit.index ?? 0;
				const id = hit[0];
				const before = at > 0 ? source[at - 1] : "";
				const afterAt = at + id.length;
				const after = afterAt < source.length ? source[afterAt] : "";
			const pathChars = new RegExp("[" + String.fromCharCode(47) + String.fromCharCode(92) + String.fromCharCode(45) + String.fromCharCode(46) + "]");   // / \ - .
			const wordChar = new RegExp("[A-Za-z0-9_]");
			const inPath = pathChars.test(before) || pathChars.test(after) || wordChar.test(after);
				if (inPath || id === current) continue;
				if (at > last) out.push(source.slice(last, at));
				out.push(h("span", {
					key: `node${key += 1}`,
					style: styles.nodeLink,
					role: "button",
					tabIndex: 0,
					title: `打开 ${id}`,
					"data-moss-node-link": id,
					onClick: () => onOpenNode(id)
				}, id));
				last = afterAt;
			}
			if (last === 0) return [source];
			if (last < source.length) out.push(...splitNodeLinks(source.slice(last), options));
			return out;
		}

		function renderInlineMarkdown(text, options = {}) {
			const source = String(text ?? "");
			const out = [];
			// 覆盖实际会出现的行内语法：加粗、斜体、删除线、行内代码。长标记优先，避免 ** 被 * 抢吃。
			const pattern = new RegExp("\\*\\*[^*]+\\*\\*|~~[^~]+~~|\\*[^*\\s][^*]*\\*|`[^`]+`", "g");
			let last = 0;
			let key = 0;
			for (const hit of source.matchAll(pattern)) {
				const at = hit.index ?? 0;
				if (at > last) out.push(...splitNodeLinks(source.slice(last, at), options));
				const token = hit[0];
				if (token.startsWith("**")) out.push(h("strong", { key: `b${key += 1}`, style: styles.mdStrong }, token.slice(2, -2)));
				else if (token.startsWith("~~")) out.push(h("del", { key: `d${key += 1}`, style: styles.mdStrike }, token.slice(2, -2)));
				else if (token.startsWith("`")) out.push(h("code", { key: `c${key += 1}`, style: styles.mdCode }, token.slice(1, -1)));
				else out.push(h("em", { key: `i${key += 1}`, style: styles.mdEm }, token.slice(1, -1)));
				last = at + token.length;
			}
			if (last < source.length) out.push(...splitNodeLinks(source.slice(last), options));
			return out;
		}

		/** 把一段说明渲染成分块元素：段落 + 列表；空字符串返回 null（不占位）。 */
		/** 说明块的视口上限（px）：min(320, 38vh)。38vh 需要视口，渲染时由 CSS 兜；
		 *  这里给纯函数用的**保守标量**，仅用于判断「内容是否超限」——不参与真实布局。 */
		const REASON_MAX_HEIGHT_PX = 320;
		/** 估算说明块内容高度（行数 × 行高 + 块间距），只看是否超过上限，不追求像素级准确。 */
		function reasonViewportOf(text) {
			const source = String(text ?? "");
			const lines = source ? source.split(String.fromCharCode(10)).length : 0;
			const lineHeightPx = 13 * 1.68;   // fontSize × lineHeight
			const estimated = Math.round(lines * lineHeightPx + Math.max(0, lines > 1 ? (lines - 1) * 8 : 0));
			return { maxHeight: REASON_MAX_HEIGHT_PX, lineHeightPx: Math.round(lineHeightPx), estimated, scrollable: estimated > REASON_MAX_HEIGHT_PX };
		}

		// 表格（m30.3.5）：`| a | b |` + 分隔行 `|---|---|` → 真 <table>。
		// 只认首尾都有竖线的行；不齐 / 没有分隔行都返回 null，由调用方降级成纯文本（不抛错）。
		const tableCellsOf = (line) => {
			const t = line.trim();
			if (t.length < 2 || !t.startsWith("|") || !t.endsWith("|")) return null;
			return t.slice(1, -1).split("|").map((cell) => cell.trim());
		};
		const tableAlignOf = (cell) => {
			const t = cell.trim();
			const left = t.startsWith(":");
			const right = t.endsWith(":");
			return left && right ? "center" : right ? "right" : left ? "left" : null;
		};
		const isTableSeparator = (cells) => Boolean(cells) && cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));

		function renderMarkdownBlocks(text, options = {}) {
			const source = String(text ?? "");
			if (!source.trim()) return null;
			const blocks = [];
			const lines = source.split(/\r?\n/);
			let paragraph = [];
			let listItems = [];
			let listOrdered = false;
			let key = 0;
			const inlineNodesOf = (text) => renderInlineMarkdown(text, options).map((part, i) => (typeof part === "string" ? part : { ...part, key: `${part.key}-${i}` }));
			const flushParagraph = () => {
				if (!paragraph.length) return;
				// 段内**保留换行**（m0.62.36）：以前用空格连接，于是 reason 里「一行一句」被压成一行；
				// 配合 mdParagraph 的 whiteSpace: "pre-wrap"，单个换行就是视觉换行，空行仍是新段落。
				blocks.push(h("div", { key: `p${key += 1}`, style: styles.mdParagraph }, inlineNodesOf(paragraph.join(String.fromCharCode(10)))));
				paragraph = [];
			};
			/** 从第 start 行认出整张表格：表头 + 分隔行 + 数据行；列数不齐 → null（整张降级纯文本）。 */
			const tableAt = (start) => {
				const head = tableCellsOf(lines[start] ?? "");
				if (!head) return null;
				const sep = tableCellsOf(lines[start + 1] ?? "");
				if (!isTableSeparator(sep) || sep.length !== head.length) return null;
				const aligns = sep.map(tableAlignOf);
				const rows = [];
				let j = start + 2;
				for (; j < lines.length; j += 1) {
					const raw = lines[j].replace(/\s+$/, "");
					if (!raw.trim()) break;
					const cells = tableCellsOf(raw);
					if (!cells) break;                              // 表格到此结束，后面的行照常解析
					if (cells.length !== head.length) return null;   // 列数不齐 → 降级
					rows.push(cells);
				}
				const alignStyleOf = (ci) => (aligns[ci] ? { textAlign: aligns[ci] } : {});
				return {
					next: j,
					node: h("div", { key: `t${key += 1}`, style: styles.mdTableWrap, "data-moss-md-table-wrap": true },
						h("table", { style: styles.mdTable, "data-moss-md-table": true },
							h("thead", null, h("tr", null, head.map((cell, ci) => h("th", { key: `h${ci}`, style: { ...styles.mdTableHeadCell, ...alignStyleOf(ci) }, "data-moss-md-th": true }, inlineNodesOf(cell))))),
							h("tbody", null, rows.map((row, ri) => h("tr", { key: `r${ri}`, "data-moss-md-row": true },
								row.map((cell, ci) => h("td", { key: `c${ci}`, style: { ...styles.mdTableCell, ...alignStyleOf(ci) }, "data-moss-md-td": true }, inlineNodesOf(cell))))))
						)
					),
				};
			};
			const flushList = () => {
				if (!listItems.length) return;
				blocks.push(h(listOrdered ? "ol" : "ul", { key: `l${key += 1}`, style: styles.mdList },
					listItems.map((item, i) => h("li", { key: `li${i}`, style: styles.mdListItem }, renderInlineMarkdown(item, options)))));
				listItems = [];
			};
			let fence = null;   // 正在收集的围栏代码块（m30.3.2）
			for (let i = 0; i < lines.length; i += 1) {
				const rawLine = lines[i];
				const line = rawLine.replace(/\s+$/, "");
				// 围栏代码块：``` / ```lang … ``` —— 原样保留（不做行内解析），渲染成 <pre data-moss-md-code>
				const fenceLine = new RegExp("^\s*```(.*)$").exec(line);
				if (fenceLine) {
					if (fence === null) {
						flushParagraph();
						flushList();
						fence = [];
					} else {
						const text = fence.join(String.fromCharCode(10));
						blocks.push(h("pre", { key: `code${key += 1}`, style: { ...styles.mdCode, display: "block", whiteSpace: "pre", overflowX: "auto", padding: "8px" }, "data-moss-md-code": true }, text));
						fence = null;
					}
					continue;
				}
				if (fence !== null) { fence.push(rawLine); continue; }
				// 表格（m30.3.5）：表头 + 分隔行 + 数据行；列数不齐或没有分隔行 → 不当表格（整张走纯文本）
				const table = tableAt(i);
				if (table) {
					flushParagraph();
					flushList();
					blocks.push(table.node);
					i = table.next - 1;   // for 会再 +1
					continue;
				}
				// 标题：# / ## / ###（复用既有的标题样式，不新增字号档）
				const heading = new RegExp("^(#{1,3})" + "\\s+" + "(.*)$").exec(line);
				if (heading) {
					flushParagraph();
					flushList();
					blocks.push(h("div", { key: `h${key += 1}`, style: styles.title, "data-moss-md-heading": heading[1].length }, renderInlineMarkdown(heading[2], options)));
					continue;
				}
				const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
				const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
				if (bullet) {
					flushParagraph();
					if (listItems.length && listOrdered) flushList();
					listOrdered = false;
					listItems.push(bullet[1]);
					continue;
				}
				if (numbered) {
					flushParagraph();
					if (listItems.length && !listOrdered) flushList();
					listOrdered = true;
					listItems.push(numbered[1]);
					continue;
				}
				if (!line.trim()) {
					flushParagraph();
					flushList();
					continue;
				}
				flushList();
				paragraph.push(line.trim());
			}
			if (fence !== null && fence.length) {
				blocks.push(h("pre", { key: `code${key += 1}`, style: { ...styles.mdCode, display: "block", whiteSpace: "pre", overflowX: "auto", padding: "8px" }, "data-moss-md-code": true }, fence.join(String.fromCharCode(10))));
				fence = null;
			}
			flushParagraph();
			flushList();
			if (!blocks.length) return null;
			const viewport = reasonViewportOf(source);
			return h("div", {
				style: { ...styles.mdRoot, ...(options.rootStyle ?? {}) },
				"data-moss-markdown": options.kind ?? "reason",
				"data-moss-markdown-scroll": viewport.scrollable ? "auto" : "none",
				tabIndex: 0,   // 可聚焦 → 键盘上下键/PageUp/Down 可滚动（否则只能鼠标滚）
				...(options.extraProps ?? {}),
			}, blocks);
		}

		/** 头行标题的上限（码点数）：事件流是扫描用的，一行装不下就尾部省略，绝不换行。 */
		const EVENT_TITLE_MAX = 28;

		/** 尾部省略（按码点截，不按字节）。 */
		function clipEventTitle(text) {
			const chars = Array.from(String(text ?? ""));
			return chars.length > EVENT_TITLE_MAX ? `${chars.slice(0, EVENT_TITLE_MAX).join("")}…` : chars.join("");
		}

		/** 事件流每一行的「阶段」段（m0.108）：与详情抽屉那套**不同源**，别混。
		 *
		 *  抽屉读该节点的**整条**时间线、从当前阶段反推「事件发生时在哪一阶段」，那是准确的；
		 *  事件流是跨节点最近 N 条，某节点可能一条都不在窗口里 ⇒ **反推没有起点**，拿不到「当时」。
		 *  所以这里只给两样：
		 *   · `stage-changed`：这一行本身就是那次跃迁 —— 显示它自带的 `from → to`（写入时记录的事实，准确）；
		 *   · 其它事件：只能给节点的**当前**阶段，文案必须带「当前」，否则等于把「节点现在在验收」
		 *     当成「这条评论发生在验收」—— 那是编造审计记录。
		 *
		 *  节点已删除（查不到元信息）/ 流程外（`stage` 为空）/ 编不出来：返回 null，这一段留空。
		 *  **不写「未知」** —— 那是「算过但没有依据」的词，这里只是「没有节点 / 没有阶段」。 */
		function streamStageOf(record, flows) {
			const labelOf = (code) => {
				const text = typeof code === "string" ? code.trim() : "";
				if (!text) return { text: "", raw: "", unresolved: false };
				const label = stageLabelOf({ flow: record?.flow ?? null, stage: text }, flows);
				return { text: label ?? text, raw: text, unresolved: !label };
			};
			const eventType = String(record?.eventType ?? record?.type ?? "");
			if (eventType === "stage-changed") {
				const from = labelOf(record?.stage?.from);
				const to = labelOf(record?.stage?.to);
				if (!from.raw && !to.raw) return null;
				const unresolved = [from, to].filter((side) => side.unresolved).map((side) => side.raw);
				return {
					kind: "change",
					text: `${from.text || "?"} → ${to.text || "?"}`,
					title: unresolved.length
						? `这条事件自带的阶段跃迁（写入时记录的 from → to）；编码 ${unresolved.join(" / ")} 不在当前流程里，按原样显示`
						: "这条事件自带的阶段跃迁（写入时记录的 from → to）"
				};
			}
			const current = stageLabelOf({ flow: record?.flow ?? null, stage: record?.nodeStage ?? null }, flows);
			if (!current) return null;
			return {
				kind: "current",
				text: `当前：${current}`,
				title: "节点现在的阶段。「这条事件发生在哪个阶段」只有详情抽屉能反推（要该节点的整条时间线）"
			};
		}

		/** 一条事件的行渲染（m34.5.3）：详情抽屉的时间线与「事件流」视图**共用这一份**。
		 *
		 *  刻意写成**返回元素的纯函数**（不是组件）：抽屉的 UI 用例直接遍历渲染树找 `data-moss-record*`，
		 *  换成组件元素后测试只能看到 props、看不到结构；这也与 `recordMetaOf` / `recordsOf` 的既有写法一致。
		 *
		 *  `showNode` 打开时才画「节点 id · kind · 标题」那一行（事件流是跨节点的，抽屉是单节点的不需要）。
		 *  判据与锚点只写在这里 —— 调用方不要再拼一遍。 */
		function eventRowOf(record, { key = null, currentNodeId = null, onOpenNode = null, showNode = false, nodeTitleOf = null, flows = null, kindLabelTable = null } = {}) {
			// 两种输入形状都要吃：详情时间线给的是「历史条目」（`reason` + `eventType`），
			// 事件流接口给的是「事件本体」（`comment` + `type`）。判据与锚点不因此分叉。
			const eventType = String(record.eventType ?? record.type ?? "comment");
			const reasonText = typeof record.reason === "string" && record.reason
				? record.reason
				: (typeof record.comment === "string" && record.comment ? record.comment : null);
			const meta = recordMetaOf(eventType);
			const badgeText = record.legacyLabel ?? meta.label;
			const to = Array.isArray(record.to) ? record.to.map((t) => BLOCKED_TO_LABELS[t] ?? String(t)) : [];
			// 标题优先取事件流接口带回的那一份（一次请求）；`nodeTitleOf` 只留给还没改用接口的调用方。
			// `null` = 找不到节点（墓碑）→ 只显示 id + 淡色「已作废」；空串 = 节点在但标题空 → 只显示 id。
			const title = showNode
				? (typeof record.title === "string" ? record.title : (typeof nodeTitleOf === "function" ? (nodeTitleOf(record.nodeId) ?? null) : null))
				: null;
			// m0.108：头行 `id · kind · 标题`。kind 与列表同一份表、同一套兜底（查不到原样显示 code）；
			// 节点找不到（墓碑）或没有 kind 时这一段整个不画 —— 不写「—」，那是"有字段但空"的读法。
			const kindText = showNode && typeof record.kind === "string" && record.kind ? kindLabelOf(record.kind, kindLabelTable) : "";
			const headLabel = `${record.nodeId}${kindText ? ` · ${kindText}` : ""}${title ? ` · ${clipEventTitle(title)}` : ""}`;
			const isUnblock = eventType === "unblock" || eventType === "unblocked";
			const badgeOf = () => h("span", { style: { ...styles.badge, ...styles.eventBadge, color: meta.tone.fg, background: meta.tone.bg }, "data-moss-record-badge": eventType },
				// 图例与行内用同一套图标（m0.63.211）：阻塞记录画阻塞图标，不再用 emoji 字形
				meta.icon === "block" ? h(BlockIcon, { key: "ic", "data-moss-record-icon": "block" }) : null,
				`${meta.mark ? `${meta.mark} ` : ""}${badgeText}`);
			// m0.97：元信息末尾补「当时所处阶段」这一段（`leader · 2026-12-01 09:24 · 验收`）。
			// 只有 `recordsOf` 能给（它手里有整条时间线）；事件流视图没有阶段依据，自然没有这一段。
			// m0.98.6：「未知」带档位说明与完整解释（title）+ `?` 标记，且比正常文字更弱 —— 它不是错误态。
			const stageText = typeof record.stageText === "string" && record.stageText ? record.stageText : null;
			const stageReason = typeof record.stageUnknown === "string" && record.stageUnknown ? record.stageUnknown : null;
			const stageUnknown = stageReason ? eventStageUnknownOf(stageReason) : null;
			const stageTitle = typeof record.stageTitle === "string" && record.stageTitle ? record.stageTitle : stageUnknown?.title ?? null;
			// m0.108：事件流没有「当时」，只有「当前」—— 与抽屉那套反推不是一回事（见 `streamStageOf`）。
			const streamStage = !stageText && showNode === true ? streamStageOf(record, flows) : null;
			const metaPrefix = [actorTextOf(record.by), timeTextOf(record.at) ?? record.at ?? "—"].filter(Boolean).join(" · ");
			const stagePart = !stageText
				? streamStage
					? h("span", {
						key: "stage",
						style: streamStage.kind === "current" ? styles.eventStageCurrent : styles.eventStageChange,
						title: streamStage.title,
						"data-moss-record-stage-mode": streamStage.kind,
						[streamStage.kind === "current" ? "data-moss-record-stage-current" : "data-moss-record-stage-change"]: streamStage.text
					}, streamStage.text)
					: null
				: stageUnknown
					? h("span", { key: "stage", style: styles.eventStageUnknown, title: stageTitle ?? undefined, "data-moss-record-stage-unknown": stageReason },
						h("span", { key: "mark", style: styles.eventStageUnknownMark, "data-moss-stage-unknown-mark": true, "aria-hidden": "true" }, "?"),
						stageText)
					: stageText;
			const metaParts = stagePart ? [metaPrefix, " · ", stagePart] : [metaPrefix];
			const nodeLine = showNode && record.nodeId
				? h("div", { style: styles.eventHeadRow, "data-moss-record-head": true },
					h("span", { style: styles.eventHeadNode, "data-moss-event-node": record.nodeId, ...(kindText ? { "data-moss-event-kind": record.kind } : {}), title: title ? title : undefined },
						onOpenNode
							? h("button", { type: "button", "data-moss-event-node-link": record.nodeId, style: styles.linkButton, onClick: () => onOpenNode(record.nodeId) }, headLabel)
							: headLabel,
						// 墓碑：节点已作废/找不到。只加标记，不写 undefined、也不留空括号。
						title === null ? h("span", { style: styles.eventGrave, "data-moss-event-node-grave": true }, "已作废") : null),
					h("div", { style: styles.eventHeadMeta, "data-moss-record-meta": true, ...(stageText ? { "data-moss-record-stage": stageText } : {}) }, metaParts))
				: null;
			return h("div", { key, style: styles.kvItem, "data-moss-record": eventType === "unblocked" ? "unblock" : eventType === "blocked" ? "block" : eventType, "data-moss-record-at": record.at ?? "" },
				nodeLine,
				nodeLine
					? h("div", { style: styles.eventBadgeRow, "data-moss-record-badge-row": true }, badgeOf())
					: h("div", { style: styles.eventBadgeRow, "data-moss-record-head": true }, badgeOf()),
				nodeLine ? null : h("div", { style: styles.kvValue, "data-moss-record-meta": true, ...(stageText ? { "data-moss-record-stage": stageText } : {}) }, metaParts),
				to.length > 0 ? h("div", { style: styles.kvValue, "data-moss-record-to": true }, `在等：${to.join(" 或 ")}`) : null,
				// 解除记录必须同时给出「原阻塞原因」与「解除理由」（m0.63.122 的语义，锚点换成 record）。
				typeof record.blockReason === "string" && record.blockReason.trim()
					? h("div", { style: styles.kvValue, "data-moss-record-block-reason": true }, `原阻塞原因：${record.blockReason}`)
					: null,
				isUnblock
					? (reasonText
						? h("div", { style: styles.kvValue, "data-moss-record-reason": true, "data-moss-record-unblock-reason": true },
							"解除理由：", renderMarkdownBlocks(reasonText, { onOpenNode, currentNodeId }) ?? reasonText)
						: h("div", { style: styles.kvValue, "data-moss-record-reason": true, "data-moss-record-unblock-reason": true, "data-moss-record-reason-legacy": true }, "（无理由 · 历史记录，早于解除必填）"))
					// m34.5.1：`created` / `changed` 这类事件的 comment 本来就可空，空时不渲染理由行；
					// 「（无理由）」只留给「原因必填」的那几类（阻塞 / 驳回 / 评论）。
					: reasonText
						? h("div", { style: styles.kvValue, "data-moss-record-reason": true }, renderMarkdownBlocks(reasonText, { onOpenNode, currentNodeId }) ?? reasonText)
						: (REASON_OPTIONAL_TYPES.has(eventType) ? null : h("div", { style: styles.kvValue, "data-moss-record-reason": true }, "（无理由）"))
			);
		}

		/** 事件流视图（m34.5.3）：两种来源由一个服务端接口分派 ——
		 *  全板读全局索引（**只保留 24 小时**），按节点读该节点 `node.events`（全量、永久）。
		 *  界面上必须把「这是哪种来源」写出来，否则「空」会被读成「没有事件」。 */
		const EVENT_VIEW_TYPES = ["created", "arranged", "completed", "reopened", "reviewed", "reviewed_to", "skipped", "blocked", "unblocked", "changed", "comment", "removed"];
		const EVENT_TYPE_FILTER_OPTIONS = Object.freeze(EVENT_VIEW_TYPES.map((type) => type === "skipped"
			? Object.freeze({ id: "other", label: OTHER_EVENT_META.label, types: Object.freeze(["skipped", "stage-changed"]) })
			: Object.freeze({ id: type, label: recordMetaOf(type).label, types: Object.freeze([type]) })));
		const EVENT_TYPE_FILTER_IDS = Object.freeze(EVENT_TYPE_FILTER_OPTIONS.map((option) => option.id));
		function normalizeEventTypeFilters(selection) {
			const chosen = selection instanceof Set ? [...selection] : Array.isArray(selection) ? selection : [];
			return EVENT_TYPE_FILTER_IDS.filter((id) => chosen.includes(id));
		}
		function eventTypeFilterOptionOf(id) {
			return EVENT_TYPE_FILTER_OPTIONS.find((option) => option.id === id) ?? null;
		}
		function toggleEventTypeFilter(selection, optionId) {
			const chosen = normalizeEventTypeFilters(selection);
			if (!eventTypeFilterOptionOf(optionId)) return chosen;
			return normalizeEventTypeFilters(chosen.includes(optionId) ? chosen.filter((id) => id !== optionId) : [...chosen, optionId]);
		}
		function eventTypeQueryOf(selection) {
			const chosen = normalizeEventTypeFilters(selection);
			const out = [];
			for (const id of chosen) for (const type of eventTypeFilterOptionOf(id)?.types ?? []) if (!out.includes(type)) out.push(type);
			return out;
		}
		function eventTypeFilterSummaryOf(selection) {
			const chosen = normalizeEventTypeFilters(selection);
			if (chosen.length === 0) return { label: "全部事件", short: "全部事件", selectedCount: 0, all: false, title: "事件类型筛选：全部事件（未筛选）", aria: "事件类型筛选：全部事件" };
			const labels = chosen.map((id) => eventTypeFilterOptionOf(id)?.label ?? id);
			const all = chosen.length === EVENT_TYPE_FILTER_OPTIONS.length;
			const label = all ? `全部事件（已选 ${chosen.length} 项）` : labels.length === 1 ? labels[0] : labels.length === 2 ? labels.join("、") : `${labels.slice(0, 2).join("、")} 等 ${chosen.length} 项`;
			return { label, short: labels.join("、"), selectedCount: chosen.length, all, title: `事件类型筛选：已选 ${chosen.length} 项 · ${labels.join("、")}`, aria: `事件类型筛选：${all ? "全部 12 个类别已选" : "已选 " + chosen.length + " 项"}（${labels.join("、")}）` };
		}

		/** 一行来源提示：来源不同，承诺不同。 */
		function eventStreamNoteOf(payload) {
			if (payload?.source === "node") return "本节点全量历史（不受 24 小时限制）";
			return `全板事件流 · 最近 ${payload?.windowHours ?? 24} 小时`;
		}

		/** 事件流主体（返回元素的纯函数，便于用例直接遍历）：加载态 / 错误态 / 空态 / 列表 + 载入更多。 */
		function eventStreamBodyOf(payload, { onOpenNode = null, nodeTitleOf = null, onLoadMore = null, flows = null, kindLabelTable = null } = {}) {
			if (payload?.error) {
				const eventErrorText = taskUserErrorTextOf(payload.error, payload.errorCode ?? "", "operation");
				const eventErrorRaw = payload.errorRaw ?? String(payload.error);
				return h("div", { style: styles.listError, role: "alert", "data-moss-events-error": true, "data-moss-error-code": payload.errorCode || undefined, "data-moss-error-raw": eventErrorRaw }, `事件流读取失败：${eventErrorText}`);
			}
			if (payload?.loading === true && !(payload?.items ?? []).length) return h("div", { style: styles.hint, "data-moss-events-loading": true }, "载入事件流…");
			const items = Array.isArray(payload?.items) ? payload.items : [];
			const emptyText = payload?.source === "node"
				? "该节点还没有事件。"
				: `最近 ${payload?.windowHours ?? 24} 小时没有事件；更早的历史请打开具体节点看它的时间线。`;
			return h("div", { style: styles.listSection, "data-moss-event-stream": true, "data-moss-event-source": payload?.source ?? "index", "data-moss-event-count": items.length },
				h("div", { style: styles.hint, "data-moss-events-note": true }, eventStreamNoteOf(payload)),
				payload?.source === "node" && payload?.nodeId
					? h("div", { style: styles.hint, "data-moss-events-node": payload.nodeId }, `${payload.nodeId}${payload.nodeTitle ? ` · ${payload.nodeTitle}` : ""}`)
					: null,
				items.length === 0
					? h("div", { style: styles.hint, "data-moss-events-empty": true }, emptyText)
					: h("div", { style: styles.kv, "data-moss-event-list": true },
						// 行渲染与详情时间线**同一份**（`eventRowOf`）；这里多一列「节点 id · kind · 标题」。
						// m0.108：`flows` 只为把阶段编码翻成中文；`kindLabelTable` 与列表同一份表。
						items.map((event, index) => eventRowOf(event, { key: `e${index}`, showNode: true, onOpenNode, nodeTitleOf, flows, kindLabelTable }))),
				payload?.hasMore === true && typeof onLoadMore === "function"
					? h("button", { type: "button", "data-moss-events-more": true, style: styles.button, onClick: () => onLoadMore(payload.nextCursor) }, "载入更多")
					: null
			);
		}

		/** 事件流视图：类型筛选 + 分页。数据来自 `/tasks-events`（全板 24 小时窗口）。
		 *  m34.5.9 追加：面板这一层只看全板，输入节点 id 去筛的那个框已删（单节点历史走详情抽屉的时间线）；
		 *  `eventStreamBodyOf` 仍认 `source === "node"` 的返回体（纯函数的口径不变），只是本视图不再请求它。 */
		function EventStreamView({ sessionId = null, onOpenNode = null, fetchImpl = null, flows = null, kindLabels = null, typeSelection = null }) {
			const kindLabelTable = kindLabelTableOf(kindLabels);
			const [ownSelection, setOwnSelection] = React.useState([]);
			const selection = normalizeEventTypeFilters(Array.isArray(typeSelection) ? typeSelection : ownSelection);
			const queryTypes = eventTypeQueryOf(selection);
			const [payload, setPayload] = React.useState({ loading: true, items: [], source: "index", windowHours: 24 });
			const call = fetchImpl ?? ((url) => fetch(url, { credentials: "same-origin", cache: "no-store" }));
			const request = async (cursor) => {
				const params = [];
				const boardSession = boardSessionParam(sessionId);
				if (boardSession) params.push(`sessionId=${encodeURIComponent(boardSession)}`);
				if (queryTypes.length) params.push(`types=${encodeURIComponent(queryTypes.join(","))}`);
				if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`);
				try {
					const response = await call(`/tasks-events?${params.join("&")}`);
					const data = await response.json().catch(() => null);
					if (!response.ok || !data || data.ok !== true) {
						const raw = (data && data.error && data.error.message) || `HTTP ${response.status}`;
						const code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
						return { ...(payload ?? {}), loading: false, error: taskUserErrorTextOf(raw, code, "operation"), errorCode: code, errorRaw: raw };
					}
					return { ...data, loading: false, error: null };
				} catch (error) {
						const raw = String((error && error.message) || error);
						const code = error?.code ?? "network";
						return { ...(payload ?? {}), loading: false, error: taskUserErrorTextOf(raw, code, "operation"), errorCode: code, errorRaw: raw };
				}
			};
			React.useEffect(() => {
				let alive = true;
				request(null).then((next) => { if (alive) setPayload(next); });
				return () => { alive = false; };
			}, [selection.join(",")]);
			const loadMore = (cursor) => {
				request(cursor).then((next) => setPayload((prev) => ({ ...next, items: [...(prev.items ?? []), ...(next.items ?? [])] })));
			};
			return h("div", { style: styles.eventsView, "data-moss-events-view": true },
				h("div", { style: styles.eventsScroll, "data-moss-events-scroll": true },
					eventStreamBodyOf(payload, { onOpenNode, onLoadMore: loadMore, flows, kindLabelTable })
				)
			);
		}

		function attachmentViewerIconOf(name) {
			const icons = {
				"chevron-left": ["M10 2 L4 8 L10 14"],
				"chevron-right": ["M6 2 L12 8 L6 14"],
				"chevron-up": ["M2 10 L8 4 L14 10"],
				"chevron-down": ["M2 6 L8 12 L14 6"],
				"close": ["M3 3 L13 13", "M13 3 L3 13"],
			};
			const paths = icons[name] ?? icons["chevron-left"];
			return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", "data-moss-viewer-icon": name }, paths.map((d, i) => h("path", { key: i, d })));
		}

		function AttachmentViewer({ item, items, index = 0, total = 0, nodeId = null, sessionId = null, narrow = false, onIndexChange, onClose, fetchView = null, stageWidth = 0, stageHeight = 0 }) {
			const itemKey = item?.key ?? "";
			const safeItems = Array.isArray(items) && items.length ? items : (item ? [item] : []);
			const totalCount = Math.max(1, Number(total) > 0 ? Number(total) : safeItems.length);
			const idx = Math.max(0, Math.min(totalCount - 1, Number(index) || 0));
			const isImage = item?.kind === "image";
			const HostMarkdownText = hostMarkdownTextOf(uiPrimitives);
			const markdownPathImages = React.useMemo(() => ({
				resolve: (value) => attachmentMarkdownAssetUrlOf({ nodeId, source: item?.source, name: item?.requestName ?? item?.name, asset: value, sessionId }) ?? undefined
			}), [itemKey, item?.source, item?.requestName, item?.name, nodeId, sessionId]);
			const [loadState, setLoadState] = React.useState({ key: itemKey, status: "loading", view: null, error: "" });
			const currentLoad = loadState.key === itemKey ? loadState : { key: itemKey, status: "loading", view: null, error: "" };
			const status = currentLoad.status;
			const view = currentLoad.view;
			const error = currentLoad.error || "";
			const [retryTick, setRetryTick] = React.useState(0);
			const [infoOpen, setInfoOpen] = React.useState(false);
			const [transform, setTransform] = React.useState(() => attachmentViewerResetTransformOf());
			const transformRef = React.useRef(transform);
			transformRef.current = transform;
			const [naturalMeasure, setNaturalMeasure] = React.useState({ key: itemKey, width: 0, height: 0 });
			const natural = naturalMeasure.key === itemKey ? naturalMeasure : { key: itemKey, width: 0, height: 0 };
			const [stageSize, setStageSize] = React.useState(() => ({ width: Number(stageWidth) > 0 ? Number(stageWidth) : 0, height: Number(stageHeight) > 0 ? Number(stageHeight) : 0 }));
			const stageSizeRef = React.useRef(stageSize);
			stageSizeRef.current = stageSize;
			const stageRef = React.useRef(null);
			const canvasRef = React.useRef(null);
			const contentRef = React.useRef(null);
			const viewerRef = React.useRef(null);
			const closeRef = React.useRef(null);
			const objectUrlRef = React.useRef(null);
			const dragRef = React.useRef(null);
			const touchRef = React.useRef(null);
			const swipeRef = React.useRef(null);
			const baseSize = attachmentViewerBaseSizeOf(natural.width, natural.height, stageSize.width, stageSize.height);
			const metrics = { stageWidth: stageSize.width, stageHeight: stageSize.height, baseWidth: baseSize.width, baseHeight: baseSize.height };
			const metricsRef = React.useRef(metrics);
			metricsRef.current = metrics;
			const bounds = isImage && status === "ready" ? attachmentViewerPanBoundsOf(transform, metrics) : { maxX: 0, maxY: 0 };
			const panEnabled = bounds.maxX > 0.5 || bounds.maxY > 0.5;
			const emptyMarkdown = status === "ready" && !isImage && !String(view?.text ?? "").trim();
			const viewerState = status === "ready" ? (emptyMarkdown ? "empty" : "ready") : status;

			React.useEffect(() => {
				let alive = true;
				const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
				const revoke = () => {
					if (objectUrlRef.current) {
						try { URL.revokeObjectURL(objectUrlRef.current); } catch { /* ignore */ }
						objectUrlRef.current = null;
					}
				};
				revoke();
				dragRef.current = null;
				touchRef.current = null;
				swipeRef.current = null;
				setLoadState({ key: itemKey, status: "loading", view: null, error: "" });
				setNaturalMeasure({ key: itemKey, width: 0, height: 0 });
				setTransform(attachmentViewerResetTransformOf());
				const loader = fetchView || fetchAttachmentView;
				Promise.resolve().then(() => loader({ nodeId, sessionId, item, signal: controller?.signal })).then((result) => {
					if (!alive) {
						if (result?.objectUrl) {
							try { URL.revokeObjectURL(result.objectUrl); } catch { /* ignore */ }
						}
						return;
					}
					if (!result) throw new Error("附件响应为空");
					if (result.kind === "image") {
						objectUrlRef.current = result.objectUrl ?? null;
						setLoadState({ key: itemKey, status: "ready", view: { kind: "image", key: itemKey, url: result.objectUrl }, error: "" });
					} else {
						setLoadState({ key: itemKey, status: "ready", view: { kind: "markdown", key: itemKey, text: String(result.text ?? "") }, error: "" });
					}
				}).catch((err) => {
					if (!alive || err?.name === "AbortError") return;
					setLoadState({ key: itemKey, status: "error", view: null, error: taskUserErrorTextOf(String(err?.rawMessage ?? err?.message ?? err ?? "加载失败"), err?.code ?? "", "operation") });
				});
				return () => {
					alive = false;
					try { controller?.abort(); } catch { /* ignore */ }
					revoke();
				};
			}, [nodeId, itemKey, sessionId, retryTick]);

			React.useEffect(() => {
				const el = stageRef.current;
				if (!el) return undefined;
				const measure = () => {
					const width = Math.max(0, Number(el.clientWidth) || 0);
					const height = Math.max(0, Number(el.clientHeight) || 0);
					if (width > 0 && height > 0) setStageSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
				};
				measure();
				let observer = null;
				if (typeof ResizeObserver !== "undefined") {
					observer = new ResizeObserver(measure);
					try { observer.observe(el); } catch { /* ignore */ }
				}
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("resize", measure);
				return () => {
					if (observer) { try { observer.disconnect(); } catch { /* ignore */ } }
					if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("resize", measure);
				};
			}, [isImage, status, itemKey]);

			React.useEffect(() => {
				try { closeRef.current?.focus?.(); } catch { /* ignore */ }
			}, []);

			React.useEffect(() => {
				const el = canvasRef.current;
				if (!el || !isImage || status !== "ready" || typeof el.addEventListener !== "function") return undefined;
				const stopPageScroll = (event) => { if (event?.cancelable !== false) event?.preventDefault?.(); };
				el.addEventListener("wheel", stopPageScroll, { passive: false });
				return () => { try { el.removeEventListener("wheel", stopPageScroll, { passive: false }); } catch { /* ignore */ } };
			}, [isImage, status, itemKey]);

			React.useEffect(() => {
				const el = contentRef.current;
				if (!el || !isImage || status !== "ready" || typeof el.addEventListener !== "function") return undefined;
				const stopTouchScroll = (event) => {
					const plan = attachmentViewerTouchMovePlanOf({
						gesture: touchRef.current,
						swipe: swipeRef.current,
						touches: event?.touches,
						insideProtected: Boolean(event?.target?.closest?.("[data-moss-md-table-wrap], pre")),
						cancelable: event?.cancelable,
					});
					if (swipeRef.current) {
						if (plan.axis) swipeRef.current.axis = plan.axis;
						if (plan.guard) swipeRef.current.guard = true;
					}
					if (plan.prevent) event?.preventDefault?.();
				};
				el.addEventListener("touchmove", stopTouchScroll, { passive: false });
				return () => { try { el.removeEventListener("touchmove", stopTouchScroll, { passive: false }); } catch { /* ignore */ } };
			}, [isImage, status, itemKey]);

			React.useEffect(() => {
				setTransform((cur) => {
					const next = attachmentViewerClampPanOf(cur, metricsRef.current);
					return next.scale === cur.scale && next.rotation === cur.rotation && next.x === cur.x && next.y === cur.y ? cur : next;
				});
			}, [stageSize.width, stageSize.height, natural.width, natural.height]);

			const resetTransform = () => setTransform(attachmentViewerResetTransformOf());
			const rotateBy = (delta) => setTransform((cur) => attachmentViewerClampPanOf({ ...cur, rotation: attachmentViewerRotateOf(cur.rotation, delta) }, metricsRef.current));
			const zoomBy = (factor) => setTransform((cur) => attachmentViewerZoomToOf(cur, cur.scale * factor, metricsRef.current));

			React.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (event) => {
					const key = event?.key;
					if (!key) return;
					if (key === "Escape" || key === "Esc") {
						event.preventDefault?.();
						event.stopPropagation?.();
						event.stopImmediatePropagation?.();
						onClose?.();
						return;
					}
					if (key === "ArrowLeft" || key === "ArrowRight") {
						event.preventDefault?.();
						event.stopPropagation?.();
						event.stopImmediatePropagation?.();
						const next = key === "ArrowLeft" ? idx - 1 : idx + 1;
						if (next >= 0 && next < totalCount) onIndexChange?.(next);
						return;
					}
					if (isImage && status === "ready") {
						if (key === "r" || key === "R" || key === "0") {
							event.preventDefault?.();
							resetTransform();
							return;
						}
						if (key === "[" || key === "]" || key === "," || key === ".") {
							event.preventDefault?.();
							rotateBy(key === "[" || key === "," ? -90 : 90);
							return;
						}
						if (key === "+" || key === "=") { event.preventDefault?.(); zoomBy(ATTACHMENT_VIEWER_ZOOM_STEP); return; }
						if (key === "-" || key === "_") { event.preventDefault?.(); zoomBy(1 / ATTACHMENT_VIEWER_ZOOM_STEP); return; }
					}
					if (key === "Tab" && viewerRef.current && typeof viewerRef.current.querySelectorAll === "function") {
						const focusables = Array.from(viewerRef.current.querySelectorAll("button:not(:disabled), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])")).filter((el) => el?.getAttribute?.("aria-hidden") !== "true");
						if (!focusables.length) return;
						const first = focusables[0], last = focusables[focusables.length - 1];
						const active = typeof document !== "undefined" ? document.activeElement : null;
						if (event.shiftKey && active === first) { event.preventDefault?.(); last.focus?.(); }
						else if (!event.shiftKey && active === last) { event.preventDefault?.(); first.focus?.(); }
					}
				};
				window.addEventListener("keydown", onKey, true);
				return () => { try { window.removeEventListener("keydown", onKey, true); } catch { /* ignore */ } };
			}, [idx, totalCount, itemKey, isImage, status, onIndexChange, onClose]);

			const onImageLoad = (event) => {
				const target = event?.currentTarget;
				const width = Number(target?.naturalWidth) || 0;
				const height = Number(target?.naturalHeight) || 0;
				setNaturalMeasure({ key: itemKey, width, height });
			};
			const onImageError = () => {
				setLoadState((prev) => (prev.key === itemKey ? { key: itemKey, status: "error", view: null, error: "图片加载失败：无法解码或格式不受支持" } : prev));
			};
			const onWheel = (event) => {
				if (!isImage || status !== "ready" || !view) return;
				const rect = event?.currentTarget?.getBoundingClientRect?.();
				const centerX = rect ? rect.left + rect.width / 2 : 0;
				const centerY = rect ? rect.top + rect.height / 2 : 0;
				const pointerX = Number(event?.clientX) - centerX;
				const pointerY = Number(event?.clientY) - centerY;
				setTransform((cur) => attachmentViewerWheelZoomOf(cur, event?.deltaY, { ...metricsRef.current, pointerX: Number.isFinite(pointerX) ? pointerX : 0, pointerY: Number.isFinite(pointerY) ? pointerY : 0 }));
			};
			const onDoubleClick = (event) => {
				if (!isImage || status !== "ready") return;
				event?.preventDefault?.();
				setTransform((cur) => attachmentViewerDoubleClickOf(cur, metricsRef.current));
			};
			const onPointerDown = (event) => {
				if (!isImage || status !== "ready" || event?.pointerType === "touch") return;
				const cur = transformRef.current;
				const b = attachmentViewerPanBoundsOf(cur, metricsRef.current);
				if (!(b.maxX > 0.5 || b.maxY > 0.5)) return;
				event?.preventDefault?.();
				dragRef.current = { pointerId: event?.pointerId ?? 0, clientX: Number(event?.clientX) || 0, clientY: Number(event?.clientY) || 0, startX: cur.x, startY: cur.y };
				try { event?.currentTarget?.setPointerCapture?.(event?.pointerId); } catch { /* ignore */ }
			};
			const onPointerMove = (event) => {
				const drag = dragRef.current;
				if (!drag || (event?.pointerId !== undefined && event.pointerId !== drag.pointerId)) return;
				event?.preventDefault?.();
				const dx = (Number(event?.clientX) || 0) - drag.clientX;
				const dy = (Number(event?.clientY) || 0) - drag.clientY;
				setTransform((cur) => attachmentViewerClampPanOf({ ...cur, x: drag.startX + dx, y: drag.startY + dy }, metricsRef.current));
			};
			const onPointerEnd = (event) => {
				const drag = dragRef.current;
				if (!drag) return;
				if (event?.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
				dragRef.current = null;
				try { event?.currentTarget?.releasePointerCapture?.(drag.pointerId); } catch { /* ignore */ }
			};
			const onTouchStart = (event) => {
				const touches = event?.touches ?? [];
				dragRef.current = null;
				if (touches.length >= 2 && isImage && status === "ready") {
					const a = touches[0], b = touches[1];
					const dx = Number(b.clientX) - Number(a.clientX), dy = Number(b.clientY) - Number(a.clientY);
					touchRef.current = { mode: "pinch", startDist: Math.hypot(dx, dy) || 1, startMid: { x: (Number(a.clientX) + Number(b.clientX)) / 2, y: (Number(a.clientY) + Number(b.clientY)) / 2 }, startTransform: transformRef.current };
					swipeRef.current = null;
					return;
				}
				if (touches.length === 1) {
					const t = touches[0];
					if (isImage && status === "ready") {
						const b = attachmentViewerPanBoundsOf(transformRef.current, metricsRef.current);
						if (b.maxX > 0.5 || b.maxY > 0.5) {
							touchRef.current = { mode: "pan", clientX: Number(t.clientX) || 0, clientY: Number(t.clientY) || 0, startX: transformRef.current.x, startY: transformRef.current.y };
							swipeRef.current = null;
							return;
						}
					}
					touchRef.current = null;
					swipeRef.current = { x: Number(t.clientX) || 0, y: Number(t.clientY) || 0, axis: null, guard: false };
				}
			};
			const onTouchMove = (event) => {
				const touches = event?.touches ?? [];
				const touch = touchRef.current;
				if (touch?.mode === "pinch" && touches.length >= 2 && isImage) {
					const a = touches[0], b = touches[1];
					const dx = Number(b.clientX) - Number(a.clientX), dy = Number(b.clientY) - Number(a.clientY);
					const dist = Math.hypot(dx, dy) || 1;
					const mid = { x: (Number(a.clientX) + Number(b.clientX)) / 2, y: (Number(a.clientY) + Number(b.clientY)) / 2 };
					const ratio = dist / touch.startDist;
					const scale = attachmentViewerClampScaleOf(touch.startTransform.scale * ratio);
					setTransform(attachmentViewerClampPanOf({ ...touch.startTransform, scale, x: touch.startTransform.x + (mid.x - touch.startMid.x), y: touch.startTransform.y + (mid.y - touch.startMid.y) }, metricsRef.current));
					return;
				}
				if (touch?.mode === "pan" && touches.length === 1 && isImage) {
					const t = touches[0];
					const dx = (Number(t.clientX) || 0) - touch.clientX;
					const dy = (Number(t.clientY) || 0) - touch.clientY;
					setTransform((cur) => attachmentViewerClampPanOf({ ...cur, x: touch.startX + dx, y: touch.startY + dy }, metricsRef.current));
					return;
				}
				const swipe = swipeRef.current;
				if (swipe && touches.length === 1) {
					const t = touches[0];
					const dx = (Number(t.clientX) || 0) - swipe.x;
					const dy = (Number(t.clientY) || 0) - swipe.y;
					if (!swipe.axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) swipe.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
					if (swipe.axis === "x") {
						const target = event?.target;
						if (target?.closest?.("[data-moss-md-table-wrap], pre")) swipe.guard = true;
					}
				}
			};
			const finishTouch = (event, allowSwitch) => {
				const swipe = swipeRef.current;
				touchRef.current = null;
				swipeRef.current = null;
				if (allowSwitch && swipe && swipe.axis === "x" && !swipe.guard) {
					const t = event?.changedTouches?.[0] ?? event?.touches?.[0];
					const dx = t ? (Number(t.clientX) || 0) - swipe.x : 0;
					if (Math.abs(dx) >= 48) {
						const next = idx + (dx < 0 ? 1 : -1);
						if (next >= 0 && next < totalCount) onIndexChange?.(next);
					}
				}
			};

			const info = attachmentViewerInfoOf(item, { naturalWidth: natural.width, naturalHeight: natural.height, metadata: item?.metadata });
			const sideSize = narrow ? 44 : 48;
			const sideStyle = (disabled, side) => ({
				...styles.button,
				position: "absolute",
				top: "50%",
				[side]: "4px",
				transform: "translateY(-50%)",
				width: `${sideSize}px`,
				height: `${sideSize}px`,
				minWidth: `${sideSize}px`,
				minHeight: `${sideSize}px`,
				padding: 0,
				borderRadius: "999px",
				background: `color-mix(in srgb, ${color.bg} 84%, transparent)`,
				border: `1px solid ${color.border}`,
				boxShadow: "0 4px 14px rgba(0,0,0,.18)",
				backdropFilter: "blur(4px)",
				color: color.primary,
				zIndex: 2,
				opacity: disabled ? 0.42 : 1,
				cursor: disabled ? "default" : "pointer",
				flex: "0 0 auto",
			});
			const gutter = narrow ? 48 : 56;
			const retryButton = h("button", { type: "button", "data-moss-viewer-retry": true, "aria-label": "重试加载", style: { ...styles.button, height: "44px", minHeight: "44px", minWidth: "44px", padding: "0 14px" }, onClick: () => setRetryTick((v) => v + 1) }, "重试");
			let content = null;
			if (status === "loading") {
				content = h("div", { style: styles.attachmentViewerState, "data-moss-viewer-loading": true }, h("div", { style: { ...styles.hint, color: color.secondary }, role: "status" }, "正在加载附件…"));
			} else if (status === "error") {
			content = h("div", { style: styles.attachmentViewerState, "data-moss-viewer-error": true, role: "alert" }, h("div", { style: { ...styles.actionError, overflowWrap: "anywhere" } }, error ? taskUserErrorTextOf(error, "", "operation") : "附件加载失败"), retryButton);
			} else if (isImage) {
				const imgBoxStyle = baseSize.width > 0 && baseSize.height > 0 ? { width: `${baseSize.width}px`, height: `${baseSize.height}px` } : {};
				content = h("div", {
					ref: (node) => { stageRef.current = node; canvasRef.current = node; },
					style: styles.attachmentViewerCanvas,
					"data-moss-viewer-canvas": true,
					onWheel, onDoubleClick, onPointerDown, onPointerMove, onPointerUp: onPointerEnd, onPointerCancel: onPointerEnd,
				}, view?.url ? h("img", {
					src: view.url,
					alt: item?.displayName ?? "",
					draggable: false,
					"data-moss-viewer-image": true,
					style: {
						...styles.attachmentViewerImg,
						...imgBoxStyle,
						transform: `translate(${transform.x}px, ${transform.y}px) rotate(${transform.rotation}deg) scale(${transform.scale})`,
						cursor: panEnabled ? (dragRef.current ? "grabbing" : "grab") : "default",
					},
					onLoad: onImageLoad,
					onError: onImageError,
				}) : null);
			} else if (emptyMarkdown) {
				content = h("div", { style: styles.attachmentViewerState, "data-moss-viewer-empty": true }, h("div", { style: { ...styles.hint, color: color.secondary }, role: "status" }, "该 Markdown 附件为空"), retryButton);
			} else {
				const hostMarkdown = HostMarkdownText !== null;
				const md = hostMarkdown ? null : renderMarkdownBlocks(String(view?.text ?? ""), { kind: "attachment", rootStyle: { maxHeight: "none", overflowY: "visible", overflowX: "hidden", paddingRight: 0, minWidth: 0 } });
				content = h("div", { style: { ...styles.attachmentViewerMd, padding: narrow ? "8px 0 12px" : "10px 0 14px" }, "data-moss-viewer-md-scroll": true },
					hostMarkdown
						? h("div", { style: { minWidth: 0, maxWidth: "100%", width: "100%" }, "data-moss-viewer-markdown": "host", "data-moss-viewer-markdown-host": "true" },
							h(HostMarkdownText, { key: `host-md:${itemKey}`, text: String(view?.text ?? ""), labels: MOSS_MARKDOWN_LABELS, pathImages: markdownPathImages, variant: "body", streaming: false }))
						: h("div", { style: { ...styles.mdRoot, maxHeight: "none", overflowY: "visible", overflowX: "hidden", paddingRight: 0, minWidth: 0 }, "data-moss-viewer-markdown": "fallback", "data-moss-viewer-markdown-host": "false" }, md));
			}

			return h("div", {
				ref: viewerRef,
				style: styles.attachmentViewer,
				"data-moss-attachment-viewer": true,
				"data-moss-viewer-key": itemKey,
				"data-moss-viewer-kind": item?.kind ?? "",
				"data-moss-viewer-index": String(idx),
				"data-moss-viewer-total": String(totalCount),
				"data-moss-viewer-state": viewerState,
				role: "dialog",
				"aria-modal": "true",
				"aria-label": `附件查看器：${item?.displayName ?? ""}`,
			},
				h("div", { style: styles.attachmentViewerToolbar, "data-moss-viewer-toolbar": true },
					h("div", { style: { ...styles.attachmentViewerTitleBox, paddingLeft: "2px" } },
						h("div", { style: { ...styles.drawerTitle, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, "data-moss-viewer-name": true, title: item?.displayName ?? "" }, item?.displayName ?? ""),
						attachmentTagStringListOf(item?.tags).length ? h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px", minWidth: 0, maxWidth: "100%" }, "data-moss-viewer-tags": true, "aria-label": "附件标签" }, attachmentTagStringListOf(item.tags).map((tag) => h("span", { key: tag, className: "moss-attachment-tag-chip", "data-moss-viewer-tag": tag }, tag))) : null,
						h("div", { style: { ...styles.hint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, "data-moss-viewer-meta": true },
							h("span", { "data-moss-viewer-type": item?.kind ?? "" }, attachmentViewerTypeLabelOf(item)),
							" · ",
							h("span", { "data-moss-viewer-count": true }, `${idx + 1} / ${totalCount}`))),
					h("button", { ref: closeRef, type: "button", "data-moss-viewer-close": true, "aria-label": "关闭附件预览", title: "关闭附件预览（Esc）", style: { ...styles.button, ...styles.attachmentViewerCloseButton }, onClick: () => onClose?.() }, attachmentViewerIconOf("close"))),
				h("div", { style: styles.attachmentViewerBody },
					h("div", { style: styles.attachmentViewerMain, "data-moss-viewer-main": true },
						h("button", { type: "button", "data-moss-viewer-prev": true, "aria-label": "上一项", title: idx > 0 ? "上一项（←）" : "已是第一项", disabled: idx <= 0, style: sideStyle(idx <= 0, "left"), onClick: () => { if (idx > 0) onIndexChange?.(idx - 1); } }, attachmentViewerIconOf("chevron-left")),
						h("div", {
							ref: contentRef,
							style: { ...styles.attachmentViewerContent, paddingLeft: `${gutter}px`, paddingRight: `${gutter}px`, paddingTop: "10px", paddingBottom: "10px" },
							"data-moss-viewer-content": true,
							onTouchStart, onTouchMove, onTouchEnd: (event) => finishTouch(event, true), onTouchCancel: (event) => finishTouch(event, false),
						}, content),
						h("button", { type: "button", "data-moss-viewer-next": true, "aria-label": "下一项", title: idx < totalCount - 1 ? "下一项（→）" : "已是最后一项", disabled: idx >= totalCount - 1, style: sideStyle(idx >= totalCount - 1, "right"), onClick: () => { if (idx < totalCount - 1) onIndexChange?.(idx + 1); } }, attachmentViewerIconOf("chevron-right")))),
				h("section", { style: infoOpen ? { ...styles.attachmentViewerInfoDock, maxHeight: "42%" } : styles.attachmentViewerInfoDock, "data-moss-attachment-info": true, "data-moss-attachment-info-dock": true, "data-moss-attachment-info-open": infoOpen ? "true" : "false" },
					h("div", { id: ATTACHMENT_INFO_PANEL_ID, role: "region", "aria-label": "附件信息", "data-moss-attachment-info-panel": true, "data-moss-attachment-info-panel-open": infoOpen ? "true" : "false", hidden: !infoOpen, style: infoOpen ? styles.attachmentViewerInfoPanel : { display: "none" } },
						h("div", { style: styles.attachmentViewerInfoFields, "data-moss-attachment-info-fields": true },
							info.rows.map((row) => h("div", { key: row.key, style: styles.attachmentViewerInfoRow, "data-moss-attachment-info-row": row.key },
								h("span", { style: styles.hint }, row.label),
								h("span", { style: { ...styles.kvValue, overflowWrap: "anywhere" }, "data-moss-attachment-info-value": row.key, title: row.value }, row.value)))),
						h("div", { style: styles.attachmentViewerMeta, "data-moss-attachment-meta": true },
							info.metadata.length
								? info.metadata.map((row) => h("div", { key: row.key, style: styles.attachmentViewerInfoRow, "data-moss-attachment-meta-row": row.key },
									h("span", { style: styles.hint }, row.label),
									h("span", { style: { ...styles.kvValue, overflowWrap: "anywhere" } }, row.value)))
								: h("div", { style: styles.hint, "data-moss-attachment-meta-empty": true }, "暂无更多信息"))),
					h("button", { type: "button", "data-moss-attachment-info-toggle": true, "aria-expanded": infoOpen ? "true" : "false", "aria-controls": ATTACHMENT_INFO_PANEL_ID, title: infoOpen ? "点击收起附件信息" : "点击展开附件信息", style: { ...styles.button, ...styles.attachmentViewerInfoToggle }, onClick: () => setInfoOpen((open) => !open) },
						h("span", { style: styles.attachmentViewerInfoHandle, "data-moss-attachment-info-handle": true, "aria-hidden": "true" }),
						h("span", { style: { ...styles.sectionTitle, margin: 0, flex: "0 0 auto" }, "data-moss-attachment-info-title": true }, info.title),
						h("span", { style: { ...styles.hint, flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, "data-moss-attachment-info-summary": true, title: info.summary }, info.summary),
						attachmentViewerIconOf(infoOpen ? "chevron-down" : "chevron-up"))));
		}

		function attachmentTagChipOf(tag, library, extra = {}) {
			const lib = attachmentTagLibraryViewOf(library);
			const outside = !lib.builtins.includes(tag) && !lib.custom.includes(tag);
			return h("span", { key: extra.key ?? tag, className: "moss-attachment-tag-chip" + (outside ? " moss-attachment-tag-chip-outside" : ""), title: outside ? `库外标签「${tag}」` : tag, "data-moss-attachment-tag": extra.attribute ?? tag, "data-moss-attachment-tag-outside": outside ? "true" : undefined }, tag);
		}
		function attachmentReadonlyTagsOf({ kind, name, tags, library }) {
			const list = attachmentTagStringListOf(tags);
			if (!list.length) return null;
			const key = `${kind}:${name}`;
			return h("div", { key: `tags:${key}`, style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px", minWidth: 0, maxWidth: "100%" }, "data-moss-attachment-tags": key, "data-moss-attachment-tags-readonly": "true", "aria-label": `${name} 的标签` }, list.map((tag) => attachmentTagChipOf(tag, library, { key: `chip:${tag}`, attribute: tag })));
		}
		function DetailDrawer({ detail, loading, error, errorCode = null, errorRaw = null, layout, viewportWidth, dragX, onSwipeStart, onSwipeMove, onSwipeEnd, reason, onReason, onClose, onBlock, onUnblock, onOpenRef, onOpenNode, attachments, attachmentError, onOpenAttachment, dependencies, actionError, actionErrorCode = null, hint, comment, onComment, onCommentSubmit, commentSaved, blockReasonOpen, onToggleBlockReason, unblockReason, onUnblockReason, detailOpen, onToggleDetail, onAccept, onReject, onLoadMoreEvents = null, moreLoading = false, eventsOpen = false, onToggleEvents = null, flows = null, kindLabels = null, onOpenViewer = null, attachmentTagLibrary = null }) {
			const drawerErrorText = error ? taskUserErrorTextOf(error, errorCode ?? "", "operation") : null;
			const drawerActionErrorText = actionError ? taskUserErrorTextOf(actionError, actionErrorCode ?? "", "operation") : null;
		// kind 显示名（m0.98.4）：服务端随详情响应下发，没下发就回落内建默认 —— 既不写死，也不白板。
		const kindLabelTable = kindLabelTableOf(kindLabels);
		// 收起态露 2 行原因：行高取自同一套排布口径（reasonViewportOf），不写死像素。
		const collapsedReasonHeight = `${reasonViewportOf("x").lineHeightPx * COLLAPSED_REASON_LINES}px`;
			const frame = drawerCardStyleOf(layout, dragX);
			const node = detail?.node ?? null;
			// 最近一次验收（谁、什么时候）：只在 reviewed 有值时用得上（「验收」那一行）。
			const status3 = normalizedStatusOf(node?.status);
			const tone = node ? statusToneOf(node.status) : null;
			const resolveDep = (id) => (dependencies?.byId ?? {})[id] ?? null;
			const queued = node ? isQueuedNode(node, resolveDep) : false;
			const queueInfo = queued ? { waiting: (node?.dependsOn ?? []).filter((id) => { const dep = resolveDep(id); return dep ? !isSettledNode(dep) : false; }) } : null;
			const decisions = detail?.decisions ?? {};
			const status = node?.status ?? null;
			// 状态格渲染哪一种（m0.79.3）：收件箱不写状态（有子只给进度）／有子给进度／其余给状态。
			// 判据只看 `children`（`detail.node` 不带 role / childCount），见 `isContainerNode` 的说明。
			const statusKind = node ? statusCellKindOf(node) : "none";
			const childProgress = statusKind === "progress" ? progressOf(node) : null;
			const pill = (key, text) => h("span", { key, style: { ...styles.pill, marginRight: "4px" } }, text);
			const sections = [];

			// 字段块（m30.3.6）：kv 字段行属于「节点本身」，不再归「详情」标题下——直接排在分区最前、
			// 紧跟抽屉标题，不加分区标题；brief（一句摘要）并入这块，免得夹在「详情」标题与正文之间。
			// 详情（m30.3.5 起「基本信息」并入「详情」；m30.3.6 起标题下面先正文）：
			// 顺序 详情标题 → detail（Markdown）→ 说明（reason，Markdown）；没有正文/loading/error/说明时整块不渲染。
			const detailText = typeof node?.detail === "string" ? node.detail : "";
			const hasDetail = Boolean(detailText.trim());
			const briefText = typeof node?.brief === "string" && node.brief ? node.brief : "";
			const hasBrief = Boolean(briefText);
			const detailViewport = hasDetail ? reasonViewportOf(detailText) : null;
			const detailNeedsFold = Boolean(detailViewport) && detailViewport.estimated > detailViewport.lineHeightPx * COLLAPSED_DETAIL_LINES;
			// 字段块（m30.3.6，m0.63.280 精简）：kv 字段行属于「节点本身」，直接排在分区最前、紧跟抽屉标题。
			// 只留「当前态」：状态行（含在等谁）、类型·权重·执行者一行、验收、置挡原因（一行）、无事件节点的最近更新。
			// 「谁置的」「最近更新」是历史，事件区就在下面（m0.63.280 起在详情之前）——不再单占栏位。
			const eventsPage = node?.events ?? detail?.events ?? null;
			const hasEvents = Array.isArray(eventsPage?.items) && eventsPage.items.length > 0;
			if (node) sections.push(
				h("div", { key: "s-fields", style: styles.drawerSection, "data-moss-drawer-fields": true, "data-moss-drawer-section": "状态" },
					h("div", { style: styles.drawerSectionTitle, "data-moss-drawer-status-title": true }, "状态"),
					h("div", { style: styles.kv, "data-moss-drawer-kv": "detail" },
						// 收件箱无子项时整行不渲染（m0.79.3）：它没有状态语义，空标签只会添噪 ——
						// 「它是什么」由下面的「收件箱」一行说清（m0.63.415）。
						statusKind === "none" ? null : h("div", { style: styles.kvItem, "data-moss-kv-item": statusKind === "progress" ? "进度" : "状态", "data-moss-drawer-status-block": true },
							// 状态行（m0.63.295）：整行 flex + 居中，chip 同高一档 24px ——
							// 「已完成」「受阻」「等 成员」三者的中线落在同一条水平线上（此前是行内基线对齐，顶边差 1.5–2px）。
							// 底色与字号仍取 `kvValue`（13px / 20px）：statusRow 只补 flex 形态，不另开字号档。
							h("div", { style: { ...styles.kvValue, ...styles.statusRow }, "data-moss-drawer-status": true, "data-moss-status": normalizedStatusOf(node.status), "data-moss-block": isBlockedNode(node) ? "true" : "false", "data-moss-drawer-status-blank": statusKind === "status" ? undefined : "true", "data-moss-drawer-progress": childProgress ? `${childProgress.done}/${childProgress.total}` : undefined },
								// 有子节点不画状态（m0.79.3，取代 m0.63.407 的「按角色」判据）：容器状态是子节点推出来的聚合值，
								// 这里改说「这一组做到哪」——`3/5 子项已收口`。受阻/排队/等谁照常显示，它们是「此刻卡在哪」。
								// 收件箱同口径：有子项只显示进度，状态一个字都不写。
								statusKind === "status"
									? h("span", { key: "st", style: { ...styles.badge, ...styles.statusChip, color: tone.fg, background: tone.bg } }, statusWordOf(node, flows))
									: h("span", { key: "pg", style: { ...styles.badge, ...styles.statusChip, color: tone.fg, background: tone.bg, fontVariantNumeric: "tabular-nums" }, title: `${childProgress.open} 个未收口` }, `${childProgress.done}/${childProgress.total} 子项已收口`),
								// 受阻与状态**并列**显示（block 不是状态）：红调图标 + 「受阻」。
								...(() => {
									const mark = blockMarkOf(node, { key: "blk", withLabel: true, style: { ...styles.badge, ...styles.statusChip, color: BLOCK_TONE.fg, background: BLOCK_TONE.bg } });
									return mark ? [mark] : [];
								})(),
								// 等用户决策：人形与文字同装在一枚 24px chip 里，与「受阻 / 排队」同档并列。
								// 此前人形挂在「属性」行执行者位，与「实现 · w5」混排时图标中线压不准文字中线，
								// 读起来是一个孤零零的图标；放进 chip 后由 flex 居中，两边都跟着同一行盒走。
								needsUserOf(node)
									? h("span", {
										key: "un",
										style: { ...styles.badge, ...styles.statusChip, color: USER_TONE.fg, background: USER_TONE.bg },
										"data-moss-user-need-chip": true,
										title: "需要用户处理（这一步等用户决策）"
									},
										h(UserIcon, { key: "u", "data-moss-user-icon": true, "aria-hidden": "true", style: { color: USER_TONE.fg } }),
										h("span", { key: "t" }, USER_TONE.label))
									: null,
								// 排队：dependsOn 里还有未收口的前置（派生，不落盘），蓝调 ⋯，和「受阻」不是一回事
								queueInfo ? h("span", { key: "q", style: { ...styles.badge, ...styles.statusChip, color: QUEUED_TONE.fg, background: QUEUED_TONE.bg }, "data-moss-queued-mark": true, title: `排队：等 ${queueInfo.waiting.join("、")}` }, `${QUEUED_TONE.mark} ${QUEUED_TONE.label}`) : null)),
							// 静态属性一行（m0.63.280）：类型 · 权重 · 执行者。三样的值只存在于节点行 ——
							// 事件只记字段名不记值（`created` 的 fields 是 title/kind/weight/parentId），删了彻底看不到。
							h("div", { style: styles.kvItem, "data-moss-kv-item": "属性" },
								h("div", { style: styles.kvKey }, "属性"),
								h("div", { style: styles.kvValue, "data-moss-drawer-meta": true },
									reportMarkOf(node) ? h("span", { key: "rp", "data-moss-report-mark": true }, `${reportMarkOf(node)} · `) : null,
									h("span", { key: "k", "data-moss-drawer-kind": node.kind ?? "" }, kindLabelOf(node.kind, kindLabelTable)),
									" · ",
									h("span", { key: "w", "data-moss-drawer-weight": node.weight === null || node.weight === undefined ? "" : String(node.weight) }, node.weight === null || node.weight === undefined ? "—" : `w${node.weight}`),
									" · ",
									// 执行者（m0.63.282）：只显示「此刻该谁处理」，读服务端下发的 `executor` 槽位。
									// `todo` / 已验收 / 容器一律 `—`（没有执行者），不再回落到 `agent` —— 那个字段
									// 在 todo 态没有语义（历史数据里还残着值，按状态兜底才不会被带出来）。
									// 「需要用户处理」的人形已挪到状态行的 chip：人形与类型 · 权重混排时图标中线压不准
									// 文字中线，读起来是一个孤零零的图标。槽位指向用户而文案为空时这一格写「用户」——
									// 破折号的意思是「没人」，用在这里正好说反。
									(() => {
										const text = executorTextOf(node);
										const agentText = text || (needsUserOf(node) ? "用户" : "");
										return h("span", { key: "a", "data-moss-drawer-agent": agentText, title: agentText ? `执行者：${agentText}` : "此刻没有执行者" }, agentText || "—");
									})())),
							// 验收（m0.63.239）：与状态正交的一行 —— 待验收 / 已验收。缺键整行不渲染。
							// m0.63.280：签字人与时间不再跟在后面 —— 它们在 `reviewed` 事件的 by/at 里，事件区就在下面。
							// m0.105：「验收中：等 X」不再显示 —— 那句读的是 `waitFor`，显示层已不据它判定。
							reviewStateTextOf(node) ? h("div", { style: styles.kvItem, "data-moss-kv-item": "验收" },
								h("div", { style: styles.kvKey }, "验收"),
								h("div", { style: styles.kvValue, "data-moss-drawer-reviewed": reviewedOf(node) },
									h("span", { key: "r", style: { ...styles.badge, color: reviewToneOf(node).fg, background: reviewToneOf(node).bg } }, reviewStateTextOf(node)))) : null,
							// 收件箱（m0.63.415）：这一行本身不是一件事 —— 状态/验收/受阻/延迟四块对它整块不渲染，
							// 但「它是什么」必须说清，否则抽屉里只剩一个空状态行。撤销办法直接写在这里。
							isMailboxNode(node) ? h("div", { style: styles.kvItem, "data-moss-kv-item": "收件箱" },
								h("div", { style: styles.kvKey }, "标记"),
								h("div", { style: styles.kvValue, "data-moss-drawer-mailbox": true },
									h("span", { key: "d", style: { ...styles.badge, ...styles.statusChip, color: MAILBOX_TONE.fg }, "data-moss-mailbox-mark": node.id ?? "true" },
										h(MailboxIcon, { key: "ic", "data-moss-mailbox-icon": true, "aria-hidden": "true" }),
										" 收件箱"),
									h("span", { key: "n", style: { marginLeft: "6px", color: color.caption }, "data-moss-drawer-mailbox-note": "true" }, "收件箱：只做归类，本身不是一件事；无状态、不派发、不参与约束；撤销用 change(field=\"mailbox\", value=false)"))) : null,
							// 置挡原因（m34.5.1）：末条 `blocked` 事件的 comment。它是「现在为什么卡着」，不是历史，所以留在字段区；
							// m0.63.280 起压成一行（悬停看全文，全文也在下面的事件区），不再展开整段。
							isBlockedNode(node) && blockReasonFromEvents(node, eventsPage)
								? h("div", { style: styles.kvItem, "data-moss-kv-item": "置挡原因" },
									h("div", { style: styles.kvKey }, "置挡原因"),
									h("div", { style: { ...styles.kvValue, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, "data-moss-block-reason": true, title: blockReasonFromEvents(node, eventsPage) }, String(blockReasonFromEvents(node, eventsPage)).replace(/\s+/g, " ")))
								: null,
							// 最近更新（兜底）：正常节点 `updateTime ≡ 末条事件 at`（155/155 实测），时间线已在事件区呈现；
							// 只有「无事件」的迁移漏网节点回退到这一行（detail.js 会为它回 warning）。
							!hasEvents && timeTextOf(node?.updateTime)
								? h("div", { style: styles.kvItem, "data-moss-kv-item": "最近更新", "data-moss-time": "最近更新" },
									h("div", { style: styles.kvKey }, "最近更新"),
									h("div", { style: styles.kvValue, "data-moss-time-value": timeTextOf(node.updateTime) }, timeTextOf(node.updateTime)))
								: null
					)
				)
			);

			if (loading || error || hasBrief || hasDetail || node?.reason) sections.push(
				h("div", { key: "s-detail", style: styles.drawerSection, "data-moss-drawer-section": "详情", "data-moss-detail": true, "data-moss-detail-needs-fold": detailNeedsFold ? "true" : "false" },
					h("div", { style: styles.drawerSectionTitle }, "详情"),
					hasBrief ? h("div", { key: "brief", style: { ...styles.hint, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, "data-moss-drawer-brief": true, title: node.brief }, node.brief) : null,
					loading ? h("div", { style: styles.hint }, "正在读取详情…") : null,
					drawerErrorText ? h("div", { style: styles.actionError, role: "alert", "data-moss-drawer-error": true, "data-moss-error-code": errorCode || undefined, "data-moss-error-raw": errorRaw || (typeof error === "string" ? error : undefined) }, `详情读取失败：${drawerErrorText}`) : null,
					// 详情正文（m30.3.2）：Markdown 渲染（含表格），长文默认折叠到 8 行、可展开。
					// m30.3.6：**紧跟「详情」标题**，中间不再夹字段行与 brief。
					hasDetail
						? [
							h("div", {
								key: "detail-body",
								style: {
									maxHeight: detailNeedsFold ? (detailOpen ? OPERATION_EXPANDED_MAX : `${detailViewport.lineHeightPx * COLLAPSED_DETAIL_LINES}px`) : undefined,
									overflowY: detailNeedsFold ? (detailOpen ? "auto" : "hidden") : undefined,
								},
								"data-moss-detail-body": true,
								"data-moss-detail-state": detailOpen ? "open" : "closed",
							}, renderMarkdownBlocks(detailText, { onOpenNode, currentNodeId: node.id, kind: "detail", extraProps: { "data-moss-detail-markdown": true } })),
							detailNeedsFold
								? h("button", { key: "detail-toggle", type: "button", "data-moss-detail-toggle": true, "aria-expanded": detailOpen ? "true" : "false", style: { ...styles.hint, cursor: "pointer", background: "transparent", border: "none", padding: 0 }, onClick: () => onToggleDetail?.(!detailOpen) }, detailOpen ? "收起" : "展开")
								: null,
						]
						: null,
					// 说明（m0.62.29）：Markdown 渲染。data-moss-reason="markdown" 是给测试的锚点，
					// 别删——接线断言靠它在真实渲染树里找 strong/code（只测纯函数会漏「没接上」）。
					// 已知渲染口径：**连续的非列表行会被合并成一段**（Markdown 常见行为），所以 reason 里
					// 靠换行做的多行结构会显示成一整段；要保留分段请用空行分隔。这不影响内容正确性。
					node?.reason ? h("div", { key: "reason", style: styles.kvItem, "data-moss-kv-item": "说明" },
						h("div", { style: styles.kvKey }, "说明"),
						h("div", { style: styles.kvValue, "data-moss-reason": "markdown" }, renderMarkdownBlocks(node.reason, { onOpenNode, currentNodeId: node.id }) ?? node.reason)) : null
				)
			);

			const chain = detail?.position?.parentChain ?? [];
			const siblings = detail?.position?.siblings ?? [];
			// 「位置」分区已删除（m0.63.78）：父链/同层计数信息量太低，用户明确要求去掉。


			// 「上下游」与「依赖（前/后）」两块已移除（m30.3.3）：关系信息不再进详情抽屉。
			// dependsOn/dependsBy 字段仍然存在（列表里的「排队」标记照旧由它判定），只是不再展示。

			// m0.63.252：详情接口的 `refs` 与列表同形（字符串数组），存在性/字节数在 `refInfo`。
			// 抽屉要的是探测结果（存在/缺失、目录、大小、mtime、absPath），所以这里取 `refInfo`。
			const displayModel = attachmentDisplayModelOf({ attachments, refs: detail?.refInfo ?? [] });
			const refs = displayModel.refs;
		// 代码文件折叠（m0.63.86）：标题与行数只算实际显示出来的那些，折叠数量单独给一行说明。
		const refsPlan = refsDisplayPlanOf(refs);
		const shownRefCount = refsPlan.visible.length;
		const refDisplayLabels = attachmentRefsDisplayLabelsOf({ attachmentNames: displayModel.attachments.map((file) => file.name), refs: refsPlan.visible });
			// m30.3.3：空区块整块不渲染 —— 没有附件、没有可见引用、没有折叠项、也没有读取错误时，
			// 连标题与分隔线一起省掉（不留空占位）。
			// m30.3.4：附件只认真实存在的（旧 host 的 exists:false 不渲染、不计数）
			const liveAttachments = displayModel.attachments;
			const viewerItems = attachmentViewerItemsOf({ attachments: liveAttachments, refs });
			const drawerTagLibrary = attachmentTagLibraryViewOf(attachmentTagLibrary ?? detail?.tagLibrary);
			const compactAttachmentRow = layout?.mode === "narrow" || layout?.fullscreen === true || Number(viewportWidth) < 620;
			const attachmentRowStyle = compactAttachmentRow ? { ...styles.refRow, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 8px" } : styles.refRow;
			const hasAttachmentContent = liveAttachments.length + shownRefCount + refsPlan.folded.length > 0 || Boolean(attachmentError);
			if (hasAttachmentContent) sections.push(
				h("div", { key: "s-refs", style: styles.drawerSection, "data-moss-drawer-section": "附件" },
					h("div", { style: styles.drawerSectionTitle }, `附件（${liveAttachments.length + shownRefCount}）`),
					// 文档类交付物（m0.62.49 → m0.62.53）：产物直接列在附件区，点文件名用右侧栏预览打开（与 refs 同一条路）。
					// m30.3.4：**不再有「（未生成）」占位行** —— 服务端只回真实存在的文件，面板也再过滤一次
					// （旧 host 仍可能回 exists:false，兼容期不把占位画出来）。目录/引用缺失由下面的 refs 行呈现。
					...liveAttachments.map((file) => {
						const viewerIndex = viewerItems.findIndex((it) => it.source === "deliverable" && it.requestName === file.name);
						const viewerItem = viewerIndex >= 0 ? viewerItems[viewerIndex] : null;
						const activate = () => { if (viewerItem) onOpenViewer?.(viewerIndex, viewerItem); else onOpenAttachment?.(file); };
						const readonlyTags = attachmentReadonlyTagsOf({ kind: "deliverable", name: file.name, tags: file.tags, library: drawerTagLibrary });
						const openRow = h("div", {
							key: "att:" + file.name,
							style: { ...attachmentRowStyle, flex: "1 1 0", minWidth: 0 },
							role: "button",
							tabIndex: 0,
							"data-moss-attachment": file.name,
							"data-moss-attachment-exists": "true",
							"data-moss-attachment-link": "true",
							"data-moss-attachment-previewable": viewerItem ? viewerItem.kind : undefined,
							"data-moss-viewer-key": viewerItem ? viewerItem.key : undefined,
							title: viewerItem ? "在详情内查看 " + file.name : "在右侧栏打开 " + file.name,
							onClick: activate,
							onKeyDown: (event) => {
								if (event?.key !== "Enter" && event?.key !== " " && event?.key !== "Spacebar") return;
								event.preventDefault?.();
								event.stopPropagation?.();
								activate();
							},
						},
							h("span", { style: compactAttachmentRow ? { ...styles.nodeLink, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 80px" } : styles.nodeLink }, file.name),
							readonlyTags ? h("span", { "data-moss-attachment-tags-inline-wrap": file.name, style: { flex: "0 1 auto", minWidth: 0, maxWidth: compactAttachmentRow ? "100%" : "40%", display: "flex", alignItems: "center", marginLeft: "auto" } }, readonlyTags) : null,
							h("span", { style: compactAttachmentRow ? { ...styles.refMeta, flex: "0 0 auto" } : styles.refMeta }, formatBytes(file.bytes)),
							h("span", { style: compactAttachmentRow ? { ...styles.refState, color: color.secondary, flex: "0 0 auto" } : { ...styles.refState, color: color.secondary } }, "打开")
						);
						return readonlyTags
							? h("div", { key: "att-row:" + file.name, style: { display: "flex", minWidth: 0 }, "data-moss-attachment-row": file.name, "data-moss-attachment-row-kind": "deliverable", "data-moss-attachment-tags-inline": "true" }, openRow)
							: openRow;
					}),
					attachmentError ? h("div", { style: styles.hint, "data-moss-attachment-error": true, role: "alert" }, "附件读取失败：" + taskUserErrorTextOf(attachmentError, "", "operation")) : null,
					refsPlan.visible.map((ref, refIndex) => {
						const viewerIndex = viewerItems.findIndex((it) => it.source === "ref" && it.requestName === ref.path);
						const viewerItem = viewerIndex >= 0 ? viewerItems[viewerIndex] : null;
						const activate = () => { if (viewerItem) onOpenViewer?.(viewerIndex, viewerItem); else onOpenRef?.(ref); };
						const refLabel = refDisplayLabels.get(refIndex) ?? refNameOf(ref.path);
						const disambiguatedRef = refLabel.includes("/");
						const wrapCollisionLabel = compactAttachmentRow && disambiguatedRef && ref.exists === true && Number(viewportWidth) <= 340;
						const missingBase = attachmentDisplayFileNameOf(ref.path);
						const missingDoc = ref.exists !== true && /^(report|verify|analysis)\.md$/i.test(missingBase);
						const stateLabel = ref.exists ? (ref.isDirectory ? "目录" : "存在") : (missingDoc ? "未生成" : "缺失");
						const readonlyTags = !ref.isDirectory ? attachmentReadonlyTagsOf({ kind: "ref", name: ref.path, tags: ref.tags, library: drawerTagLibrary }) : null;
						const openRow = h("div", {
							key: `${ref.path}:${ref.exists ? "1" : "0"}`,
							style: ref.exists ? { ...attachmentRowStyle, flex: "1 1 0", minWidth: 0 } : { ...attachmentRowStyle, ...styles.refMissing, flex: "1 1 0", minWidth: 0 },
							role: "button",
							tabIndex: ref.exists ? 0 : -1,
							"aria-disabled": ref.exists ? undefined : "true",
							"data-moss-drawer-ref": ref.path,
							"data-moss-drawer-ref-exists": ref.exists ? "true" : "false",
							"data-moss-drawer-ref-missing": ref.exists ? undefined : "true",
							"data-moss-drawer-ref-kind": ref.isDirectory ? "dir" : "file",
							"data-moss-attachment-previewable": viewerItem ? viewerItem.kind : undefined,
							"data-moss-viewer-key": viewerItem ? viewerItem.key : undefined,
							title: viewerItem ? `在详情内查看 ${ref.path}` : ref.exists ? `打开 ${ref.path}` : `${ref.path} ${missingDoc ? "未生成" : "不存在"}（exists=false）`,
							onClick: activate,
							onKeyDown: (event) => {
								if (event?.key !== "Enter" && event?.key !== " " && event?.key !== "Spacebar") return;
								event.preventDefault?.();
								event.stopPropagation?.();
								activate();
							},
						},
							h("span", { style: compactAttachmentRow ? { ...styles.refName, flex: wrapCollisionLabel ? "1 1 100%" : disambiguatedRef ? "1 1 auto" : "1 1 96px", ...(disambiguatedRef ? { minWidth: "max-content" } : {}) } : styles.refName, title: ref.path, "data-moss-drawer-ref-label": refLabel }, refLabel + (ref.isDirectory ? "/" : "")),
							ref.isDirectory ? h("span", { style: { ...styles.refState, color: color.secondary, flex: "0 0 auto" }, "data-moss-drawer-ref-dir-tag": true }, "目录") : null,
							readonlyTags ? h("span", { "data-moss-attachment-tags-inline-wrap": ref.path, style: { flex: "0 1 auto", minWidth: 0, maxWidth: compactAttachmentRow ? "100%" : "36%", display: "flex", alignItems: "center", marginLeft: "auto" } }, readonlyTags) : null,
							h("span", { style: compactAttachmentRow ? { ...styles.refMeta, flex: "0 0 auto" } : styles.refMeta }, ref.exists && !ref.isDirectory ? formatBytes(ref.bytes) : "—"),
							h("span", { style: compactAttachmentRow ? { ...styles.refMeta, flex: "0 0 auto" } : styles.refMeta }, ref.exists ? formatTime(ref.mtime) : "—"),
							h("span", { style: compactAttachmentRow ? { ...styles.refState, color: ref.exists ? color.secondary : color.caption, flex: "0 0 auto" } : { ...styles.refState, color: ref.exists ? color.secondary : color.caption }, "data-moss-drawer-ref-state": stateLabel }, stateLabel)
						);
						return readonlyTags
							? h("div", { key: "ref-row:" + ref.path, style: { display: "flex", minWidth: 0 }, "data-moss-drawer-ref-row": ref.path, "data-moss-attachment-row": ref.path, "data-moss-attachment-row-kind": "ref", "data-moss-attachment-tags-inline": "true" }, openRow)
							: openRow;
					})
						,
						// 折叠说明（m0.63.86）：代码文件不占行，但**必须让人看出没丢** —— 给数量与去向（悬停能看到全部路径）。
						refsPlan.folded.length > 0 ? h("div", { style: styles.hint, "data-moss-refs-folded": refsPlan.folded.length, title: refsPlan.folded.map((r) => r.path).join(" / ") }, `另有 ${refsPlan.folded.length} 个代码文件，已折叠（仍登记在节点引用里，按路径可打开）`) : null
				)
			);

			// 记录（m30.3.1）：records 优先，reviews 缺席时才回退（回退判据集中在 recordsOf，一处）。
			// 每条：类型徽标（阻塞 / 解除阻塞 / 评论）+ 操作者 + 时间 + 理由；按 at 倒序。
			const records = recordsOf(detail, { flows });
			// 事件区渐进展开（m0.63.295）：默认只露最近 5 条，点「展开」后在定高容器里滚。
			// 「N 条」取**该节点事件总数**（页对象的 `total`），不是已载入数；翻页合并后的详情没有 `total` 时回落到已载入条数。
			const eventsTotalRaw = Number(eventsPage?.total);
			const eventsTotal = Number.isFinite(eventsTotalRaw) && eventsTotalRaw > records.length ? eventsTotalRaw : records.length;
			const recordsFoldable = records.length > EVENT_PREVIEW_COUNT;
			const recordsShown = eventsOpen === true ? records : records.slice(0, EVENT_PREVIEW_COUNT);
			if (records.length > 0) {
				sections.push(
					h("div", { key: "s-records", style: styles.drawerSection, "data-moss-drawer-section": "事件", "data-moss-records": records.length },
						h("div", { style: styles.drawerSectionTitle }, `事件（${records.length}）`),
						h("div", { style: styles.kv, "data-moss-record-list": true },
							// 视口：收起态不带 maxHeight/overflowY（条数少时高度自适应、不留白）；
							// 展开态才给 maxHeight + 滚动。`key` 随状态换 —— 收起时重建节点，滚动位置随之归零。
							h("div", {
								key: eventsOpen === true ? "events-open" : "events-closed",
								style: eventsOpen === true ? { ...styles.eventList, ...styles.eventListScroll } : styles.eventList,
								"data-moss-record-viewport": eventsOpen === true ? "open" : "closed",
								"data-moss-record-shown": recordsShown.length,
							},
								// m34.5.3：一行事件的渲染抽成 `EventRow`，详情时间线与事件流视图**共用这一份**。
								recordsShown.map((record, index) => eventRowOf(record, { key: `r${index}`, currentNodeId: node.id, onOpenNode }))),
							// 展开/收起（m0.63.295）：只改变「已载入条目里显示多少」。
							recordsFoldable
								? h("button", {
									key: "events-fold",
									type: "button",
									"data-moss-events-fold": true,
									"aria-expanded": eventsOpen === true ? "true" : "false",
									style: { ...styles.hint, cursor: "pointer", background: "transparent", border: "none", padding: "6px 0", textAlign: "left" },
									onClick: () => onToggleEvents?.(eventsOpen !== true),
								}, eventsOpen === true ? "收起" : `展开全部 ${eventsTotal} 条`)
								: null,
							// 事件可能很多（m34.5）：详情接口默认最近 50 条，更早的按游标翻页取。
							// 与上面的展开是**两件事**（m0.63.295）：展开只在已载入条目里多显示，翻页才去服务端再取一页。
							eventsPageOfDetail(detail).hasMore
								? h("button", {
									key: "load-more-events",
									type: "button",
									"data-moss-load-more-events": true,
									disabled: moreLoading === true,
									style: { ...styles.hint, cursor: moreLoading ? "default" : "pointer", background: "transparent", border: "none", padding: "6px 0", textAlign: "left" },
									onClick: () => { if (moreLoading !== true) onLoadMoreEvents?.(); },
								}, moreLoading === true ? "载入中…" : `载入更早的事件（还有）`)
								: null
						)
					)
				);
			}

			// S5（m0.60.32.6）：旧七态的操作按钮全部作废。三态 + block 下只剩两件事：
			//   · block === true  → 解除受阻（旧「同意」的落点）：POST /tasks/set（field:"block", value:false）
			//   · block !== true  → 标记受阻（旧「驳回」的落点）：POST /tasks/set（field:"block", value:true, blockReason），理由必填
			// m34.5.10：状态由动作推导，详情里**不再**提供改状态的入口（原「保持原状态 ▾」下拉已删）。
			const blocked = isBlockedNode(node);
			// 待验收（m0.63.237）：与受阻互斥，所以按钮行只可能是两种形态之一。
			const pendingReview = isPendingReview(node);
			// 动作可用性（m34.5.10）：判据来自 `/tasks-detail` 的 `decisions`（服务端 `decisionsFor`）。
			// 缺键时按「当前形态下本来就该能做」兜底 —— 旧宿主没这几个字段时不至于把按钮全禁掉。
			const decisionOf = (key, fallback) => (typeof decisions?.[key] === "boolean" ? decisions[key] : fallback);
			const canApprove = decisionOf("canApprove", pendingReview);
			const canReject = decisionOf("canReject", pendingReview);
			const canUnblock = decisionOf("canUnblock", blocked);
			// 动作走不通时说一句人话：**不读 `waitFor`**（显示层已不据它判定），只说「判据不支持」。
			// 只要有一个按钮走不通就要给一句话（判据 4）：禁用而无声，用户会以为功能坏了。
			const actionNoteText = pendingReview
				? (!canApprove ? "这一步现在还不能验收（服务端判据说不行）" : (!canReject ? "这一单现在不能驳回（服务端判据说不行）" : null))
				: blocked
					? (canUnblock ? null : "这一挡还没到能解除的时候（服务端判据说不行）")
					: null;
			const actionsAvailable = pendingReview
				? [canReject ? "reject" : null, canApprove ? "accept" : null].filter(Boolean)
				: blocked
					? [...(canUnblock ? ["unblock"] : []), "comment"]
					: ["block"];

			// ④ 操作面板（终版规格 m0.63.109）：标题 / 横杠 / 按钮行 / 说明区 / 输入框，**一块面板、一个节点**。
			//    默认态说明区截断（3 行、overflow hidden），按钮行与输入框完整可见；展开态说明区 40vh + 内部滚动，面板向上长高。
			const operationPanel = h("div", { style: styles.drawerFooter, "data-moss-drawer-footer": true, "data-moss-operation-panel": "true", "data-moss-operation-state": blockReasonOpen ? "open" : "closed" },
				h("div", { style: styles.drawerSection, "data-moss-drawer-section": "操作" },
					// ① 横杠：面板**最上边缘**的第一行、水平居中，唯一开关（无箭头、无光标）。
					h("div", { style: styles.operationHandleRow, "data-moss-operation-handle-row": true },
						h("button", { type: "button", role: "button", "data-moss-operation-handle": true, "aria-expanded": blockReasonOpen ? "true" : "false", "aria-label": blockReasonOpen ? "收起说明" : "展开说明", title: blockReasonOpen ? "收起说明" : "展开说明", style: styles.operationHandle, onClick: () => onToggleBlockReason?.(!blockReasonOpen) }, h("span", { style: styles.operationGrip, "data-moss-operation-grip": true }))
					),
					// ② 标题：横杠下方单独一行、左对齐、不换行。
					h("div", { style: { display: "flex", alignItems: "center", flexWrap: "nowrap" }, "data-moss-operation-title-row": true },
						h("div", { style: { ...styles.drawerSectionTitle, whiteSpace: "nowrap", flexShrink: 0 }, "data-moss-operation-title": true }, "操作")
					),
					drawerActionErrorText ? h("div", { style: styles.actionError, role: "alert", "data-moss-drawer-action-error": true, "data-moss-error-code": actionErrorCode || undefined }, drawerActionErrorText) : null,
					!node
						? h("div", { style: styles.hint }, "（详情未就绪）")
						: h(React.Fragment, null,
							// ③ 按钮行（m34.5.10）：**状态不再由人挑** —— 它由动作推导，这里只剩动作按钮。
							//    原来的「保持原状态 ▾」下拉是绕过动作链的后门（能把 completed+pending 直接改回 inprocess，
							//    且不留 `reopened` 事件），已删。
							//    可用性读 `/tasks-detail` 的 `decisions`（canApprove / canReject / canUnblock）：
							//    走不通的按钮禁用并写明在等谁 —— 按钮静默消失会让人以为功能坏了。
							h("div", { style: styles.actionsRow, "data-moss-drawer-block": blocked ? "true" : "false", "data-moss-drawer-review": pendingReview ? "true" : "false" },
								pendingReview
									? [
										h("button", { key: "reject", type: "button", "data-moss-review-action": "reject", "data-moss-action-available": canReject ? "true" : "false", "aria-disabled": canReject ? undefined : "true", disabled: !canReject, title: canReject ? "驳回：退回待办（在确认框里写原因）" : actionNoteText ?? "", style: canReject ? styles.actionDanger : { ...styles.actionDanger, ...styles.menuItemDisabled }, onClick: () => (canReject ? onReject?.() : undefined) }, "驳回"),
										h("button", { key: "accept", type: "button", "data-moss-review-action": "accept", "data-moss-action-available": canApprove ? "true" : "false", "aria-disabled": canApprove ? undefined : "true", disabled: !canApprove, title: canApprove ? "验收：通过这一单（可留一句评论）" : actionNoteText ?? "", style: canApprove ? styles.actionPrimary : { ...styles.actionPrimary, ...styles.menuItemDisabled }, onClick: () => (canApprove ? onAccept?.() : undefined) }, "验收")
									]
									: blocked
										? [
											// m0.63.237 起没有「待验收挡」：验收走 reviewed，阻挡只剩真阻塞，所以文案不再有「验收通过」分支。
											h("button", { key: "unblock", type: "button", "data-moss-block-action": "unblock", "data-moss-action-available": canUnblock ? "true" : "false", "aria-disabled": canUnblock ? undefined : "true", disabled: !canUnblock, title: canUnblock ? "解除受阻：清掉这一挡，状态不动" : actionNoteText ?? "", style: canUnblock ? styles.actionPrimary : { ...styles.actionPrimary, ...styles.menuItemDisabled }, onClick: () => (canUnblock ? onUnblock?.(node.id) : undefined) }, "解除受阻"),
											h("button", { key: "comment", type: "button", "data-moss-block-action": "comment", "data-moss-comment-submit": true, style: styles.button, onClick: () => onCommentSubmit?.(node.id) }, "评论")
										]
										: h("button", { type: "button", "data-moss-block-action": "block", style: styles.actionDanger, onClick: () => onBlock?.(node.id) }, "标记受阻")
							),
							// 动作走不通时的一句人话（判据 4）：说清在等谁，而不是让按钮凭空消失。
							actionNoteText ? h("div", { style: styles.hint, "data-moss-action-note": true }, actionNoteText) : null,
							// 一个动作都用不了时给兜底（判据 3）：操作区不许塌陷成空白，至少能把节点 id 选走。
							actionsAvailable.length === 0
								? h("div", { style: { ...styles.hint, userSelect: "all", WebkitUserSelect: "all" }, "data-moss-action-fallback": node.id, title: "选中即可复制" }, `节点 id：${node.id}`)
								: null,
							// ④ 说明区：**只放受阻说明**（blockReason）。任务说明已在「基本信息 → 说明」里渲染过，
							//    再放一次就是重复；未受阻时没有受阻说明 ⇒ 整块不渲染（不占高度，也不留空壳）。
							blocked
								? h("div", {
									style: { ...styles.operationReason, maxHeight: blockReasonOpen ? OPERATION_EXPANDED_MAX : collapsedReasonHeight, overflowY: blockReasonOpen ? "auto" : "hidden" },
									"data-moss-operation-reason": true,
									"data-moss-operation-reason-state": blockReasonOpen ? "open" : "closed",
									"data-moss-drawer-block-reason": true,
								}, renderMarkdownBlocks(node.blockReason ?? "", { onOpenNode, currentNodeId: node.id }) ?? "（未填写）")
								: null,
							// ⑤ 输入框：两态都完整可见（收起态也看得到要不要写点什么）。
							//    待验收时不画这个框 —— 它的两个框在上面（验收评论 / 驳回原因），画「受阻原因」会误导。
							blocked
								? h("label", { style: { ...styles.kvKey, display: "flex", flexDirection: "column", gap: "4px" }, "data-moss-drawer-unblock-reason-input": true },
									// m13.4.1：解除理由**只**进 reviews 的 unblock 记录（单一真源）；不再顺手追加进节点说明，
									// 否则详情里同一段话出现两遍（「说明」区 + 审核历史的「解除理由」）。要留评论走「评论」按钮。
									"解除理由（必填）",
									h("textarea", { value: unblockReason ?? "", "data-moss-unblock-reason-input": true, style: styles.reasonInput, placeholder: "为什么可以继续？写给下一个人看（写进审核历史的解除记录）", onChange: (event) => onUnblockReason?.(event.target.value) })
								)
								: pendingReview
									? null
									: h("label", { style: { ...styles.kvKey, display: "flex", flexDirection: "column", gap: "4px" }, "data-moss-drawer-block-input": true },
										"受阻原因（必填）",
										h("textarea", { value: reason ?? "", "data-moss-block-reason-input": true, style: styles.reasonInput, placeholder: "在等什么？写给下一个人看（会写入 blockReason）", onChange: (event) => onReason?.(event.target.value) })
									),
							commentSaved ? h("div", { style: styles.hint, "data-moss-comment-saved": true }, "评论已保存到节点说明：", h("div", { "data-moss-comment-saved-body": true }, renderMarkdownBlocks(commentSaved, { onOpenNode, currentNodeId: node.id }) ?? commentSaved)) : null,
							queued ? h("div", { style: styles.hint, "data-moss-drawer-queued-hint": true }, `排队中：等前置 ${(queueInfo?.waiting ?? []).join("、")} 收口（这不是受阻，是依赖没到）`) : null
						),
					hint ? h("div", { style: styles.hint, "data-moss-drawer-hint": true }, hint) : null
				)
			);

			const card = h("aside", {
				className: "moss-drawer-card",
				style: frame,
				"data-moss-drawer": node?.id ?? "detail",
				"data-moss-drawer-mode": layout?.mode ?? "desktop",
				"data-moss-drawer-width": String(layout?.width ?? 420),
				"data-moss-drawer-fullscreen": layout?.fullscreen ? "true" : undefined,
				"data-moss-drawer-sections": DRAWER_SECTIONS.join(","),
				// ② 右滑关闭：从卡片任意处起手，横向位移由 SummaryView 换算成 dragX
				onTouchStart: onSwipeStart,
				onTouchMove: onSwipeMove,
				onTouchEnd: onSwipeEnd,
				onTouchCancel: onSwipeEnd
			},
				// ④ 标题栏固定在顶部（不随内容滚动）
				h("div", { style: styles.drawerHeader, "data-moss-drawer-header": true },
					h("div", { style: styles.drawerTitleBox },
						h("div", { style: styles.drawerId, "data-moss-drawer-id": true }, node?.id ?? "…"),
						h("div", { style: styles.drawerTitle }, node?.title ?? (loading ? "正在读取…" : "任务详情"))),
					h("button", {
						type: "button",
						"data-moss-drawer-close": true,
						"aria-label": layout?.fullscreen ? "返回" : "关闭详情",
						// ⑤ 关闭按钮 44×44 触控目标
						style: { ...styles.drawerCloseButton, ...(layout?.fullscreen ? styles.drawerCloseButtonFull : { marginRight: "2px" }) },
						onClick: () => onClose?.()
					}, layout?.fullscreen ? "← 返回" : "✕")
				),
				// ④ 内容区独立滚动（-webkit-overflow-scrolling: touch 让 iOS 惯性滚动走原生）
				h("div", { style: styles.drawerBody, "data-moss-drawer-body": true, tabIndex: 0 }, sections),
				// ④ 操作区固定在底部
				operationPanel,
			);
			/** 受阻原因的底部抽屉（m0.63.109 定稿）：挂在面板层，不受抽屉卡片的 overflow 裁切。 */
			
			return card;
		}

		/** 命中项的祖先 id（m21.1.1）：筛选/视图变化时交给上层从 collapsed 里移除一次，
		 *  之后用户在列表上的折叠/展开就是唯一权威。抽成纯函数，是因为列表的早退态也要先跑 hook 再算它。 */
		function autoOpenAncestorsOf(nodes, current, activityFilters = []) {
			if (current.id === "all") return [];
			const matchOf = (node) => matchesFilterNode(node, current.id, activityFilters);
			const matchedIds = new Set(nodes.filter(matchOf).map((node) => node.id));
			const listNodes = current.id === "completed" ? sortByEffectiveTime(nodes, matchedIds) : nodes;
			const matchIds = new Set(listNodes.filter(matchOf).map((node) => node.id));
			const originalParent = new Map(listNodes.map((node) => [node.id, node.parentId ?? null]));
			const baseKeep = new Set(matchIds);
			for (const id of matchIds) {
				let parent = originalParent.get(id);
				while (parent) {
					baseKeep.add(parent);
					parent = originalParent.get(parent);
				}
			}
			const parentOf = new Map(buildViewNodes(listNodes, baseKeep).map((node) => [node.id, node.parentId ?? null]));
			const ids = [];
			for (const id of matchIds) {
				let parent = parentOf.get(id);
				while (parent) {
					if (!ids.includes(parent)) ids.push(parent);
					parent = parentOf.get(parent);
				}
			}
			return ids;
		}

		/** 列表（m0.63.400）：**hook 一律先执行，两条早退放在 hook 之后**。
		 *  早期实现把 useRef 与两个 useEffect 写在早退之后 —— 列表读失败时同一组件的 hook 数从 8 掉到 5，
		 *  错误态与正常态交替（切换面板）就报 React #310。早退的判断只读 props，
		 *  所以把「不依赖 nodes 的派生量」提到 hook 区，hook 数量才逐次恒定。 */
		function delayWarningTextOf(item) {
			const raw = typeof item?.message === "string" ? item.message : "";
			const parts = raw.split(":");
			if (parts.length >= 3 && parts[0] === item?.code) return parts.slice(2).join(":").trim();
			return raw || String(item?.code ?? "延迟提醒未注册");
		}

		function TaskList({ nodes, error, errorCode = null, errorRaw = null, onRetry = null, view = DEFAULT_VIEW, collapsed, onToggle, onAutoExpand = null, onViewChange = null, onExpandAll = null, onCollapseAll = null, onAction, actionError, actionErrorCode = null, compact, onSelect, selectedId, rowTriggerMode = "wide", dependencies = null, filter: filterProp = null, onFilter = null, flows = null, kindLabels = null, listWidth = null, mobile = null, activityFilters: activityFiltersProp = null, onActivityFiltersChange = null, onDiscussionAction = null, discussionBusy = null, delayWarnings = null }) {
			// kind 显示名（m0.98.4）：服务端随列表响应下发；没下发（老宿主 / 接口异常）回落内建默认。
			const kindLabelTable = kindLabelTableOf(kindLabels);
			const mobilePhone = mobile === null ? phoneCompactViewportOf() : mobile === true;
			// 筛选态由上层持有（m0.63.250：视图默认值随筛选）；单独渲染本组件时退回自带初值。
			const [ownFilter, setOwnFilter] = React.useState("active");
			const filter = filterProp ?? ownFilter;
			const setFilter = onFilter ?? setOwnFilter;
			const activeFilterId = mobilePhone && filter === "all" ? "active" : filter;
			const current = FILTERS.find((item) => item.id === activeFilterId) ?? FILTERS[0];
			React.useEffect(() => {
				if (mobilePhone && filter === "all") setFilter("active");
			}, [mobilePhone, filter]);
			const [ownActivityFilters, setOwnActivityFilters] = React.useState([]);
			const activitySelection = normalizeActivityFilters(activityFiltersProp ?? ownActivityFilters);
			const setActivitySelection = (nextSelection) => {
				const next = normalizeActivityFilters(typeof nextSelection === "function" ? nextSelection(activitySelection) : nextSelection);
				if (onActivityFiltersChange) onActivityFiltersChange(next);
				else setOwnActivityFilters(next);
			};
			const [activityOpen, setActivityOpen] = React.useState(false);
			const [activityPos, setActivityPos] = React.useState(null);
			const activityWrapRef = React.useRef(null);
			const activityTriggerRef = React.useRef(null);
			const autoOpenKey = `${current.id}|${view}|${current.id === "active" ? activitySelection.join(",") : ""}`;
			const [menu, setMenu] = React.useState(null);
			const menuRef = React.useRef(null);
			const menuTriggerRef = React.useRef(null);
			// 模态只剩两种：归档 / 删除（m34.5.12 删掉了「调度」那个改状态与改权重的框）。
			// 状态此后只由动作推导（开工 / 交活 / 签 / 打回 / 置挡），优先级跟 leader 对话。
			const [modal, setModal] = React.useState(null);
			const [localError, setLocalError] = React.useState(null);
			React.useEffect(() => {
				const onDoc = (event) => {
					const target = event?.target;
					if (menuOwnsEventTarget(target, menuRef.current, menuTriggerRef.current)) return;
					setMenu(null);
				};
				document.addEventListener("mousedown", onDoc);
				return () => document.removeEventListener("mousedown", onDoc);
			}, []);
			const repositionMenu = (prev) => {
				if (!prev) return prev;
				const el = menuRef.current;
				if (!el || typeof el.getBoundingClientRect !== "function") return prev.measured ? prev : { ...prev, measured: true };
				const panelEl = el.closest?.("[data-moss-panel]") ?? prev.panelEl ?? null;
				const panel = panelEl?.getBoundingClientRect?.();
				if (!panel || !(panel.width > 0) || !(panel.height > 0)) return prev.measured ? prev : { ...prev, measured: true };
				const box = el.getBoundingClientRect();
				if (!box || !(box.width > 0) || !(box.height > 0)) return prev.measured ? prev : { ...prev, measured: true };
				const liveAnchor = liveMenuAnchorOf(menuTriggerRef.current, prev.anchor);
				const border = Math.max(0, box.height - (el.clientHeight || box.height));
				const naturalHeight = Math.max(box.height, Number(el.scrollHeight) > 0 ? el.scrollHeight + border : box.height);
				const next = menuPlacementOf({ anchor: liveAnchor, panel, menuWidth: box.width, menuHeight: naturalHeight });
				if (prev.measured === true && Math.abs(next.left - prev.left) <= 0.5 && Math.abs(next.top - prev.top) <= 0.5 && Math.abs(next.width - prev.width) <= 0.5 && Math.abs(next.maxHeight - prev.maxHeight) <= 0.5) return prev;
				return { ...prev, ...next, measured: true };
			};
			React.useEffect(() => {
				if (!menu) return undefined;
				const el = menuRef.current;
				const panelEl = el?.closest?.("[data-moss-panel]") ?? menu.panelEl ?? null;
				const onResize = () => setMenu((prev) => { if (!prev) return prev; const next = repositionMenu(prev); return next === prev ? prev : next; });
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("resize", onResize);
				let observer = null;
				if (typeof ResizeObserver === "function") {
					try { observer = new ResizeObserver(onResize); if (panelEl) observer.observe(panelEl); if (el) observer.observe(el); } catch { observer = null; }
				}
				return () => {
					if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("resize", onResize);
					try { observer?.disconnect?.(); } catch {}
				};
			}, [menu?.id, menu?.anchor]);
			React.useEffect(() => {
				if (!menu || menu.measured !== true) return;
				const el = menuRef.current;
				if (!el) return;
				const initialFocus = el.querySelector('[data-moss-remove], [role="menuitem"][autofocus]');
				if (initialFocus && !el.contains(document.activeElement)) {
					try { initialFocus.focus?.({ preventScroll: true }); } catch {}
				}
			}, [menu?.id, menu?.measured]);
			const placeActivityPopover = () => {
				const anchor = activityWrapRef.current ?? activityTriggerRef.current;
				if (!anchor || typeof anchor.getBoundingClientRect !== "function") { setActivityPos(null); return; }
				const rect = anchor.getBoundingClientRect();
				const viewportWidth = (typeof window !== "undefined" && window.innerWidth) || (typeof document !== "undefined" && document.documentElement?.clientWidth) || 1024;
				const viewportHeight = (typeof window !== "undefined" && window.innerHeight) || (typeof document !== "undefined" && document.documentElement?.clientHeight) || 768;
				const coarsePointer = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches === true;
				const menuWidth = Math.min(ACTIVITY_MENU_METRICS.width, Math.max(0, viewportWidth - 16));
				const menuHeight = coarsePointer ? ACTIVITY_MENU_METRICS.coarseHeight : ACTIVITY_MENU_METRICS.fineHeight;
				const menuGap = ACTIVITY_MENU_METRICS.gap;
				const left = Math.max(8, Math.min(rect.right - menuWidth, viewportWidth - menuWidth - 8));
				const openAbove = rect.bottom + menuGap + menuHeight > viewportHeight && rect.top - menuGap - menuHeight >= 8;
				const top = openAbove ? Math.max(8, rect.top - menuGap - menuHeight) : Math.max(8, Math.min(rect.bottom + menuGap, Math.max(8, viewportHeight - menuHeight - 8)));
				setActivityPos((prev) => {
					const next = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, width: `${Math.round(menuWidth)}px` };
					return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width ? prev : next;
				});
			};
			React.useEffect(() => {
				if (!activityOpen) return;
				const onOutside = (event) => {
					const wrap = activityWrapRef.current;
					if (wrap && typeof wrap.contains === "function" && event?.target && wrap.contains(event.target)) return;
					setActivityOpen(false);
				};
				const onKey = (event) => {
					if (event?.key !== "Escape" && event?.key !== "Esc") return;
					event.preventDefault?.();
					setActivityOpen(false);
					const trigger = activityTriggerRef.current;
					if (trigger && typeof trigger.focus === "function") trigger.focus();
				};
				const onResize = () => placeActivityPopover();
				document.addEventListener("mousedown", onOutside);
				document.addEventListener("keydown", onKey);
				window.addEventListener?.("resize", onResize);
				return () => {
					document.removeEventListener("mousedown", onOutside);
					document.removeEventListener("keydown", onKey);
					window.removeEventListener?.("resize", onResize);
				};
			}, [activityOpen]);
			React.useEffect(() => {
				if (filter !== "active" && activityOpen) setActivityOpen(false);
			}, [filter]);
			React.useEffect(() => {
				if (!activityOpen || current.id !== "active") return;
				placeActivityPopover();
			}, [activityOpen, current.id, view, activitySelection.join(","), compact]);
			// 早退态也留一份可用的节点表，下面的 effect 才不会拿到 undefined。
			const nodeList = Array.isArray(nodes) ? nodes : [];
			// 初值就是当前 key：挂载那一轮不写 state（保留用户上次的折叠态），只有筛选/视图真的变了才展开一次。
			const autoOpenRef = React.useRef(autoOpenKey);
			React.useEffect(() => {
				if (autoOpenRef.current === autoOpenKey) return;
				autoOpenRef.current = autoOpenKey;
				const ids = autoOpenAncestorsOf(nodeList, current, activitySelection);
				if (ids.length) onAutoExpand?.(ids);
			}, [autoOpenKey]);

			if (error) {
			const errorText = taskUserErrorTextOf(error, errorCode ?? "", "list");
			const rawDiagnostic = errorRaw === null || errorRaw === undefined ? String(error) : String(errorRaw);
			return h("div", { style: compact ? { ...styles.listSection, marginTop: mobilePhone ? "0px" : "8px" } : styles.listSection },
				h("div", { style: { ...styles.listError, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }, role: "alert", tabIndex: -1, "data-moss-list-error": true, "data-moss-error-code": errorCode || undefined, "data-moss-error-raw": rawDiagnostic || undefined },
					h("span", { style: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" } }, errorText),
					typeof onRetry === "function" ? h("button", { type: "button", "data-moss-list-retry": true, "aria-label": "重试读取任务列表", style: styles.listRetryButton, onClick: () => { onRetry(); } }, "重试") : null
				)
			);
			}
			if (!Array.isArray(nodes)) return null;
			const actionErrorText = actionError ? taskUserErrorTextOf(actionError, actionErrorCode ?? "", "operation") : null;

			const matchOf = (node) => matchesFilterNode(node, current.id, activitySelection);
			const counted = FILTERS.map((item) => ({ ...item, count: nodes.filter((node) => matchesFilterNode(node, item.id, activitySelection)).length }));
			// m0.63.244：只有「已完成」档改行序 —— 按**可见子树的**有效时间逐层倒序（子节点的最近更新会冒泡，
			// 把父级在兄弟里往前推）。其它档保持服务端给的顺序（同级 weight 降序），不全局改排序。
			// 先算命中集合（顺序无关），再排序：不参与本次筛选的后代不许把父级顶上去。
			const matchedIds = new Set(nodes.filter(matchOf).map((node) => node.id));
			const listNodes = current.id === "completed" ? sortByEffectiveTime(nodes, matchedIds) : nodes;
			const matches = listNodes.filter(matchOf);
			const matchIds = new Set(matches.map((node) => node.id));
			const originalParent = new Map(listNodes.map((node) => [node.id, node.parentId ?? null]));
			const baseKeep = new Set(matchIds);
			if (current.id === "all") {
				for (const node of listNodes) baseKeep.add(node.id);
			} else {
				for (const id of matchIds) {
					let parent = originalParent.get(id);
					while (parent) {
						baseKeep.add(parent);
						parent = originalParent.get(parent);
					}
				}
			}
			const viewNodes = buildViewNodes(listNodes, baseKeep);
			const parentOf = new Map(viewNodes.map((node) => [node.id, node.parentId ?? null]));
			const childrenOf = new Map();
			for (const node of viewNodes) {
				const parent = node.parentId ?? null;
				if (!childrenOf.has(parent)) childrenOf.set(parent, []);
				childrenOf.get(parent).push(node);
			}
			const keep = new Set(matchIds);
			// 命中项的祖先一并保住（自动展开那一次由上面的 effect 交给上层）。
			if (current.id === "all") {
				for (const node of viewNodes) keep.add(node.id);
			} else {
				for (const id of matchIds) {
					let parent = parentOf.get(id);
					while (parent) {
						keep.add(parent);
						parent = parentOf.get(parent);
					}
				}
			}
			const tree = view === "tree";
			// m0.110：状态格 `n/m` 的分母取**当前档能看见的直接子项**（`matches` 里挂在它下面的行）。
			// 判「是不是容器」仍用全量子项数（`isContainerNode`）—— 判据与展示用两个数，别互相顶替。
			const visibleKidStats = (() => {
				const total = new Map();
				const settled = new Map();
				for (const node of matches) {
					const parent = node?.parentId ?? null;
					if (!parent) continue;
					total.set(parent, (total.get(parent) ?? 0) + 1);
					if (isSettledNode(node)) settled.set(parent, (settled.get(parent) ?? 0) + 1);
				}
				return { total, settled };
			})();
			const visibleKidsOf = (id) => {
				const total = visibleKidStats.total.get(id) ?? 0;
				return total > 0 ? { total, done: visibleKidStats.settled.get(id) ?? 0 } : null;
			};
			const hiddenByCollapse = (node) => {
				if (!tree) return false;
				let parent = node.parentId;
				while (parent) {
					if (collapsed.has(parent)) return true;
					parent = parentOf.get(parent);
				}
				return false;
			};
			const rows = tree ? viewNodes.filter((node) => keep.has(node.id) && !hiddenByCollapse(node)) : matches;
			// 面板只读活跃板；列集合固定为活动列，表头与每一行共用同一模板。
			const listSection = "active";
			// 状态落点按**面板容器宽度**判（由上层把 ResizeObserver 量到的宽度传下来）：
			// 窄屏把「状态」整列去掉、徽标并到标题行尾，省下的整列宽度给标题。
			const statusPlacement = listStatusPlacementOf(listWidth);
			const listColumns = listColumnsFor(listSection, statusPlacement, listWidth, mobilePhone);
			const listTemplate = listColumns.map((column) => column.width).join(" ");
			const hasListColumn = (key) => listColumns.some((column) => column.key === key);
			const ultraNarrow = statusPlacement === "inline" && Number(listWidth) > 0 && Number(listWidth) <= LIST_INLINE_ULTRA_MAX_PX;
			const tightTitleGaps = ultraNarrow;
			// 列对齐（m0.63.392）：状态列居中、执行者列靠右。表头取首项、单元格取次项，两边同一个来源。
			const columnJustifyOf = (key) => (key === "status" ? "center" : key === "executor" ? "end" : undefined);
			const onEdit = (action) => onAction(action);
			/** 状态格：宽屏占独立列、窄屏并进标题行尾。非受阻行是状态徽标（内容、配色、属性三处共用一份，只有几何不同）；
			 *  受阻行（`blockMarkOf` 判据命中、收件箱脏值除外）只画那一枚红色受阻图标 —— 不套徽标、没有底/边框/内边距，
			 *  不写状态词、进度与排队标记。宽屏独立列取 1.35em（复用 `rowMeta` 的 12px 基准，与执行者格等人图标同重），
			 *  窄屏内联进标题行尾取 1.1em（随标题字号走）。识别属性在外层状态格保留。 */
			const renderStatusCell = (row, { inline = false, queued = false } = {}) => {
				const kind = statusCellKindOf(row);
				// 内联时没有状态的行（收件箱 / 未识别口径）整块不画：空 chip 仍带着左右内边距，
				// 会把标题的可用宽度吃掉 20 多像素 —— 窄屏每一像素都要用在标题上。
				if (inline && kind === "none") return null;
				const tone = statusToneOf(row.status);
				const progress = kind === "progress" ? progressOf(row, visibleKidsOf(row.id)) : null;
				const compactQueued = inline && Number(listWidth) > 0 && Number(listWidth) <= LIST_INLINE_QUEUED_COMPACT_MAX_PX;
				const inlineFullLabel = inline && inlineFullLabelOf(listWidth);
				const queuedMark = queued ? h("span", { key: "q", style: { marginLeft: compactQueued ? "2px" : "4px", color: QUEUED_TONE.fg }, "data-moss-queued-mark": true }, compactQueued ? QUEUED_TONE.mark : `${QUEUED_TONE.mark} ${QUEUED_TONE.label}`) : null;
				// m0.99.1：状态列不再画 reason ⓘ（用户：在状态里不太有意义）；reason 改挂 title，信息不丢。
				const reasonMark = null;
				const progressTitle = progress
					? `子项进度 ${progress.done}/${progress.total}${progress.open > 0 ? `（${progress.open} 未收口）` : ""}`
					: undefined;
				const fullStatusWord = kind === "status" || kind === "progress" ? statusWordOf(row, flows) : null;
				const queuedLabel = queued ? `${QUEUED_TONE.mark} ${QUEUED_TONE.label}` : null;
				const statusAttrs = {
					"data-moss-row-status": String(row.status ?? "todo"),
					"data-moss-status": normalizedStatusOf(row.status),
					"data-moss-block": isBlockedNode(row) ? "true" : "false",
					"data-moss-status-inline": inline ? "true" : undefined,
					"data-moss-row-status-blank": kind === "status" ? undefined : "true"
				};
				// 受阻行：状态格只显示这一枚图标（同一份 blockMarkOf 判据与语义；收件箱的守卫在 blockMarkOf 里）。
				const blockedMark = blockMarkOf(row, {
					key: "bm",
					style: { color: BLOCK_TONE.fg, gap: "0" },
					iconStyle: { width: inline ? STATUS_INLINE_ICON_SIZE : STATUS_ICON_SIZE, height: inline ? STATUS_INLINE_ICON_SIZE : STATUS_ICON_SIZE }
				});
				if (blockedMark) {
					return h("span", {
						...statusAttrs,
						title: "受阻（需要人介入）",
						style: inline
							? { display: "inline-flex", alignItems: "center", justifyContent: "center", flex: "none", whiteSpace: "nowrap", color: BLOCK_TONE.fg }
							: { ...styles.rowMeta, display: "inline-flex", alignItems: "center", justifyContent: "center", justifySelf: columnJustifyOf("status"), color: BLOCK_TONE.fg, flexShrink: 0 }
					}, blockedMark);
				}
				return h("span", {
					...statusAttrs,
					"data-moss-row-progress": progress ? `${progress.done}/${progress.total}` : undefined,
					"aria-label": inline && kind === "status" ? [fullStatusWord, queuedLabel].filter(Boolean).join(" ") : inline && kind === "progress" ? [fullStatusWord, progressTitle, queuedLabel].filter(Boolean).join(" ") : undefined,
					title: inline && kind === "status" ? ([fullStatusWord, queuedLabel, row.reason].filter(Boolean).join(" / ") || undefined) : inline && kind === "progress" ? ([fullStatusWord, progressTitle, queuedLabel, row.reason].filter(Boolean).join(" / ") || undefined) : ([progressTitle, row.reason].filter(Boolean).join(" / ") || undefined),
					style: {
						...styles.badge,
						// 同一列两种画法（m0.165）：**容器**透明底 + 同色描边，其余一律实色底。
						// 判据用 `isContainerNode`（有子节点即容器），与 `statusCellKindOf`、抽屉里的分组判据同一口径；
						// 不再按 id 的层级段数判 —— 层级只说位置，不说这一行是不是分组。
						// 两种画法的边框盒单侧都是 3px / 12px（`2+1` 与 `3+0`），同列文字基线因此对齐。
						// 颜色只在这里取（`statusToneOf`）：描边版文字与描边同色，实色版文字压 `tone.bg`。
						...styles.statusTag,
						color: kind === "none" ? "transparent" : tone.fg,
						...(kind === "none" || isContainerNode(row)
							? { background: "transparent", border: kind === "none" ? "1px solid transparent" : `1px solid ${tone.fg}`, ...(inline ? { padding: "2px 4px" } : {}) }
							: { background: tone.bg, border: "0", padding: inline ? "3px 4px" : "3px 12px" }),
						// 内联：不参与截断（`flex: none`、不限宽），标题才是被省略的那一个。
						...(inline
							? { flex: "none", whiteSpace: "nowrap" }
							: { maxWidth: "100%", overflow: "hidden", minWidth: STATUS_BADGE_MIN_WIDTH, whiteSpace: "nowrap", flexShrink: 0, justifySelf: columnJustifyOf("status") })
					}
				},
					...(kind === "status"
						? [inline ? (inlineFullLabel ? fullStatusWord : statusTextOf(row)) : statusWordOf(row, flows), queuedMark, reasonMark]
						: kind === "progress"
							? [
								h("span", { key: "pg", style: { fontVariantNumeric: "tabular-nums" } }, `${inline ? (inlineFullLabel ? fullStatusWord : statusTextOf(row)) : statusTextOf(row)} · ${progress.done}/${progress.total}`),
								queuedMark,
								reasonMark
							]
							: []));
			};

			const renderExecutorInline = (row) => {
				const text = executorTextOf(row);
				const mark = userNeedMarkOf(row, { key: "un", style: { marginRight: text ? "3px" : undefined } });
				if (!text && !mark) return null;
				return h("span", {
					style: { ...styles.rowMeta, minWidth: 0, display: "inline-flex", alignItems: "center", justifyContent: "flex-end", textAlign: "right", flex: "0 0 auto", whiteSpace: "nowrap", overflow: "visible", textOverflow: "clip" },
					"data-moss-row-executor": text,
					title: text ? `执行者：${text}` : undefined
				},
					mark,
					text ? h("span", { key: "t", style: { minWidth: 0, whiteSpace: "nowrap" } }, text) : null);
			};

			const activityOptionsCounted = ACTIVITY_FILTER_OPTIONS.map((option) => ({ ...option, count: nodes.filter(option.match).length }));
			const visibleFilters = mobilePhone ? counted.filter((item) => item.id !== "all") : counted;
			const activitySelectedIds = normalizeActivityFilters(activitySelection);
			const activitySingleTone = activitySelectedIds.length === 1 ? activityToneOf(activitySelectedIds[0]) : null;
			const activitySolidSelected = current.id === "active";
			const activityInverseToneFgOf = (tone) => `color-mix(in srgb, ${tone.accent} 45%, ${color.bg})`;
			const activityMainLabelNode = activitySelectedIds.length === 0
				? h("span", { style: styles.activityMainLabel, "data-moss-activity-main-label": true, "data-moss-activity-main-selected": "none" }, "活动")
				: h(
					"span",
					{ style: styles.activityMainLabel, "data-moss-activity-main-label": true, "data-moss-activity-main-selected": activitySelectedIds.length === 1 ? "single" : "multi" },
					h("span", { style: { color: activitySolidSelected ? color.bg : color.primary }, "data-moss-activity-main-prefix": true }, "活动·"),
					...activitySelectedIds.flatMap((id, index) => {
						const option = ACTIVITY_FILTER_OPTIONS.find((item) => item.id === id);
						const tone = activityToneOf(id);
						const parts = [];
						if (index > 0) parts.push(" ");
						parts.push(h("span", { key: id, style: { color: activitySolidSelected ? (tone ? activityInverseToneFgOf(tone) : color.bg) : (tone?.fg ?? color.secondary) }, "data-moss-activity-selected-label": id, "data-moss-activity-tone": tone?.key ?? null, "data-moss-activity-color": tone?.color ?? null, "data-moss-activity-color-mode": activitySolidSelected ? "inverse" : "tone" }, option?.label ?? id));
						return parts;
					})
				);
			const activityCountStyle = activitySolidSelected ? { ...styles.activityCount, color: color.bg } : activitySingleTone ? { ...styles.activityCount, color: activitySingleTone.fg } : styles.activityCount;
			const activityCount = counted.find((item) => item.id === "active")?.count ?? 0;
			const activityMenuOpen = activityOpen && current.id === "active";
			const onActivityMainClick = () => {
				if (current.id === "active") return;
				setActivityOpen(false);
				setFilter("active");
			};
			const onActivityTriggerClick = () => {
				if (current.id !== "active") {
					placeActivityPopover();
					setFilter("active");
					setActivityOpen(true);
					return;
				}
				if (activityOpen) {
					setActivityOpen(false);
					return;
				}
				placeActivityPopover();
				setActivityOpen(true);
			};
			const toggleActivityOption = (optionId) => {
				setActivitySelection(toggleActivityFilter(activitySelection, optionId));
			};
			const clearEmptyFilter = () => {
				if (current.id === "active") setActivitySelection([]);
				else {
					setActivityOpen(false);
					setFilter(mobilePhone ? "active" : "all");
				}
			};
			const activityChevronGlyph = h("svg", { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true", focusable: "false" }, h("path", { d: "M2.5 4.25 6 7.75 9.5 4.25", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" }));
			const toolbarIconOf = (kind) => {
				const paths = {
					flat: ["M2.5 4.5h1", "M5.5 4.5h8", "M2.5 8h1", "M5.5 8h8", "M2.5 11.5h1", "M5.5 11.5h8"],
					tree: ["M6.5 2.5h3v3h-3z", "M2.5 10.5h3v3h-3z", "M10.5 10.5h3v3h-3z", "M8 5.5v2.5", "M4 8h8", "M4 8v2.5", "M12 8v2.5"],
					expand: ["M4 4.5l4 4 4-4", "M4 8.5l4 4 4-4"],
					collapse: ["M4 11.5l4-4 4 4", "M4 7.5l4-4 4 4"]
				};
				return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", "data-moss-tool-icon": kind }, (paths[kind] ?? []).map((d, index) => h("path", { key: index, d })));
			};
			const hasRows = rows.length > 0;
			const viewGroup = hasRows ? h(
				"div",
				{ role: "group", "aria-label": "列表视图", style: styles.listToolGroup, "data-moss-view-group": true },
				h("button", { type: "button", "data-moss-view": "flat", "aria-pressed": view !== "tree", "aria-label": "平铺", title: "平铺", style: view !== "tree" ? styles.listToolButtonActive : styles.listToolButton, onClick: () => onViewChange?.("flat") }, toolbarIconOf("flat")),
				h("button", { type: "button", "data-moss-view": "tree", "aria-pressed": view === "tree", "aria-label": "树形", title: "树形", style: view === "tree" ? styles.listToolButtonActive : styles.listToolButton, onClick: () => onViewChange?.("tree") }, toolbarIconOf("tree"))
			) : null;
			const expandGroup = hasRows && tree ? h(
				"div",
				{ role: "group", "aria-label": "展开与折叠", style: styles.listToolGroup, "data-moss-tree-group": true },
				h("button", { type: "button", "data-moss-tree": "expand", "aria-label": "全部展开", title: "全部展开", style: styles.listToolButton, onClick: () => onExpandAll?.() }, toolbarIconOf("expand")),
				h("button", { type: "button", "data-moss-tree": "collapse", "aria-label": "全部折叠", title: "全部折叠", style: styles.listToolButton, onClick: () => onCollapseAll?.() }, toolbarIconOf("collapse"))
			) : null;
			const listHeaderStyle = mobilePhone
				? { ...styles.listHeader, justifyContent: "flex-end", alignItems: "center", flexWrap: "wrap", gap: "6px", columnGap: "6px", rowGap: "6px" }
					: { ...styles.listHeader, justifyContent: "space-between", alignItems: "center", flexWrap: compact || actionErrorText ? "wrap" : "nowrap" };
			const listToolbarStyle = mobilePhone ? { ...styles.listToolbar, flexWrap: "nowrap" } : styles.listToolbar;
			const filtersStyle = { ...(compact ? styles.filtersCompact : styles.filters), marginLeft: "auto", ...(mobilePhone ? { flexWrap: "nowrap", overflowX: "visible", gap: "6px" } : {}) };

			return h(
				"div",
				{ style: compact ? { ...styles.listSection, marginTop: mobilePhone ? "0px" : "8px" } : styles.listSection },
				nodes.length === 0 && !actionError ? null : h(
					"div",
					{ style: listHeaderStyle, "data-moss-list-header": true },
					actionError ? h("div", { style: { ...styles.listError, flexBasis: "100%" }, role: "alert", "data-moss-action-error": true, "data-moss-error-code": actionErrorCode || undefined }, actionErrorText) : null,
					hasRows ? h("div", { style: listToolbarStyle, "data-moss-list-toolbar": true, role: "toolbar", "aria-label": "任务列表视图与展开" }, viewGroup, expandGroup) : null,
					nodes.length === 0 ? null : h(
						"div",
						{ style: filtersStyle, "data-moss-filters": true },
						visibleFilters.map((item) =>
							item.id === "active"
								? h(
										"div",
										{ key: "active", ref: activityWrapRef, style: current.id === "active" ? { ...styles.activityWrap, ...styles.activityWrapActive } : styles.activityWrap, "data-moss-activity-wrap": true, "data-moss-activity-active": current.id === "active" ? "true" : "false" },
										h(
											"button",
											{
												type: "button",
												"data-moss-filter": "active",
												"data-moss-activity-main": true,
												"aria-pressed": current.id === "active",
												style: current.id === "active" ? { ...styles.activityMain, ...styles.activityMainActive } : styles.activityMain,
												onClick: onActivityMainClick
											},
											activityMainLabelNode,
											" ",
											h("span", { style: activityCountStyle, "data-moss-activity-count": "active", "data-moss-activity-count-mode": activitySolidSelected ? "inverse-neutral" : activitySingleTone ? "tone" : "neutral", "data-moss-activity-count-tone": activitySolidSelected ? null : activitySingleTone?.key ?? null }, String(activityCount))
										),
										h(
											"button",
											{
												type: "button",
												ref: activityTriggerRef,
												"data-moss-activity-trigger": true,
												"aria-label": activityMenuOpen ? "收起活动筛选" : "展开活动筛选",
												"aria-haspopup": "menu",
												"aria-expanded": activityMenuOpen,
												"aria-controls": "moss-activity-filter-menu",
												style: current.id === "active" ? { ...styles.activityCaret, borderLeft: `1px solid color-mix(in srgb, ${color.bg} 35%, transparent)` } : styles.activityCaret,
												onClick: onActivityTriggerClick
											},
											h("span", { "aria-hidden": "true", style: { ...styles.activityChevron, transform: activityMenuOpen ? "rotate(180deg)" : "none" } }, activityChevronGlyph)
										),
										activityMenuOpen
											? h(
													"div",
													{
														id: "moss-activity-filter-menu",
														role: "menu",
														"aria-label": "筛选活动状态",
														"data-moss-activity-menu": true,
														style: { ...styles.activityPopover, ...(activityPos ? { position: "fixed", left: activityPos.left, top: activityPos.top, width: activityPos.width, right: "auto" } : {}) }
													},
													activityOptionsCounted.map((option) => {
														const checked = activitySelection.includes(option.id);
														const tone = activityToneOf(option.id);
														return h(
															"button",
															{
																key: option.id,
																type: "button",
																role: "menuitemcheckbox",
																"aria-checked": checked,
																"data-moss-activity-option": option.id,
																"data-moss-activity-selected": checked ? "true" : "false",
																"data-moss-activity-tone": tone?.key ?? null,
																"data-moss-activity-color": tone?.color ?? null,
																style: checked ? { ...styles.activityOption, ...styles.activityOptionSelected, background: tone?.bg, border: `1px solid ${tone?.fg ?? color.border}` } : styles.activityOption,
																onClick: (event) => {
																	event?.stopPropagation?.();
																	toggleActivityOption(option.id);
																}
															},
															h("span", { "aria-hidden": "true", "data-moss-activity-check": option.id, style: { ...styles.activityCheck, border: `1px solid ${tone?.accent ?? color.edge}`, ...(checked ? { background: tone?.fg ?? color.primary, border: `1px solid ${tone?.fg ?? color.primary}`, color: color.bg } : { color: tone?.fg ?? color.secondary }) } }, checked ? "✓" : ""),
															h("span", { style: { ...styles.activityOptionLabel, color: tone?.fg ?? color.secondary } }, option.label),
															h("span", { "data-moss-activity-option-count": option.id, style: { ...styles.activityOptionCount, color: tone?.fg ?? color.secondary, fontWeight: checked ? 600 : 400 } }, String(option.count))
														);
													})
												)
											: null
									)
								: h(
										"button",
										{
											key: item.id,
											type: "button",
											"data-moss-filter": item.id,
											"aria-pressed": item.id === current.id,
											style: item.id === current.id ? { ...styles.filter, ...styles.filterActive } : styles.filter,
											onClick: () => {
												setActivityOpen(false);
												setFilter(item.id);
											}
										},
										`${item.label} ${item.count}`
									)
						)
					)
				),
				Array.isArray(delayWarnings) && delayWarnings.length > 0 ? h(
					"div",
					{ role: "status", "data-moss-delay-warning": true, style: styles.delayWarning },
					h("div", { style: styles.delayWarningTitle, "data-moss-delay-warning-title": true }, `${delayWarnings.length} 个延迟任务的定时提醒未生效，到点不会自动回来处理`),
					delayWarnings.map((item) => h("div", { key: `${item.code}:${item.nodeId ?? ""}`, "data-moss-delay-warning-item": item.nodeId ?? "", "data-moss-delay-warning-code": item.code, style: styles.delayWarningItem }, delayWarningTextOf(item)))
				) : null,
				h(
					"div",
					{ style: styles.listScroll, "data-moss-list-scroll": true, onScroll: () => { if (menu) setMenu(null); if (activityOpen) setActivityOpen(false); } },
					rows.length === 0
						? nodes.length === 0
							? h(EmptyState, { message: "还没有任务", hint: "在团队模式会话里对 leader 说明要做什么；leader 建好任务后会出现在这里。" })
							: h(EmptyState, { message: "当前筛选下没有任务", hint: "切换或清除筛选可以看到其它任务。", onClear: clearEmptyFilter })
						: h(
								"div",
								{ style: styles.table, "data-moss-list-table": true },
								h(
									"div",
									{ style: { ...styles.headRow, gridTemplateColumns: listTemplate }, "data-moss-list-section": listSection, "data-moss-list-columns": listColumns.map((column) => column.key).join(",") },
									listColumns.map((column) => h("span", { key: column.key, "data-moss-head-column": column.key, style: { justifySelf: columnJustifyOf(column.key) } }, column.label))
								),
								rows.map((row) => {
									const rowStatus3 = normalizedStatusOf(row.status);
									const rowQueued = isQueuedNode(row, (id) => (dependencies?.byId ?? {})[id] ?? null);
									// 标题列的类型段（m0.96）：显示名走 `kindLabelOf`，未知 kind 原样显示（不吞成「任务」）。
									const kindText = kindLabelOf(row.kind, kindLabelTable);
									// 触发面：宽档只标题列；窄档（容器 < 560）整行（触控取舍，见 rowHandlersOf 注释）
									const rowHandlers = rowHandlersOf({ mode: rowTriggerMode, id: row.id, onSelect });
									const canToggle = (childrenOf.get(row.id) ?? []).some((child) => keep.has(child.id) && child.removed !== true);
									const ancestorOnly = current.id !== "all" && !matchIds.has(row.id);
									const treeIndent = Math.max(0, row.depth ?? 0) * 10;
									return h(
										"div",
										{
											key: row.id,
											style: { ...styles.row, gridTemplateColumns: listTemplate, opacity: row.removed === true ? 0.6 : (ancestorOnly ? 0.55 : 1), background: selectedId === row.id ? color.soft : undefined },
											"data-moss-task-row": row.id,
											"data-moss-row-section": listSection,
											"data-moss-removed-row": row.removed === true ? "true" : undefined,
											"data-moss-removed-at": row.removed === true ? (row.removedAt ?? "") : undefined,
											"data-moss-removed-reason": row.removed === true ? (row.removedReason ?? "") : undefined,
											"data-moss-row-selected": selectedId === row.id ? "true" : undefined,
											"data-moss-row-trigger": rowHandlers.mode,
											"data-task-id": row.id,
											"data-moss-tree-row": tree ? "true" : undefined,
											"data-moss-depth": row.depth,
											"data-moss-archive-root": row.archiveRoot ? "true" : undefined,
											"data-moss-ancestor": ancestorOnly ? "true" : undefined,
											onDragOver: (e) => e.preventDefault(),
											onDrop: (e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (id && id !== row.id) onAction({ type: "move", id, beforeId: row.id }); }
										},
										h(
											"span",
											// 层级缩进收在 ID 单元格里（不是整行）：压在行上会把标题 / 状态 / 执行者一起推右，
											// 深度吃掉的是全表宽度。箭头与 ID 文本同在单元格内，跟着一起内缩。
											{ style: { ...styles.rowId, cursor: "move", paddingLeft: tree ? `${treeIndent}px` : 0 }, draggable: true, onDragStart: (e) => { e.stopPropagation(); e.dataTransfer.setData("text/plain", row.id ?? ""); } },
											tree && canToggle
												? h(
														"button",
														{
															type: "button",
															className: "moss-tree-toggle",
															"data-moss-toggle": row.id,
															"aria-expanded": !collapsed.has(row.id),
															"aria-label": `${collapsed.has(row.id) ? "展开" : "折叠"} ${row.id ?? ""}`,
															style: styles.treeToggle,
															onClick: (event) => { event.stopPropagation(); onToggle(row.id); }
														},
														h(
															"span",
															{ style: styles.treeIconBox, "data-moss-icon": row.id },
															h(Chevron, { id: row.id, expanded: !collapsed.has(row.id) })
														)
													)
												: tree
													? h("span", { style: styles.treeLeafSlot })
													: null,
											row.archiveRoot ? h("span", { style: styles.archiveTag }, "归档根") : null,
											// 完整 id 进 title：列被压缩后靠省略号收口，悬停能看全（m0.63.389）。
											h("span", { style: styles.rowIdText, title: row.id ?? undefined }, row.id ?? ""),
										),
										// m0.63.182：标题与 brief 必须在**同一个单元格**里（竖排），否则 brief 会被 grid 当成第 8 个 item，
										// 把「状态 / 权重 / 执行者」整体推一格 —— 那是错位，不是样式没生效。
										// 窄屏（容器 < 1000）：标题行改成「标题 + 状态徽标」并用 space-between 把徽标顶到行尾，
										// 所以徽标始终贴着标题列右缘；标题文字先被省略号收口，徽标完整。
										(() => {
											const flowMark = flowMarkOf(row, flows, { key: "fl" });
											const titleSpan = h(
											"span",
											{
												className: "moss-row-title",
																style: statusPlacement === "inline" ? { ...styles.rowTitleClickable, flex: "1 1 auto", gap: "2px", ...(flowMark ? { paddingRight: "6px" } : {}) } : styles.rowTitleClickable
											},
											// 标题文字**单独包一层 span**：图标与文字是两个元素、按 flex 居中 + gap 隔开，
											// 省略号只作用在文字上（裸文本会被 flex 行当匿名盒，和图标一起挤、还对齐不准）。
											// 受阻标记不在标题列：它画在状态格（宽屏独立列 / 窄屏内联），见 `renderStatusCell`。
											// 收件箱标记（m0.63.415）：信封，在标题前（延迟标记同样在标题前）。
											// 收件箱行没有状态、没有执行者，靠这个图标与留空的状态列认出「这一行只做归类收件」。
											...[mailboxMarkOf(row, { key: "df" })].filter(Boolean),
											// 延迟标记（m0.63.402）：沙漏 + 剩余简写，与信箱标记并列在标题前。
											...[delayMarkOf(row)].filter(Boolean),
											// m34.5.2：作废标记属于标题（与「归档根」同一种小标签）。理由与时刻进 title，
											// 行宽紧张时不额外占位；要看完整来龙去脉点开详情（时间线里有那条 removed 事件）。
											...(row.removed === true ? [h("span", { key: "rm", style: styles.removedTag, "data-moss-removed-mark": "true", title: `${row.removedReason ? `作废理由：${row.removedReason}` : "已作废"}${row.removedAt ? ` · ${formatTime(row.removedAt)}` : ""}` }, "已作废")] : []),
											// 权重（m0.63.389）：从独立列挪进标题，`W3·标题` 形式（权重在左，`W` 大写，`·` 与前后都不留空格）。
											// **不参与省略**：它在标题文字之外、`flex: none`，标题被省略号收口时 `W3·` 始终完整可见 ——
											// 判断轻重全靠它，跟着标题一起被截掉就等于没了。弱一档：caption 色 + 小字号 + 等宽数字（W1/W5 对齐）。
											...(row.weight === null || row.weight === undefined
												? []
												: [h("span", { key: "w", "data-moss-row-weight": `W${row.weight}`, style: { ...styles.rowMeta, color: color.caption, flex: "none", fontVariantNumeric: "tabular-nums" } }, `W${row.weight}·`)]),
											// 类型段（m0.96）：`W4·任务·标题`。标题列说「这是什么」，状态列说「走到哪了」——
											// 阶段名已经在状态列（`开发 · 进行中`），这里再写一遍是重复。
											// kind 恒有值（不认识的取值由 `kindLabelOf` 原样显示），所以没有「有没有这一段」的分支。
											// 样式与 `W4·` 同档（复用 rowMeta），`flex: none` ⇒ 标题被省略号收口时它不被吃掉。
											h("span", { key: "kd", "data-moss-row-kind-label": kindText, style: { ...styles.rowMeta, color: color.caption, flex: "none" } }, `${kindText}·`),
											h("span", { key: "t", ...rowHandlers.title, "data-moss-row-title-text": true, title: `${row.weight === null || row.weight === undefined ? "" : `W${row.weight}·`}${kindText}·${row.title ?? ""}`, style: { ...styles.rowTitleText, cursor: "pointer" } }, row.title ?? ""),
											// 阶段流 info（m0.96）：标题之后，悬停/聚焦弹出完整阶段序列 + 当前位置。
											// 取不到 flow / stage 的存量行不画（`flowMarkOf` 返回 null）。
											...[flowMark].filter(Boolean),
											);
											const inlineStatus = statusPlacement === "inline" ? renderStatusCell(row, { inline: true, queued: rowQueued }) : null;
											const inlineExecutor = statusPlacement === "inline" ? renderExecutorInline(row) : null;
											const inlineSuffixParts = [inlineStatus, inlineExecutor].filter(Boolean);
											return h(
												"div",
												{ style: styles.rowTitleCell, "data-moss-row-title-cell": true },
												statusPlacement === "inline"
													? h("div", { style: tightTitleGaps ? { ...styles.rowTitleLine, gap: "2px" } : styles.rowTitleLine, "data-moss-row-title-line": true }, titleSpan, inlineSuffixParts.length ? h("span", { style: tightTitleGaps ? { ...styles.rowSuffix, gap: "2px" } : styles.rowSuffix, "data-moss-row-suffix": true }, ...inlineSuffixParts) : null)
													: titleSpan,
												// m0.60.44：brief 显示在标题下（纯文本，不走 Markdown）；无 brief 时不渲染、不留空槽
												...(typeof row.brief === "string" && row.brief
													? [h("span", { key: "brief", title: row.brief, "data-moss-row-brief": true, style: styles.rowBrief }, row.brief)]
													: []),
											);
										})(),
										// 状态列：宽屏占独立网格位；窄屏已经把徽标并进标题行（这里不再占位，也不留空轨道）。
										statusPlacement === "inline" ? null : renderStatusCell(row, { inline: false, queued: rowQueued }),
										// 执行者列（m0.63.282）：空 = 此刻不等人。不回落到 `agent` ——
										// todo 态的历史残留值不该被这一列带出来（有执行者的行才是「有人正在做」的行）。
										// m0.63.389：只在活动视图的列集合里存在；已归档视图不渲染它（也不留空槽）。
										// m0.105：「需要用户处理」的人形跟着槽位搬到这一格（判据 `executor.who === "user"`），
										// 与文字同处一格、右对齐；人形 `flex: none`，文字被省略号收口时图标不被吃掉。
										hasListColumn("executor") ? (() => {
											const text = executorTextOf(row);
											const mark = userNeedMarkOf(row, { key: "un", style: { marginRight: text ? "3px" : undefined } });
											return h("span", { style: { ...styles.rowMeta, minWidth: 0, display: "inline-flex", alignItems: "center", justifyContent: "flex-end", justifySelf: columnJustifyOf("executor"), textAlign: "right" }, "data-moss-row-executor": text, title: text ? `执行者：${text}` : undefined },
												mark,
												text ? h("span", { key: "t", style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } }, text) : null);
										})() : null,
										h(
											"span",
											{ style: styles.rowOps },
											h("button", {
												type: "button",
												"data-moss-menu-trigger": row.id,
												"aria-label": "任务操作",
												"aria-haspopup": "menu",
												"aria-expanded": menu?.id === row.id,
												"data-moss-open": menu?.id === row.id ? "true" : undefined,
												style: styles.rowAction,
												onClick: (event) => {
													event.stopPropagation();
												menuTriggerRef.current = event.currentTarget;
												if (menu?.id === row.id) { setMenu(null); return; }
												const rect = event.currentTarget.getBoundingClientRect();
												const panelEl = event.currentTarget.closest?.("[data-moss-panel]") ?? (typeof document === "undefined" ? null : document.querySelector("[data-moss-panel]"));
												const panel = panelEl?.getBoundingClientRect?.() ?? { left: 0, top: 0, width: (typeof window !== "undefined" && window.innerWidth) || 1024, height: (typeof window !== "undefined" && window.innerHeight) || 768 };
												const anchor = { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
												const placement = menuPlacementOf({ anchor, panel });
												setMenu({ id: row.id, row, anchor, panelEl, left: placement.left, top: placement.top, width: placement.width, maxHeight: placement.maxHeight, placement: placement.placement, measured: false });
												}
											}, h("span", { style: { fontSize: FONT_SIZE.base16, lineHeight: LINE_HEIGHT.caption16 } }, "⋯"))
										)
									);
								})
							)
				),
				menu ? h(PanelLayer, null, h(
					"div",
					{ role: "menu", "data-moss-menu": menu.id, ref: (node) => { menuRef.current = node; if (node && menu) { const next = repositionMenu(menu); if (next !== menu) setMenu(next); if (menu.measured !== true) { try { const initialFocus = node.querySelector('[data-moss-remove], [role="menuitem"][autofocus]'); if (initialFocus && document.activeElement !== initialFocus) initialFocus.focus?.({ preventScroll: true }); } catch {} } } }, tabIndex: -1, "data-moss-menu-placement": menu.placement ?? "below", style: { ...styles.menu, left: `${menu.left}px`, top: `${menu.top}px`, width: `${menu.width ?? 190}px`, minWidth: 0, maxWidth: `${menu.width ?? 190}px`, maxHeight: `${menu.maxHeight ?? 100}px`, overflowY: "auto", boxSizing: "border-box", visibility: menu.measured === false ? "hidden" : "visible" }, onKeyDown: (event) => {
						if (event.key === "Escape") { const trigger = menuTriggerRef.current; setMenu(null); restoreMenuTriggerFocus(trigger); return; }
						const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])')];
						const at = items.indexOf(document.activeElement);
						if (event.key === "ArrowDown") { event.preventDefault(); items[(at + 1 + items.length) % items.length]?.focus(); }
						if (event.key === "ArrowUp") { event.preventDefault(); items[(at - 1 + items.length) % items.length]?.focus(); }
					} },
					// 三个动作的标签只写动作名：能不能做不在菜单上表达 —— 点下去，可做的进原流程，
					// 不能做的弹一个框讲清「为什么不能」与「下一步怎么办」。菜单里灰掉一项只会让人来问为什么。
					(() => {
						const activeRow = menu.row && menu.row.section !== "archived" && menu.row.removed !== true;
						if (!activeRow || typeof onDiscussionAction !== "function") return null;
						const availability = discussionActionAvailabilityOf(menu.row);
						const busyKeyOf = (action) => `${action}:${menu.id}`;
						const items = [];
						if (availability.discussion) items.push(h("button", {
								key: "discuss",
								role: "menuitem",
								tabIndex: 0,
								title: `请 leader 就 ${menu.id}（含全部子孙）准备讨论`,
								"data-moss-discuss": menu.id,
								disabled: discussionBusy?.[busyKeyOf("discussion")] === true || undefined,
								"aria-disabled": discussionBusy?.[busyKeyOf("discussion")] === true ? "true" : undefined,
								style: styles.menuItem,
								onClick: (event) => {
									event.stopPropagation?.();
									const trigger = menuTriggerRef.current;
									setMenu(null);
									restoreMenuTriggerFocus(trigger);
									onDiscussionAction("discussion", menu.row);
								}
							}, discussionBusy?.[busyKeyOf("discussion")] === true ? "发送中…" : "讨论"));
						if (availability.review) items.push(h("button", {
								key: "review",
								role: "menuitem",
								tabIndex: 0,
								title: `请 leader 就 ${menu.id}（含全部子孙）准备复核`,
								"data-moss-review": menu.id,
								disabled: discussionBusy?.[busyKeyOf("review")] === true || undefined,
								"aria-disabled": discussionBusy?.[busyKeyOf("review")] === true ? "true" : undefined,
								style: styles.menuItem,
								onClick: (event) => {
									event.stopPropagation?.();
									const trigger = menuTriggerRef.current;
									setMenu(null);
									restoreMenuTriggerFocus(trigger);
									onDiscussionAction("review", menu.row);
								}
							}, discussionBusy?.[busyKeyOf("review")] === true ? "发送中…" : "复核"));
						return items;
					})(),
					(() => {
						const row = menu.row;
						if (!row || row.section === "archived" || row.removed === true) return null;
						if (row.flow !== "scenario" || row.stage !== "delivery" || row.status === "completed") return null;
						const plan = completePlanOf(row);
						return h("button", {
							role: "menuitem",
							tabIndex: 0,
							title: `完成 ${menu.id}：交付阶段由你确认完成（可填交付说明）`,
							"data-moss-complete": menu.id,
							style: { ...styles.menuItem, fontWeight: 600 },
							onClick: (event) => {
								event.stopPropagation?.();
								setMenu(null);
								setLocalError(null);
								if (!plan.ok) { setModal({ mode: "explain", id: menu.id, action: "完成", reason: plan.reason, next: plan.next }); return; }
								setModal({ mode: "complete", id: menu.id, title: row.title ?? "", note: "", rev: row.rev, unclosedCount: Number(row.openChildCount ?? 0), submitting: false });
							}
						}, "完成");
					})(),
					(() => {
						const plan = archivePlanOf(menu.row);
						return h("button", {
							role: "menuitem",
							tabIndex: 0,
							title: `归档 ${menu.id}：整棵 L1 树（含全部子节点）`,
							"data-moss-archive": menu.id,
							style: styles.menuItem,
							onClick: () => {
								setMenu(null);
								setLocalError(null);
								if (!plan.ok) { setModal({ mode: "explain", id: menu.id, action: "归档", reason: plan.reason, next: plan.next }); return; }
								setModal({ mode: "archive", id: menu.id, reason: "" });
							}
						}, "归档");
					})(),
					(() => {
						const plan = blockPlanOf(menu.row);
						return h("button", {
							role: "menuitem",
							tabIndex: 0,
							title: `挂起 ${menu.id}：置为受阻、等用户拍板（理由必填）`,
							"data-moss-suspend": menu.id,
							style: styles.menuItem,
							onClick: () => {
								setMenu(null);
								setLocalError(null);
								if (!plan.ok) { setModal({ mode: "explain", id: menu.id, action: "挂起", reason: plan.reason, next: plan.next }); return; }
								setModal({ mode: "block", id: menu.id, reason: "" });
							}
						}, "挂起");
					})(),
					// 删除是破坏性动作：确认框里带 id 与标题，防误删相邻行。
					(() => {
						const plan = removePlanOf(menu.row);
						return h("button", {
							role: "menuitem",
							tabIndex: 0,
							autoFocus: true,
							title: `删除 ${menu.id}（软删：从列表与计数里消失，板文件里仍留墓碑）`,
							"data-moss-remove": menu.id,
							style: { ...styles.menuItem, ...styles.menuItemDanger },
							onClick: () => {
								setMenu(null);
								setLocalError(null);
								if (!plan.ok) { setModal({ mode: "explain", id: menu.id, action: "删除", reason: plan.reason, next: plan.next }); return; }
								setModal({ mode: "remove", id: menu.id, title: menu.row.title ?? "" });
							}
						}, "删除");
					})()
				)) : null,
				modal && ["archive", "remove", "block", "explain", "complete"].includes(modal.mode) ? h(PanelLayer, null, h(
					"div",
					{ role: "dialog", "aria-modal": "true", "data-moss-modal": modal.mode, "data-moss-modal-id": modal.id ?? null, style: styles.modalOverlay, onClick: (e) => { if (e.target === e.currentTarget) setModal(null); } },
					h("div", { style: styles.modal, onKeyDown: (e) => { if (e.key === "Escape") setModal(null); } },
						modal.mode === "complete" ? [
							h("h3", { key: "t", style: styles.modalTitle, "data-moss-modal-complete-title": modal.id }, `完成交付 ${modal.id}`),
							h("div", { key: "n", "data-moss-modal-complete-task": true, style: styles.kvValue }, String(modal.title ?? "").trim() || "（无标题）"),
							Number(modal.unclosedCount ?? 0) > 0 ? h("div", { key: "c", style: styles.hint, "data-moss-modal-complete-children": true }, `还有 ${Number(modal.unclosedCount)} 个子项未完成（不阻断完成）`) : null,
							h("label", { key: "r", style: styles.modalLabel },
								"交付说明（可选）",
								h("textarea", {
									autoFocus: true,
									rows: 3,
									placeholder: "例如：已核对交付物，可以收口",
									value: modal.note ?? "",
									"data-moss-modal-complete-note": true,
									style: styles.modalTextarea,
									disabled: modal.submitting === true || undefined,
									onChange: (e) => setModal({ ...modal, note: e.target.value }),
								})
							),
							localError || actionErrorText ? h("div", { key: "e", role: "alert", style: styles.listError, "data-moss-modal-complete-error": true }, localError || actionErrorText) : null,
							h("div", { key: "a", style: styles.modalActions },
								h("button", { type: "button", style: styles.button, disabled: modal.submitting === true || undefined, onClick: () => setModal(null) }, "取消"),
								h("button", { type: "button", "data-moss-modal-complete-confirm": true, style: styles.actionPrimary, disabled: modal.submitting === true || undefined, onClick: async () => {
									if (modal.submitting === true) return;
									const text = String(modal.note ?? "").trim();
									const payload = { type: "complete", id: modal.id, ...(text ? { comment: text } : {}), ...(Number.isInteger(modal.rev) && modal.rev >= 1 ? { expectedRev: modal.rev } : {}) };
									setLocalError(null);
									setModal({ ...modal, submitting: true });
									const ok = await onAction(payload);
									if (ok) setModal(null);
									else setModal((current) => current && current.mode === "complete" ? { ...current, submitting: false } : current);
								} }, modal.submitting === true ? "提交中…" : "确认完成")
							)
						] : modal.mode === "explain" ? [
							// 不能做的动作点下去也**要有个去处**：框里先说清为什么，再给下一步怎么办。只留一个关闭按钮 ——
							// 这不是个需要人决定的岔路口，别用两个按钮假装有选择。
							h("h3", { key: "t", style: styles.modalTitle, "data-moss-explain-title": true }, `不能${modal.action}`),
							h("div", { key: "r", "data-moss-modal-reason": true, style: styles.kvValue }, modal.reason ?? ""),
							h("div", { key: "n", "data-moss-modal-next": true, "data-moss-modal-note": true, style: styles.hint }, `下一步：${modal.next ?? ""}`),
							h("div", { key: "a", style: styles.modalActions },
								h("button", { type: "button", autoFocus: true, style: styles.button, "data-moss-modal-close": true, onClick: () => setModal(null) }, "知道了")
							)
						] : modal.mode === "archive" ? [
							h("h3", { key: "t", style: styles.modalTitle }, `归档 ${modal.id}（整棵 L1 树）`),
							h("label", { key: "r", style: styles.modalLabel },
								"归档理由（必填）",
								h("textarea", {
									autoFocus: true,
									rows: 3,
									placeholder: "例如：这条线已交付完结",
									value: modal.reason,
									"data-moss-modal-archive-reason": true,
									style: styles.modalTextarea,
									onChange: (e) => setModal({ ...modal, reason: e.target.value }),
								})
							),
							h("div", { key: "hint", style: styles.hint, "data-moss-modal-note": true }, "归档后不会在面板显示，也不支持恢复（归档=删除）。整棵树（含全部子节点与产物）会移出活跃板；理由会写进归档记录；机器文案不算理由，所以不提供默认值。"),
					localError || actionErrorText ? h("div", { key: "e", style: styles.listError, "data-moss-modal-error": true }, localError || actionErrorText) : null,
							h("div", { key: "a", style: styles.modalActions },
								h("button", { type: "button", style: styles.button, onClick: () => setModal(null) }, "取消"),
								h("button", { type: "button", style: styles.button, "data-moss-confirm": true, onClick: async () => {
									const plan = archiveRequestOf({ type: "archive", id: modal.id, reason: modal.reason });
									if (!plan.ok) { setLocalError(plan.error); return; }
									const ok = await onAction(plan.payload);
									if (ok) setModal(null);
								} }, "确认归档")
							)
						] : modal.mode === "block" ? [
							// 挂起 = 把这一行置为受阻、挂给用户本人（waitFor 由服务端按 blockedBy="manual" 派生为 ["user"]）。
							// 理由是人写的「在等什么」：占位符只讲写法，不当默认值提交。
							h("h3", { key: "t", style: styles.modalTitle }, `挂起 ${modal.id}`),
							h("label", { key: "r", style: styles.modalLabel },
								"挂起理由（必填）",
								h("textarea", {
									autoFocus: true,
									rows: 3,
									placeholder: "例如：等版号审批结果",
									value: modal.reason,
									"data-moss-modal-block-reason": true,
									style: styles.modalTextarea,
									onChange: (e) => setModal({ ...modal, reason: e.target.value }),
								})
							),
							h("div", { key: "hint", style: styles.hint, "data-moss-modal-note": true }, "置为受阻后这一行会回到待办，列表上出现受阻标记，详情时间线记一条「受阻」。要解除请打开详情页，那里要写清为什么可以继续。"),
					localError || actionErrorText ? h("div", { key: "e", style: styles.listError, "data-moss-modal-error": true }, localError || actionErrorText) : null,
							h("div", { key: "a", style: styles.modalActions },
								h("button", { type: "button", style: styles.button, onClick: () => setModal(null) }, "取消"),
								h("button", { type: "button", style: styles.button, "data-moss-confirm": true, onClick: async () => {
									const text = String(modal.reason ?? "").trim();
									if (!text) { setLocalError("挂起必须填写理由（说清在等用户拍板什么）"); return; }
									const ok = await onAction({ type: "set", id: modal.id, field: "block", value: true, blockReason: text });
									if (ok) setModal(null);
								} }, "确认挂起")
							)
						] : modal.mode === "remove" ? [
							// 二次确认（m34.5.11）：**带 id 与标题** —— 行菜单是列表里唯一的动作，
							// 误点相邻行是最可能的错法，确认框得让人一眼看出「删的是哪一个」。
							h("h3", { key: "t", style: styles.modalTitle }, `删除 ${modal.id}`),
							h("div", { key: "n", "data-moss-modal-remove-title": true, style: styles.kvValue }, String(modal.title ?? "").trim() || "（无标题）"),
							h("div", { key: "h", style: styles.hint, "data-moss-modal-note": true }, "软删：节点留在板上、列表与计数里不再出现，墓碑与这条删除记录都留在板文件里（工具可查）。不可撤销。"),
					localError || actionErrorText ? h("div", { key: "e", style: styles.listError, "data-moss-modal-error": true }, localError || actionErrorText) : null,
							h("div", { key: "a", style: styles.modalActions },
								h("button", { type: "button", autoFocus: true, style: styles.button, onClick: () => setModal(null) }, "取消"),
								h("button", { type: "button", "data-moss-confirm": true, style: styles.actionDanger, onClick: async () => { const ok = await onAction({ type: "remove", id: modal.id, confirm: true }); if (ok) setModal(null); } }, "删除")
							)
						] : null
					))
				) : null
			);
		}

		// m0.63.129：归档请求的唯一构造口 —— 理由必须是**用户填写的原文**。
		// 缺理由返回 {ok:false}，调用方据此**不发起请求**；绝不回落到机器文案（那等于绕过 S8 的「人写理由」）。
		function archiveRequestOf(action) {
			const id = String(action?.id ?? "").trim();
			const reason = String(action?.reason ?? "").trim();
			if (!id) return { ok: false, error: "缺少节点 id" };
			if (!reason) return { ok: false, error: "归档必须填写理由（为什么现在归档）" };
			return { ok: true, payload: { type: "archive", id, reason } };   // reason 逐字透传，不加前缀
		}

		/** 驳回原因的落盘格式（m0.63.239）：**追加**到节点说明末尾，原文逐字保留。
		 *  m0.63.243 起面板改发 `/tasks/reject`（原因由服务端落进 records 的 reject 记录），
		 *  这个拼接函数不再被 UI 使用 —— 保留导出是为了让「旧路径已不再被调用」这件事有个锚点，
		 *  由用例断言它在 client.js 里不再被引用（避免有人顺手接回去）。 */
		function rejectReasonAppendOf(before, text) {
			const head = String(before ?? "").trimEnd();
			const stamp = localDateStampOf();
			const line = `【驳回 · ${stamp}】${text}`;
			return head ? `${head}

${line}` : line;
		}

		/** 验收弹窗 → 要发的动作（纯函数，行内与详情页两个入口共用；不含 promise、不碰 state）。
		 *  · 验收：文本可空（空＝没意见），空串**不进 payload** → `POST /tasks/accept {id, comment?}`；
		 *  · 驳回：文本必填（调用方先把按钮置灰，这里再挡一道）→ `POST /tasks/reject {id, reason}`。
		 *    m0.63.243 起驳回是**独立动词**（与 accept 对称）：原因进 `records` 的 reject 记录，
		 *    不再由客户端拼进节点说明、也不再借 `/tasks/set` 改 status。 */
		function reviewActionOf(dialog, kind) {
			const id = String(dialog?.id ?? "").trim();
			if (!id) return { ok: false, error: "缺少节点 id" };
			const note = String(dialog?.note ?? "").trim();
			if (kind === "reject") {
				if (!note) return { ok: false, error: "驳回必须写原因" };
				return { ok: true, action: { type: "reject", id, reason: note } };
			}
			// 下一验收人（m34.5）：只在显式选了某一环时才进 payload；空值走默认链，与工具口径一致。
			const next = String(dialog?.next ?? "").trim();
			const nextPayload = next === "leader" || next === "member" || next === "user" || next === "end" ? { next } : {};
			return { ok: true, action: { type: "accept", id, ...(note ? { comment: note } : {}), ...nextPayload } };
		}

		/** 验收确认框（m0.63.239）：**一个输入框 + 两个按钮**，语义由按下的按钮决定。
		 *  用户明确否掉「两个文本域并排」那种上古交互：placehold 一句话把两种用途都说清，不再有两个小标题。
		 *  · 验收：文本可空；驳回：文本必填，空时按钮置灰（点了才报错更烦）；
		 *  · `intent` 决定默认焦点：从行菜单 / 签字 icon 进来是验收，从详情页「驳回」进来是驳回；
		 *  · Esc 关闭、Ctrl/Cmd+Enter 提交主操作（验收）；失败时调用方保留输入。 */
		function reviewDialogOf({ id, title, refs, note, intent = "accept", submitting = false, error = null, node = null, next = null, onNext = null, onNote, onAccept, onReject, onCancel }) {
			const text = String(note ?? "").trim();
			const busy = submitting === true;
			const rejectBlocked = busy || !text;
			const acceptFirst = intent !== "reject";
			return h("div", {
				role: "dialog",
				"aria-modal": "true",
				"data-moss-modal": "review",
				"data-moss-modal-id": id ?? null,
				"data-moss-review-intent": acceptFirst ? "accept" : "reject",
				style: styles.modalOverlay,
				onClick: (event) => { if (event.target === event.currentTarget) onCancel?.(); },
				onKeyDown: (event) => {
					if (event.key === "Escape") { event.preventDefault?.(); onCancel?.(); return; }
					// 这类弹窗的底线：Ctrl/Cmd+Enter 提交主操作（验收）。驳回不抢这个快捷键 —— 它是不可逆方向的。
					if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault?.(); if (!busy) onAccept?.(); }
				}
			},
				h("div", { style: styles.modal },
					h("h3", { style: styles.modalTitle }, `验收 ${id}`),
					h("div", { style: styles.kvValue, "data-moss-review-title": true }, title || "（无标题）"),
					h("div", { style: styles.kvKey, "data-moss-review-state": "pending" }, "当前：待验收（验收后置为已验收，驳回退回待办）"),
					(refs ?? []).length
						? h("div", { style: { ...styles.modalLabel, "data-moss-review-refs": refs.length } },
							"产物",
							h("div", { style: { display: "flex", flexDirection: "column", gap: "2px", color: color.primary } },
								refs.map((ref) => {
									// 弹窗只显示路径文本：进来的可能是字符串，也可能是详情接口的探测对象（m0.63.251）。
									const path = refPathOf(ref);
									return h("span", { key: path, "data-moss-review-ref": path, style: { fontSize: FONT_SIZE.xs11, overflowWrap: "anywhere" } }, path);
								})))
						: null,
					// 下一验收人（m34.5）：只对「验收」出现；驳回没有下一环的概念。
					// 空值 = 按默认链走（普通任务验收通过即结束），与工具侧的 `next` 缺省口径一致。
					acceptFirst
						? h("label", { style: styles.modalLabel, "data-moss-review-next-wrap": true },
							"下一验收人",
							h("select", {
								"data-moss-review-next": id,
								value: next ?? "",
								style: { ...styles.selectInput, marginTop: "4px" },
								onChange: (event) => onNext?.(event.target.value || null),
							},
								h("option", { value: "" }, "按默认链（验收通过即结束）"),
								nextReviewerOptionsOf(node).map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label))))
						: null,
					// 单框：placeholder 一条说清两种用途（不再有「验收评论（可选）」「驳回原因（必填）」两个小标题）。
					h("textarea", {
						rows: 3,
						"data-moss-review-note": true,
						value: note ?? "",
						style: { ...styles.reasonInput, fieldSizing: "content" },
						placeholder: "留空即通过（表示没意见）；驳回请写清差在哪、改到什么程度算过",
						onChange: (event) => onNote?.(event.target.value)
					}),
					error ? h("div", { style: styles.listError, "data-moss-modal-error": true, role: "alert" }, taskUserErrorTextOf(error, "", "operation")) : null,
					h("div", { style: styles.modalActions },
						h("button", { type: "button", "data-moss-review-cancel": true, style: styles.button, onClick: () => onCancel?.() }, "取消"),
						h("button", {
							type: "button",
							"data-moss-review-reject": id,
							autoFocus: !acceptFirst,
							disabled: rejectBlocked,
							"aria-disabled": rejectBlocked ? "true" : undefined,
							title: text ? "驳回：退回待办，原因记入 reject 记录" : "驳回必须写原因",
							style: rejectBlocked ? { ...styles.actionDanger, ...styles.menuItemDisabled } : styles.actionDanger,
							onClick: () => { if (rejectBlocked) return; onReject?.(); }
						}, busy ? "提交中…" : "驳回"),
						h("button", {
							type: "button",
							"data-moss-review-accept": id,
							autoFocus: acceptFirst,
							disabled: busy,
							"aria-disabled": busy ? "true" : undefined,
							style: busy ? { ...styles.actionPrimary, ...styles.menuItemDisabled } : styles.actionPrimary,
							onClick: () => { if (!busy) onAccept?.(); }
						}, busy ? "提交中…" : "验收")
					)
				)
			);
		}

		function defaultCollapsed(nodes) {
			const parents = new Set();
			for (const node of nodes) if (nodes.some((child) => child.parentId === node.id)) parents.add(node.id);
			return new Set(nodes.filter((node) => parents.has(node.id) && (node.depth ?? 0) >= 1).map((node) => node.id));
		}

		/** 「已完成」档的排序键（m0.63.244）：节点**自己**的时间，优先级 `completeTime` → `done` → `updateTime`。
		 *  三者都缺（或解析不出）⇒ `null`：它对子树 max 不贡献，单独排队时视作最旧。 */
		const SELF_TIME_KEYS = Object.freeze(["completeTime", "done", "updateTime"]);
		function selfTimeOf(node) {
			for (const key of SELF_TIME_KEYS) {
				const value = node?.[key];
				if (typeof value !== "string" || !value.trim()) continue;
				const ms = Date.parse(value.trim());
				if (Number.isFinite(ms)) return ms;
			}
			return null;
		}

		/** 有效时间 = **筛选后仍可见的**子树里最新的那个时间（自身 ∪ 全部可见后代）。
		 *  用户的要求是「自己的最近更新要在排序上导致父级排前面」——所以父级参与排序用的是这个，
		 *  而不是它自己那条记录的时间。
		 *  为什么要 `visibleIds`：父分组不能被「当前筛选根本看不到的子节点」顶上去 ——
		 *  父排到前面、点开却没有新完成的东西，正好违背这个功能的用途。
		 *  返回 `Map<id, number|null>`。 */
		function effectiveTimesOf(nodes, visibleIds = null) {
			const list = Array.isArray(nodes) ? nodes : [];
			const byId = new Map(list.map((node) => [node.id, node]));
			const visible = visibleIds instanceof Set ? visibleIds : null;
			const kids = new Map();
			for (const node of list) {
				const parent = node?.parentId ?? null;
				if (!parent || !byId.has(parent)) continue;     // 父不在集合里 ⇒ 按根处理
				if (!kids.has(parent)) kids.set(parent, []);
				kids.get(parent).push(node.id);
			}
			const total = new Map();
			const visit = (node) => {
				const id = node?.id;
				if (total.has(id)) return total.get(id);
				total.set(id, null);                            // 先占位：脏数据出现环时不至于栈溢出
				// 自身的时间只在「它自己可见」时贡献；不可见节点的后代仍照算（孙子可见也算数）
				let best = !visible || visible.has(id) ? selfTimeOf(node) : null;
				for (const childId of kids.get(id) ?? []) {
					const sub = visit(byId.get(childId));
					if (sub !== null && (best === null || sub > best)) best = sub;
				}
				total.set(id, best);
				return best;
			};
			for (const node of list) visit(node);
			return total;
		}

		/** 逐层倒序（m0.63.244）：**不改层级** —— 每个父内部按 effectiveTime 倒序排它的子，
		 *  父自己在父级里也按同一规则定位；输出的展平顺序仍是「父先子后」，只是同层换了位次。
		 *  `visibleIds` = 当前筛选命中的 id 集合（子树 max 只在这些后代上算，见 effectiveTimesOf）。
		 *  `effectiveTime` 相同 → 按 `id` 升序（连刷两次顺序不闪）。返回新数组，不改入参。 */
		function sortByEffectiveTime(nodes, visibleIds = null) {
			const list = Array.isArray(nodes) ? nodes : [];
			const eff = effectiveTimesOf(list, visibleIds);
			const ids = new Set(list.map((node) => node.id));
			const kids = new Map();
			const roots = [];
			for (const node of list) {
				const parent = node?.parentId ?? null;
				if (!parent || !ids.has(parent)) { roots.push(node); continue; }
				if (!kids.has(parent)) kids.set(parent, []);
				kids.get(parent).push(node);
			}
			const compare = (a, b) => {
				const ea = eff.get(a.id) ?? null;
				const eb = eff.get(b.id) ?? null;
				if (ea !== eb) {
					if (ea === null) return 1;                  // 没时间的排末尾
					if (eb === null) return -1;
					return eb - ea;                             // 倒序
				}
				const ia = String(a.id ?? "");
				const ib = String(b.id ?? "");
				return ia < ib ? -1 : ia > ib ? 1 : 0;
			};
			const out = [];
			const walk = (node) => {
				out.push(node);
				for (const kid of (kids.get(node.id) ?? []).slice().sort(compare)) walk(kid);
			};
			roots.slice().sort(compare).forEach(walk);
			return out;
		}

		function buildViewNodes(nodes, keep) {
			return nodes.map((node) => ({ ...node }));
		}

		const DISCUSSION_ENDPOINT = "/moss-team/discussion";
		const DISCUSSION_ANSWER_ENDPOINT = "/moss-team/discussion/answer";
		const DISCUSSION_SUBMIT_ENDPOINT = "/moss-team/discussion/submit";
		const DISCUSSION_REQUEST_ENDPOINT = "/moss-team/discussion/request";
		const DISCUSSION_ENTRY_TEXT = "讨论板";
		const DISCUSSION_SUBMIT_USER_TEXT = "已提交，leader 会读取讨论板结果并处理";
		const DISCUSSION_FIXED_RESULT_TEXT = "讨论板有新结果，请调用 dmt_discussion_read 读取当前讨论板与用户答案并处置对应工作项。";
		const DISCUSSION_SUBMISSION_NOTIFY_KEY = "__submission__";

		function discussionBadgeTextOf(pendingCount) {
			const value = Number(pendingCount);
			if (!Number.isFinite(value) || value <= 0) return null;
			const count = Math.floor(value);
			return count > 99 ? "99+" : String(count);
		}

		const DISCUSSION_ACTION_HINTS = Object.freeze({
			other: "其他：预设选项之外，可在补充说明中写明。",
			exclude: "剔除：去掉此项，不再纳入本次决策或讨论。",
			shelve: "搁置：暂不决定，保留待以后处理。",
			explain: "解释：我不理解，请 leader 解释。",
			neutral: "选择其他、剔除、搁置或解释，查看对应说明。"
		});

		function discussionOtherDescriptionOf(item) {
			const option = (Array.isArray(item?.options) ? item.options : []).find((entry) => entry?.id === "other");
			return typeof option?.description === "string" ? option.description.trim() : "";
		}

		function discussionActionHintOf(kind, otherDescription = "") {
			const key = kind === "other" || kind === "exclude" || kind === "shelve" || kind === "explain" ? kind : "neutral";
			const description = key === "other" && typeof otherDescription === "string" ? otherDescription.trim() : "";
			const text = description ? `其他：${description}` : DISCUSSION_ACTION_HINTS[key];
			return { kind: key, text, selected: key !== "neutral" };
		}

		function discussionLabelOfMode(mode) {
			return mode === "review" ? "复核" : "讨论";
		}

		function discussionItemProcessedOf(item) {
			const disposition = String(item?.disposition ?? item?.leaderDisposition ?? "open");
			const state = String(item?.displayState ?? "");
			return disposition === "resolved" || disposition === "removed" || state === "resolved" || state === "removed";
		}

		function discussionBoardViewOf(data) {
			const allItems = Array.isArray(data?.items) ? data.items : [];
			const historical = data?.isArchived === true || data?.includeArchived === true || (data?.readOnly === true && data?.expiredNow !== true);
			if (historical) {
				const progress = discussionProgressOf(data);
				return { items: allItems, progress, historical: true, pendingCount: progress.pending };
			}
			const items = allItems.filter((item) => !discussionItemProcessedOf(item));
			const stateOf = (item) => item?.displayState ?? (item?.answer ? (item.answer.kind === "exclude" ? "excluded" : item.answer.kind === "shelve" ? "shelved" : item.answer.kind === "explain" ? "explained" : "answered") : "pending");
			const pending = items.filter((item) => stateOf(item) === "pending").length;
			const total = items.length;
			const progress = {
				total,
				pending,
				decided: Math.max(0, total - pending),
				answered: items.filter((item) => stateOf(item) === "answered").length,
				excluded: items.filter((item) => stateOf(item) === "excluded").length,
				shelved: items.filter((item) => stateOf(item) === "shelved").length,
				explained: items.filter((item) => stateOf(item) === "explained").length,
				resolved: 0,
				removed: 0,
				awaitingLeader: items.filter((item) => ["open", "kept"].includes(String(item?.disposition ?? "open")) && item?.answer).length
			};
			return { items, progress, historical: false, pendingCount: pending };
		}

		function discussionProgressOf(data) {
			const items = Array.isArray(data?.items) ? data.items : [];
			const counts = data?.counts && typeof data.counts === "object" ? data.counts : null;
			const total = Number.isFinite(Number(counts?.total)) ? Number(counts.total) : items.length;
			const pending = Number.isFinite(Number(counts?.pending)) ? Number(counts.pending) : Number.isFinite(Number(data?.pendingCount)) ? Number(data.pendingCount) : items.filter((item) => (item?.displayState ?? "pending") === "pending").length;
			const answered = Number.isFinite(Number(counts?.answered)) ? Number(counts.answered) : items.filter((item) => item?.displayState === "answered").length;
			const excluded = Number.isFinite(Number(counts?.excluded)) ? Number(counts.excluded) : items.filter((item) => item?.displayState === "excluded").length;
			const shelved = Number.isFinite(Number(counts?.shelved)) ? Number(counts.shelved) : items.filter((item) => item?.displayState === "shelved").length;
			const explained = Number.isFinite(Number(counts?.explained)) ? Number(counts.explained) : items.filter((item) => item?.displayState === "explained").length;
			const resolved = Number.isFinite(Number(counts?.resolved)) ? Number(counts.resolved) : items.filter((item) => item?.displayState === "resolved").length;
			const removed = Number.isFinite(Number(counts?.removed)) ? Number(counts.removed) : items.filter((item) => item?.displayState === "removed").length;
			const decided = Math.max(0, total - pending);
			return { total, pending, decided, answered, excluded, shelved, explained, resolved, removed, awaitingLeader: Number.isFinite(Number(counts?.awaitingLeader)) ? Number(counts.awaitingLeader) : 0 };
		}

		function discussionOptionDecisionOf(option) {
			const decision = String(option?.decision ?? "neutral");
			return decision === "accept" || decision === "reject" ? decision : "neutral";
		}

		function discussionOptionDecisionLabelOf(decision) {
			return decision === "accept" ? "接受" : decision === "reject" ? "拒绝" : "中性";
		}

		function discussionDisplayStateLabelOf(state) {
			const key = String(state ?? "pending");
			if (key === "answered") return "已答";
			if (key === "excluded") return "已剔除";
			if (key === "shelved") return "已搁置";
			if (key === "explained") return "已解释";
			if (key === "resolved") return "已处理";
			if (key === "removed") return "已移除";
			return "待决定";
		}

		function discussionDraftFromAnswerOf(item, answerOverride = undefined) {
			const answer = answerOverride !== undefined ? answerOverride : item?.answer ?? null;
			const base = { kind: "choose", selected: [], note: "" };
			if (!answer || typeof answer !== "object") return base;
			const kind = answer.kind === "exclude" || answer.kind === "shelve" || answer.kind === "explain" ? answer.kind : "choose";
			const note = typeof answer.note === "string" ? answer.note : "";
			if (kind !== "choose") return { ...base, kind, note };
			let selected = Array.isArray(answer.selected) ? answer.selected.filter((value) => typeof value === "string") : [];
			const otherText = typeof answer.otherText === "string" ? answer.otherText : "";
			if (selected.length === 0 && otherText.trim() !== "" && item?.allowOther !== false) selected = ["other"];
			const optionIds = new Set((Array.isArray(item?.options) ? item.options : []).map((option) => option?.id));
			selected = selected.filter((id) => optionIds.has(id) || (id === "other" && item?.allowOther !== false));
			return { ...base, kind: "choose", selected: [...new Set(selected)], note };
		}

		function discussionDraftKeyOf(round, itemId) {
			return `${round === null || round === undefined ? 0 : round}:${itemId}`;
		}


		const DISCUSSION_DRAFT_STORAGE_PREFIX = "moss-discussion-draft:v1:";
		function discussionDraftStorageKeyOf(sessionId, round) {
			return `${DISCUSSION_DRAFT_STORAGE_PREFIX}${String(sessionId ?? "")}:${round === null || round === undefined ? 0 : round}`;
		}
		function discussionDraftSavedTextOf(atMs) {
			const date = new Date(Number(atMs));
			if (!Number.isFinite(date.getTime())) return "草稿已自动暂存（未提交）";
			const hh = String(date.getHours()).padStart(2, "0");
			const mm = String(date.getMinutes()).padStart(2, "0");
			return `草稿已自动暂存（未提交）· ${hh}:${mm}`;
		}
		function discussionStoredDraftsOf(sessionId, round) {
			try {
				if (typeof localStorage === "undefined" || !localStorage || typeof localStorage.getItem !== "function") return { available: false, savedAt: null, drafts: {} };
				const raw = localStorage.getItem(discussionDraftStorageKeyOf(sessionId, round));
				if (!raw) return { available: true, savedAt: null, drafts: {} };
				const parsed = JSON.parse(raw);
				if (!parsed || typeof parsed !== "object" || !parsed.drafts || typeof parsed.drafts !== "object") return { available: true, savedAt: null, drafts: {} };
				const drafts = {};
				for (const [key, value] of Object.entries(parsed.drafts)) if (value && typeof value === "object") drafts[key] = value;
				return { available: true, savedAt: Number.isFinite(Number(parsed.savedAt)) ? Number(parsed.savedAt) : null, drafts };
			} catch { return { available: false, savedAt: null, drafts: {} }; }
		}
		function discussionWriteStoredDraftsOf(sessionId, round, drafts, savedAt) {
			try {
				if (typeof localStorage === "undefined" || !localStorage || typeof localStorage.setItem !== "function") return false;
				const key = discussionDraftStorageKeyOf(sessionId, round);
				const entries = Object.entries(drafts ?? {});
				if (entries.length === 0) { if (typeof localStorage.removeItem === "function") localStorage.removeItem(key); return true; }
				localStorage.setItem(key, JSON.stringify({ savedAt, drafts }));
				return true;
			} catch { return false; }
		}
		function discussionRestorableDraftsOf({ items, readOnly, storedDrafts, round }) {
			if (readOnly === true) return {};
			const byKey = new Map();
			for (const item of Array.isArray(items) ? items : []) {
				if (!item?.id) continue;
				if (item.disposition === "removed" || item.displayState === "removed") continue;
				byKey.set(discussionDraftKeyOf(round, item.id), item);
			}
			const out = {};
			for (const [key, draft] of Object.entries(storedDrafts ?? {})) {
				const item = byKey.get(key);
				if (!item) continue;
				if (!discussionDraftDirtyOf(item, draft)) continue;
				out[key] = draft;
			}
			return out;
		}
		function discussionStoredDraftsSnapshotOf({ drafts, items, round }) {
			const out = {};
			for (const item of Array.isArray(items) ? items : []) {
				if (!item?.id) continue;
				if (item.disposition === "removed" || item.displayState === "removed") continue;
				const dkey = discussionDraftKeyOf(round, item.id);
				const draft = drafts?.[dkey];
				if (!draft) continue;
				if (!discussionDraftDirtyOf(item, draft)) continue;
				out[dkey] = draft;
			}
			return out;
		}

		function discussionSelectedOptionsOf(item, draft) {
			const raw = Array.isArray(draft?.selected) ? draft.selected.filter((value) => typeof value === "string") : [];
			const has = new Set(raw);
			const ordered = (Array.isArray(item?.options) ? item.options : []).map((option) => option?.id).filter((id) => typeof id === "string" && id !== "other" && has.has(id));
			if (has.has("other") && item?.allowOther !== false) ordered.push("other");
			return ordered;
		}

		function discussionDraftValidateOf(item, draft) {
			if (!item || typeof item !== "object") return { ok: false, error: "题目不存在" };
			const kind = draft?.kind === "exclude" || draft?.kind === "shelve" || draft?.kind === "explain" ? draft.kind : "choose";
			const note = String(draft?.note ?? "").trim();
			if (note.length > 500) return { ok: false, error: "补充说明最多 500 字" };
			if (kind !== "choose") return { ok: true };
			const selected = Array.isArray(draft?.selected) ? draft.selected.filter((value) => typeof value === "string") : [];
			const optionIds = new Set((Array.isArray(item.options) ? item.options : []).map((option) => option?.id));
			if (selected.some((id) => id === "other" && item.allowOther === false)) return { ok: false, error: "当前题目不允许选择「其他」" };
			if (selected.some((id) => id !== "other" && !optionIds.has(id))) return { ok: false, error: "所选选项已不在当前题目中，请刷新后重选" };
			const normalized = discussionSelectedOptionsOf(item, { ...draft, kind: "choose", selected });
			if (item.selection === "multi") return normalized.length >= 1 ? { ok: true } : { ok: false, error: "请至少选择一项" };
			if (normalized.length !== 1) return { ok: false, error: "请选择一个选项" };
			return { ok: true };
		}

		function discussionAnswerPayloadOf(draft, item = null) {
			const kind = draft?.kind === "exclude" || draft?.kind === "shelve" || draft?.kind === "explain" ? draft.kind : "choose";
			const noteText = String(draft?.note ?? "").trim();
			const note = noteText ? noteText : null;
			if (kind === "explain") return { kind: "explain", selected: [], otherText: null, note };
			if (kind !== "choose") return { kind, note };
			const selected = item ? discussionSelectedOptionsOf(item, { ...draft, kind: "choose" }) : [...new Set((Array.isArray(draft?.selected) ? draft.selected : []).filter((value) => typeof value === "string"))];
			return { kind: "choose", selected, note };
		}

		function discussionDraftSignatureOf(item, draft) {
			const answer = discussionAnswerPayloadOf(draft, item);
			if (answer.kind === "choose") return JSON.stringify({ kind: "choose", selected: Array.isArray(answer.selected) ? answer.selected : [], note: answer.note ?? null });
			if (answer.kind === "explain") return JSON.stringify({ kind: "explain", note: answer.note ?? null });
			return JSON.stringify({ kind: answer.kind, note: answer.note ?? null });
		}

		function discussionDraftDirtyOf(item, draft) {
			return discussionDraftSignatureOf(item, draft) !== discussionDraftSignatureOf(item, discussionDraftFromAnswerOf(item));
		}

		function discussionDraftAutoCollapseOf(item, draft, alreadyAutoCollapsed = false) {
			if (!item || typeof item !== "object" || item.answer || alreadyAutoCollapsed) return false;
			if (item.disposition === "removed" || item.displayState === "removed" || !item.id) return false;
			if (!discussionDraftDirtyOf(item, draft)) return false;
			return discussionDraftValidateOf(item, draft).ok === true;
		}

		function discussionDraftUpdatePlanOf(item, nextDraft, options = {}, alreadyAutoCollapsed = false) {
			const keepExpanded = options?.keepExpanded === true;
			const focusNote = options?.focusNote === true;
			const removed = item?.disposition === "removed" || item?.displayState === "removed";
			const dirty = !removed && discussionDraftDirtyOf(item, nextDraft);
			const validation = dirty ? discussionDraftValidateOf(item, nextDraft) : { ok: true };
			if (!validation.ok) return { expand: true, collapse: false, focus: null, autoCollapsed: false };
			if (!keepExpanded && discussionDraftAutoCollapseOf(item, nextDraft, alreadyAutoCollapsed)) return { expand: false, collapse: true, focus: "toggle", autoCollapsed: true };
			if (focusNote && dirty) return { expand: true, collapse: false, focus: "note", autoCollapsed: false };
			return { expand: false, collapse: false, focus: null, autoCollapsed: false };
		}
		function discussionSavedAnswerTextOf(item) {
			const answer = item?.answer;
			if (!answer || typeof answer !== "object") return null;
			const note = typeof answer.note === "string" && answer.note.trim() ? ` · 补充说明：${answer.note.trim()}` : "";
			const kind = answer.kind === "exclude" || answer.kind === "shelve" || answer.kind === "explain" ? answer.kind : "choose";
			if (kind === "explain") return `已选择：解释${note}`;
			if (kind === "exclude") return `已选择：剔除${note}`;
			if (kind === "shelve") return `已选择：搁置${note}`;
			const selected = Array.isArray(answer.selected) ? answer.selected : [];
			const labels = selected.map((id) => id === "other" ? "其他" : String((Array.isArray(item.options) ? item.options : []).find((option) => option?.id === id)?.label ?? id));
			const legacyOther = typeof answer.otherText === "string" && answer.otherText.trim() && !selected.includes("other") ? ` · 旧补充：${answer.otherText.trim()}` : "";
			return `已选择：${labels.length ? labels.join("、") : "（未选）"}${note}${legacyOther}`;
		}

		function discussionDraftAnswerTextOf(item, draft) {
			const answer = discussionAnswerPayloadOf(draft, item);
			const note = typeof answer.note === "string" && answer.note.trim() ? ` · 补充说明：${answer.note.trim()}` : "";
			if (answer.kind === "explain") return `已选择：解释${note}`;
			if (answer.kind === "exclude") return `已选择：剔除${note}`;
			if (answer.kind === "shelve") return `已选择：搁置${note}`;
			const labels = (Array.isArray(answer.selected) ? answer.selected : []).map((id) => id === "other" ? "其他" : String((Array.isArray(item?.options) ? item.options : []).find((option) => option?.id === id)?.label ?? id));
			return `已选择：${labels.length ? labels.join("、") : "（未选）"}${note}`;
		}

		function discussionLeaderDispositionTextOf(item) {
			const disposition = String(item?.disposition ?? item?.leaderDisposition ?? "open");
			if (disposition === "resolved") return "leader 已处理";
			if (disposition === "kept") return "leader 已保留";
			if (disposition === "removed") return "leader 已移除";
			return item?.answer ? "待 leader 处理" : null;
		}

		function discussionSubmitPayloadOf({ baseRevision, submissionKey, answers }) {
			return { ...PANEL_ACTOR, baseRevision, submissionKey, answers: Array.isArray(answers) ? answers : [] };
		}

		function discussionBatchSignatureOf(answers) {
			return JSON.stringify((Array.isArray(answers) ? answers : []).map((entry) => ({ itemId: entry?.itemId ?? null, answer: entry?.answer ?? null })).sort((a, b) => String(a.itemId).localeCompare(String(b.itemId))));
		}

		function discussionPreparePayloadOf(action, rootId, requestKey) {
			const verb = action === "review" ? "prepare-review" : action === "discussion" ? "prepare-discussion" : null;
			const root = typeof rootId === "string" ? rootId.trim() : "";
			if (!verb) return { ok: false, error: "未知的讨论板请求动作" };
			if (!root) return { ok: false, error: "缺少任务 id" };
			return { ok: true, payload: { sessionId: "panel", action: verb, requestKey: String(requestKey ?? ""), scope: { rootId: root } } };
		}

		function discussionActionAvailabilityOf(row) {
			if (!row || typeof row !== "object" || row.section === "archived" || row.removed === true || isMailboxNode(row)) return { discussion: false, review: false };
			const active = row.status !== "completed";
			return { discussion: active, review: true };
		}

		function discussionRequestNonRetryableOf(code) {
			return code === "scope-not-active" || code === "scope-archived" || code === "scope-removed" || code === "mailbox";
		}

		function discussionRequestErrorTextOf(code, message = "") {
			const key = String(code ?? "");
			if (key === "leader-not-found") return "leader 会话已不存在，请先恢复或重新绑定团队会话";
			if (key === "leader-archived") return "leader 会话已归档，请先恢复会话后再发起";
			if (key === "leader-unavailable") return "leader 会话当前无法接收请求，请稍后重试";
			if (key === "task-not-found") return "任务不存在或已不在活跃板，请刷新后重试";
			if (key === "board-unavailable") return "任务板当前不可读，请稍后重试";
			if (key === "request-not-found") return "请求记录不存在，请重新发起";
			if (key === "no-board") return "当前还没有讨论板，无法请求重新组织";
			if (key === "scope-not-active") {
				if (typeof message === "string" && message.includes("收件箱")) return message;
				if (typeof message === "string" && /mailbox/i.test(message)) return "该任务为收件箱，不可发起讨论或复核";
				return "该任务已完成，仅活跃任务可发起讨论；可改用复核";
			}
			if (key === "scope-archived") return "该任务已归档，不能发起讨论或复核";
			if (key === "scope-removed") return "该任务已作废，不能发起讨论或复核";
			if (key === "mailbox") return "该任务为收件箱，不可发起讨论或复核";
			if (key === "invalid-input" || key === "unknown-field") return message ? `请求参数无效：${message}` : "请求参数无效，请刷新后重试";
			if (key === "network" || key === "fetch-unavailable") return "无法连接讨论板服务，请检查网络后重试";
			if (key === "http-404") return "讨论板服务暂不可用（HTTP 404），请稍后重试";
			return message ? `发起失败：${message}` : "发起失败，请稍后重试";
		}

		function discussionAnswerErrorTextOf(code, message = "") {
			const key = String(code ?? "");
			if (key === "revision-conflict") return "讨论板已被更新，本题未保存；你的草稿已保留，请刷新核对后重新提交";
			if (key === "item-removed") return message ? `${message}，本题不能继续作答` : "leader 已移除该条目";
			if (key === "item-not-found") return "题目不存在或已更新，请刷新后重试";
			if (key === "board-not-found") return "讨论板不存在或已被移除，请刷新后重试";
			if (key === "board-corrupt") return "讨论板数据损坏，请联系维护者";
			if (key === "invalid-answer") return message ? `回答无效：${message}` : "回答格式不正确，请检查后重试";
			if (key === "precondition-required" || key === "invalid-if-match") return "讨论板版本校验失败，请刷新后重试";
			if (key === "request-too-large") return "提交内容过长，请精简后重试";
			if (key === "network" || key === "fetch-unavailable") return "保存失败：无法连接讨论板服务，草稿已保留";
			return message ? `保存失败：${message}（草稿已保留）` : "保存失败，草稿已保留";
		}

		function discussionSubmitErrorTextOf(code, message = "") {
			const key = String(code ?? "");
			if (key === "revision-conflict") return "讨论板已被更新，本次提交未保存；全部草稿已保留，请刷新核对后重新提交";
			if (key === "submission-key-conflict") return "该提交与之前的记录冲突，请重新提交（全部草稿已保留）";
			if (key === "invalid-answer") return message ? `回答无效：${message}（全部草稿已保留）` : "回答格式不正确，请检查后重试（全部草稿已保留）";
			if (key === "duplicate-item-id") return "同一题目重复提交，请刷新后重试（全部草稿已保留）";
			if (key === "item-removed") return message ? `${message}，本次提交未保存（全部草稿已保留）` : "部分题目已被 leader 移除，本次提交未保存（全部草稿已保留）";
			if (key === "item-not-found") return "题目不存在或已更新，本次提交未保存（全部草稿已保留），请刷新核对";
			if (key === "board-not-found") return "讨论板不存在或已被移除，本次提交未保存（全部草稿已保留）";
			if (key === "board-corrupt") return "讨论板数据损坏，请联系维护者（全部草稿已保留）";
			if (key === "precondition-required" || key === "invalid-if-match") return "讨论板版本校验失败，全部草稿已保留，请刷新后重试";
			if (key === "request-too-large") return "提交内容过长，请精简后重试（全部草稿已保留）";
			if (key === "invalid-input" || key === "unknown-field") return message ? `提交参数无效：${message}（全部草稿已保留）` : "提交参数无效，全部草稿已保留";
			if (key === "network" || key === "fetch-unavailable") return "提交失败：无法连接讨论板服务，全部草稿已保留";
			if (key === "http-404") return "讨论板服务暂不可用（HTTP 404），全部草稿已保留";
			return message ? `提交失败：${message}（全部草稿已保留）` : "提交失败，全部草稿已保留";
		}

		function discussionNotifyTextOf(notification) {
			if (!notification || typeof notification !== "object") return null;
			if (notification.retrying === true && notification.status === "failed") return "正在重试通知 leader…";
			const status = notification.status;
			const error = notification.error ?? null;
			const reason = error?.message ? String(error.message) : discussionRequestErrorTextOf(error?.code, "");
			if (status === "failed") {
				return notification.attemptedRetry === true
					? `通知 leader 重试失败：${reason}（决策已保存，可再次重试）`
					: `已提交，但通知 leader 失败：${reason}（决策已保存，可重试通知）`;
			}
			if (status === "pending") return "通知已提交，等待 leader 接收";
			if (status === "degraded") return "通知 leader 已降级送达";
			if (status === "delivered" && notification.retried === true) return "通知 leader 已重试送达";
			return null;
		}

		async function discussionFetchOf({ path, method = "GET", sessionId, body = undefined, ifMatch = undefined, signal = undefined }) {
			const base = typeof path === "string" && path ? path : DISCUSSION_ENDPOINT;
			if (typeof sessionId !== "string" || !sessionId.trim()) return { ok: false, status: 0, error: { code: "invalid-input", message: "缺少讨论板会话" } };
			const url = `${base}?sessionId=${encodeURIComponent(sessionId.trim())}`;
			const headers = {};
			const init = { method, credentials: "same-origin", headers };
			if (body !== undefined) {
				headers["content-type"] = "application/json";
				init.body = JSON.stringify(body);
			}
			if (ifMatch !== undefined && ifMatch !== null) headers["If-Match"] = `"${String(ifMatch).replace(/^"|"$/g, "")}"`;
			if (signal) init.signal = signal;
			let response = null;
			try {
				if (typeof fetch !== "function") return { ok: false, status: 0, error: { code: "fetch-unavailable", message: "当前环境无法发起请求" } };
				response = await fetch(url, init);
			} catch (error) {
				if (error?.name === "AbortError") return { ok: false, aborted: true, status: 0, error: { code: "aborted", message: "请求已取消" } };
				return { ok: false, status: 0, error: { code: "network", message: String(error?.message ?? error ?? "网络请求失败") } };
			}
			let data = null;
			try { data = await response.json(); } catch { data = null; }
			const httpStatus = typeof response?.status === "number" ? response.status : 0;
			if (!data || typeof data !== "object") return { ok: false, status: httpStatus, error: { code: `http-${httpStatus}`, message: `HTTP ${httpStatus}` } };
			return { ...data, status: httpStatus || (data.ok === true || data.error ? 200 : 0) };
		}

		function createDiscussionStore() {
			const records = new Map();
			const idleStateOf = () => ({ status: "idle", data: null, error: null, code: null, httpStatus: 0, saving: false });
			const recordOf = (sessionId) => {
				const key = String(sessionId ?? "").trim();
				if (!key) return null;
				if (!records.has(key)) records.set(key, { state: idleStateOf(), listeners: new Set(), activeCount: 0, epoch: 0, controller: null, inFlight: false, stale: false, lastAt: 0, trailing: null, promise: null, mutation: null, notifications: {}, notificationSeq: 0, notificationRound: null });
				return records.get(key);
			};
			const emit = (record) => { for (const listener of [...record.listeners]) { try { listener(); } catch { /* 订阅者失败不影响其它入口 */ } } };
			const setState = (record, next) => { record.state = { ...next, saving: Boolean(record.mutation) }; emit(record); };
			const notifyErrorOf = (error) => {
				if (!error) return null;
				if (typeof error === "string") return { code: "notify-failed", message: error };
				return { code: typeof error.code === "string" ? error.code : "notify-failed", message: typeof error.message === "string" ? error.message : String(error.code ?? "通知 leader 失败") };
			};
			const roundOf = (value) => {
				if (value === null || value === undefined) return null;
				const round = Number(value);
				return Number.isFinite(round) ? round : null;
			};
			const syncNotificationData = (record, data) => {
				if (!data || typeof data !== "object") return;
				const round = roundOf(data.round);
				if (round === null) return;
				if (record.notificationRound === null || record.notificationRound === undefined) {
					record.notificationRound = round;
				} else if (record.notificationRound !== round) {
					record.notificationRound = round;
					record.notifications = {};
				}
				const items = Array.isArray(data.items) ? data.items : [];
				const byId = new Map();
				for (const item of items) if (item && typeof item.id === "string") byId.set(item.id, item);
				let changed = false;
				const next = {};
				for (const [itemId, notification] of Object.entries(record.notifications)) {
					if (!notification) { changed = true; continue; }
					const notificationRound = roundOf(notification.round);
					if (notificationRound !== null && notificationRound !== round) { changed = true; continue; }
					const item = byId.get(itemId);
					if (item) {
						if (!item.answer) { changed = true; continue; }
						const currentRevision = Number(item.answerRevision);
						const notificationRevision = Number(notification.answerRevision);
						if (notification.answerRevision !== null && notification.answerRevision !== undefined && Number.isFinite(currentRevision) && Number.isFinite(notificationRevision) && currentRevision !== notificationRevision) { changed = true; continue; }
					}
					next[itemId] = notification;
				}
				if (changed) record.notifications = next;
			};
			const freshNotificationOf = (record, itemId, notify, meta = {}) => {
				const status = ["failed", "pending", "delivered", "degraded"].includes(notify?.status) ? notify.status : (notify?.ok === false ? "failed" : "delivered");
				record.notificationSeq = (record.notificationSeq ?? 0) + 1;
				const round = record.notificationRound !== null && record.notificationRound !== undefined ? record.notificationRound : roundOf(record.state?.data?.round);
				const item = (Array.isArray(record.state?.data?.items) ? record.state.data.items : []).find((entry) => entry?.id === itemId) ?? null;
				return {
					itemId,
					round: round ?? null,
					answerRevision: item?.answerRevision ?? null,
					submissionKey: typeof meta?.submissionKey === "string" ? meta.submissionKey : null,
					generation: record.notificationSeq,
					requestId: typeof notify?.requestId === "string" ? notify.requestId : null,
					requestKey: typeof notify?.requestKey === "string" ? notify.requestKey : null,
					action: typeof notify?.action === "string" ? notify.action : "deliver-result",
					status,
					error: status === "failed" ? notifyErrorOf(notify?.error) ?? { code: "notify-failed", message: "通知 leader 失败" } : null,
					transport: typeof notify?.transport === "string" ? notify.transport : null,
					retrying: false,
					retried: false,
					attemptedRetry: false,
					updatedAt: typeof notify?.updatedAt === "string" ? notify.updatedAt : new Date().toISOString()
				};
			};
			const reconcileDeliveryNotifications = (record, data) => {
				const last = data?.delivery?.lastRequest;
				if (!last || typeof last !== "object" || last.action !== "deliver-result" || !last.requestId) return;
				let changed = false;
				const next = { ...record.notifications };
				for (const [itemId, current] of Object.entries(next)) {
					if (!current) continue;
					const sameRequest = (current.requestId && current.requestId === last.requestId) || (!current.requestId && current.requestKey && current.requestKey === last.requestKey);
					if (!sameRequest) continue;
					const status = ["failed", "pending", "delivered", "degraded"].includes(last.status) ? last.status : current.status;
					const error = status === "failed" ? notifyErrorOf(last.error) ?? current.error ?? { code: "notify-failed", message: "通知 leader 失败" } : null;
					if (status !== current.status || JSON.stringify(error) !== JSON.stringify(current.error ?? null) || (last.transport ?? null) !== (current.transport ?? null)) {
						next[itemId] = { ...current, status, error, transport: last.transport ?? current.transport ?? null, retrying: false, updatedAt: new Date().toISOString() };
						changed = true;
					}
				}
				if (changed) record.notifications = next;
			};
			const clearTrailing = (record) => {
				if (record.trailing !== null && typeof clearTimeout === "function") { try { clearTimeout(record.trailing); } catch { /* ignore */ } }
				record.trailing = null;
			};
			const abortGet = (record, invalidate = true) => {
				if (invalidate) record.epoch += 1;
				record.stale = false;
				clearTrailing(record);
				if (record.controller) { try { record.controller.abort(); } catch { /* ignore */ } }
				record.controller = null;
				record.inFlight = false;
				record.promise = null;
			};
			const refresh = (sessionId, options = {}) => {
				const record = recordOf(sessionId);
				if (!record) return Promise.resolve(idleStateOf());
				if (record.mutation) return Promise.resolve(record.state);
				if (typeof document !== "undefined" && document.visibilityState === "hidden" && options.force !== true) return Promise.resolve(record.state);
				const now = Date.now();
				if (options.force !== true && record.lastAt > 0 && now - record.lastAt < 1000) return Promise.resolve(record.state);
				if (record.inFlight) { record.stale = true; return record.promise ?? Promise.resolve(record.state); }
				clearTrailing(record);
				record.lastAt = now;
				record.inFlight = true;
				record.stale = false;
				record.epoch += 1;
				const epoch = record.epoch;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				record.controller = controller;
				const previousData = record.state?.data ?? null;
				setState(record, { status: "loading", data: previousData, error: null, code: null, httpStatus: 0 });
				const sessionKey = String(sessionId ?? "").trim();
				const promise = (async () => {
					const response = await discussionFetchOf({ path: DISCUSSION_ENDPOINT, sessionId: sessionKey, signal: controller?.signal });
					if (record.epoch !== epoch || record.mutation) return record.state;
					record.inFlight = false;
					record.controller = null;
					record.promise = null;
					if (response.aborted) return record.state;
					let next;
					if (response.ok === true) {
						syncNotificationData(record, response);
						reconcileDeliveryNotifications(record, response);
						next = { status: "ready", data: response, error: null, code: null, httpStatus: response.status ?? 200 };
					} else {
						const code = response.error?.code ?? `http-${response.status ?? 0}`;
						const message = response.error?.message ?? `HTTP ${response.status ?? 0}`;
						next = { status: "error", data: null, error: message, code, httpStatus: response.status ?? 0 };
					}
					setState(record, next);
					if (record.stale && record.activeCount > 0 && !record.mutation) { record.stale = false; refresh(sessionKey, { force: true }); }
					return next;
				})();
				record.promise = promise;
				return promise;
			};
			const beginMutation = (sessionId, meta = {}) => {
				const record = recordOf(sessionId);
				if (!record || record.mutation) return null;
				clearTrailing(record);
				if (record.controller) { try { record.controller.abort(); } catch { /* ignore */ } }
				record.controller = null;
				record.inFlight = false;
				record.promise = null;
				record.stale = false;
				record.epoch += 1;
				const token = record.epoch;
				record.mutation = { token, kind: typeof meta.kind === "string" ? meta.kind : "answer", itemId: typeof meta.itemId === "string" ? meta.itemId : null };
				const baseState = record.state?.status === "loading" && record.state?.data ? { status: "ready", data: record.state.data, error: null, code: null, httpStatus: 200 } : record.state;
				setState(record, baseState);
				return token;
			};
			const releaseMutation = (sessionId, token = undefined) => {
				const record = recordOf(sessionId);
				if (!record || !record.mutation) return false;
				if (token !== undefined && token !== null && record.mutation.token !== token) return false;
				record.mutation = null;
				record.epoch += 1;
				record.stale = false;
				setState(record, record.state);
				return true;
			};
			const applyAnswer = (sessionId, token, result) => {
				const record = recordOf(sessionId);
				if (!record || !record.mutation || record.mutation.token !== token || record.mutation.kind !== "answer") return false;
				if (!result || result.ok !== true) return false;
				const previous = record.state?.data;
				if (!previous || typeof previous !== "object") return false;
				record.mutation = null;
				record.epoch += 1;
				const itemId = result.item?.id ?? null;
				const items = (Array.isArray(previous.items) ? previous.items : []).map((item) => (itemId && item?.id === itemId ? { ...item, ...result.item } : item));
				const revision = result.revision ?? previous.revision;
				const data = {
					...previous,
					revision,
					round: result.round ?? previous.round,
					counts: result.counts ?? previous.counts,
					pendingCount: result.pendingCount ?? previous.pendingCount,
					items,
					board: { ...(previous.board && typeof previous.board === "object" ? previous.board : {}), revision }
				};
				syncNotificationData(record, data);
				setState(record, { status: "ready", data, error: null, code: null, httpStatus: 200 });
				return true;
			};
			const applySubmit = (sessionId, token, result) => {
				const record = recordOf(sessionId);
				if (!record || !record.mutation || record.mutation.token !== token || record.mutation.kind !== "submit") return false;
				if (!result || result.ok !== true) return false;
				const previous = record.state?.data;
				if (!previous || typeof previous !== "object") return false;
				const incoming = Array.isArray(result.answers) ? result.answers : (Array.isArray(result.items) ? result.items : []);
				record.mutation = null;
				record.epoch += 1;
				const byId = new Map();
				for (const snapshot of incoming) {
					const id = snapshot?.itemId ?? snapshot?.id;
					if (typeof id === "string") byId.set(id, snapshot);
				}
				const items = (Array.isArray(previous.items) ? previous.items : []).map((item) => {
					const snapshot = byId.get(item?.id);
					if (!snapshot) return item;
					const { itemId: _snapshotItemId, ...rest } = snapshot;
					return { ...item, ...rest, id: item.id };
				});
				const revision = result.revision ?? previous.revision;
				const data = {
					...previous,
					revision,
					round: result.round ?? previous.round,
					counts: result.counts ?? previous.counts,
					pendingCount: result.pendingCount ?? previous.pendingCount,
					items,
					board: { ...(previous.board && typeof previous.board === "object" ? previous.board : {}), revision }
				};
				syncNotificationData(record, data);
				setState(record, { status: "ready", data, error: null, code: null, httpStatus: 200 });
				return true;
			};
			const isSaving = (sessionId) => Boolean(recordOf(sessionId)?.mutation);
			const getMutation = (sessionId) => {
				const mutation = recordOf(sessionId)?.mutation ?? null;
				return mutation ? { ...mutation } : null;
			};
			const setNotification = (sessionId, itemId, notify, meta = {}) => {
				const record = recordOf(sessionId);
				if (!record || typeof itemId !== "string" || !itemId) return null;
				if (notify === null || notify === undefined) {
					const next = { ...record.notifications };
					delete next[itemId];
					record.notifications = next;
					emit(record);
					return null;
				}
				const normalized = freshNotificationOf(record, itemId, notify, meta);
				record.notifications = { ...record.notifications, [itemId]: normalized };
				emit(record);
				return normalized;
			};
			const setNotificationRetrying = (sessionId, itemId, retrying, expectedGeneration = undefined) => {
				const record = recordOf(sessionId);
				const existing = record?.notifications?.[itemId];
				if (!existing) return false;
				if (expectedGeneration !== undefined && expectedGeneration !== null && existing.generation !== expectedGeneration) return false;
				if (existing.round !== null && existing.round !== undefined && record.notificationRound !== null && record.notificationRound !== undefined && Number(existing.round) !== Number(record.notificationRound)) return false;
				record.notifications = { ...record.notifications, [itemId]: { ...existing, retrying: Boolean(retrying), attemptedRetry: existing.attemptedRetry === true || retrying === true, updatedAt: new Date().toISOString() } };
				emit(record);
				return true;
			};
			const failNotificationRetry = (sessionId, itemId, error, response = null, expectedGeneration = undefined) => {
				const record = recordOf(sessionId);
				if (!record) return null;
				const existing = record.notifications[itemId];
				if (!existing) return null;
				if (expectedGeneration !== undefined && expectedGeneration !== null && existing.generation !== expectedGeneration) return null;
				if (existing.round !== null && existing.round !== undefined && record.notificationRound !== null && record.notificationRound !== undefined && Number(existing.round) !== Number(record.notificationRound)) return null;
				const request = response?.request && typeof response.request === "object" ? response.request : null;
				const next = {
					...existing,
					status: "failed",
					error: notifyErrorOf(error) ?? notifyErrorOf(response?.error) ?? existing.error ?? { code: "notify-failed", message: "通知 leader 失败" },
					requestId: typeof request?.requestId === "string" ? request.requestId : existing.requestId ?? null,
					requestKey: typeof request?.requestKey === "string" ? request.requestKey : existing.requestKey ?? null,
					action: typeof request?.action === "string" ? request.action : existing.action ?? "deliver-result",
					transport: typeof request?.transport === "string" ? request.transport : existing.transport ?? null,
					retrying: false,
					retried: existing.retried === true,
					attemptedRetry: existing.attemptedRetry === true || existing.retrying === true,
					updatedAt: new Date().toISOString()
				};
				record.notifications = { ...record.notifications, [itemId]: next };
				if (record.state?.data) {
					const previous = record.state.data;
					const delivery = previous.delivery && typeof previous.delivery === "object" ? previous.delivery : {};
					record.state = { ...record.state, data: { ...previous, delivery: { ...delivery, lastRequest: request ?? delivery.lastRequest ?? null, lastError: next.error, pendingCount: Math.max(1, Number(delivery.pendingCount ?? 0)) } } };
				}
				emit(record);
				return next;
			};
			const deliverNotificationResult = (sessionId, itemId, response, expectedGeneration = undefined) => {
				const record = recordOf(sessionId);
				if (!record) return null;
				const existing = record.notifications[itemId];
				if (!existing) return null;
				if (expectedGeneration !== undefined && expectedGeneration !== null && existing.generation !== expectedGeneration) return null;
				if (existing.round !== null && existing.round !== undefined && record.notificationRound !== null && record.notificationRound !== undefined && Number(existing.round) !== Number(record.notificationRound)) return null;
				const request = response?.request && typeof response.request === "object" ? response.request : {};
				const statusRaw = ["failed", "pending", "delivered", "degraded"].includes(request.status) ? request.status : (response?.ok === true ? "delivered" : "failed");
				const status = statusRaw;
				const next = {
					...existing,
					status,
					error: status === "failed" ? notifyErrorOf(request.error ?? response?.error) ?? existing.error ?? { code: "notify-failed", message: "通知 leader 失败" } : null,
					requestId: typeof request.requestId === "string" ? request.requestId : existing.requestId ?? null,
					requestKey: typeof request.requestKey === "string" ? request.requestKey : existing.requestKey ?? null,
					action: typeof request.action === "string" ? request.action : existing.action ?? "deliver-result",
					transport: typeof request.transport === "string" ? request.transport : existing.transport ?? null,
					retrying: false,
					retried: status === "delivered" || status === "degraded" || status === "pending" ? true : existing.retried === true,
					attemptedRetry: existing.attemptedRetry === true || existing.retrying === true,
					updatedAt: new Date().toISOString()
				};
				record.notifications = { ...record.notifications, [itemId]: next };
				if (record.state?.data) {
					const previous = record.state.data;
					const previousDelivery = previous.delivery && typeof previous.delivery === "object" ? previous.delivery : {};
					const pending = status === "pending" || status === "failed" ? Math.max(1, Number(previousDelivery.pendingCount ?? 0)) : Math.max(0, Number(previousDelivery.pendingCount ?? 0) - 1);
					const delivery = { ...previousDelivery, lastRequest: Object.keys(request).length > 0 ? request : previousDelivery.lastRequest ?? null, lastError: next.error, pendingCount: pending };
					const data = { ...previous, delivery, ...(response?.board && response.board.revision !== undefined ? { revision: response.board.revision } : {}), ...(response?.board && response.board.pendingCount !== undefined ? { pendingCount: response.board.pendingCount } : {}), board: { ...(previous.board && typeof previous.board === "object" ? previous.board : {}), ...(response?.board && response.board.revision !== undefined ? { revision: response.board.revision } : {}) } };
					record.state = { ...record.state, status: "ready", data, error: null, code: null, httpStatus: 200 };
				}
				emit(record);
				return next;
			};
			const subscribe = (sessionId, listener) => {
				const record = recordOf(sessionId);
				if (!record || typeof listener !== "function") return () => {};
				record.listeners.add(listener);
				record.activeCount = record.listeners.size;
				return () => {
					if (!record.listeners.delete(listener)) return;
					record.activeCount = record.listeners.size;
					if (record.activeCount === 0) {
						clearTrailing(record);
						if (record.inFlight) {
							abortGet(record, true);
							if (record.state?.status === "loading") setState(record, { status: record.state.data ? "ready" : "idle", data: record.state.data ?? null, error: null, code: null, httpStatus: record.state.data ? 200 : 0 });
						}
					}
				};
			};
			const get = (sessionId) => {
				const record = recordOf(sessionId);
				if (!record) return { ...idleStateOf(), notifications: {} };
				return { ...record.state, saving: Boolean(record.mutation), notifications: record.notifications };
			};
			const reset = () => { for (const record of records.values()) { clearTrailing(record); if (record.controller) { try { record.controller.abort(); } catch { /* ignore */ } } record.listeners.clear(); record.activeCount = 0; record.mutation = null; record.notifications = {}; } records.clear(); };
			return { records, refresh, beginMutation, releaseMutation, applyAnswer, applySubmit, isSaving, getMutation, setNotification, setNotificationRetrying, failNotificationRetry, deliverNotificationResult, subscribe, get, reset };
		}

		const discussionStore = createDiscussionStore();

		function useDiscussionStateOf(sessionId, active) {
			const [, setTick] = React.useState(0);
			const key = typeof sessionId === "string" ? sessionId.trim() : "";
			React.useEffect(() => {
				if (!key || !active) return undefined;
				return discussionStore.subscribe(key, () => setTick((value) => value + 1));
			}, [key, active]);
			if (!key || !active) return { status: "idle", data: null, error: null, code: null, httpStatus: 0 };
			return discussionStore.get(key);
		}

		function discussionEntryPlanOf(state, cooperativeAvailable) {
			if (!cooperativeAvailable) return { visible: false, reason: "non-team" };
			const current = state ?? { status: "idle" };
			if (current.status === "idle" || current.status === "loading") {
				return { visible: true, disabled: false, mode: "loading", title: "打开讨论板", badge: null, pendingCount: null, ariaLabel: "打开讨论板" };
			}
			if (current.status === "error") {
				const code = String(current.code ?? "");
				if (current.httpStatus === 404 || code === "http-404" || code === "not-found") return { visible: false, reason: "404" };
				return { visible: true, disabled: true, mode: "error", title: current.error ? `讨论板暂不可用：${current.error}` : "讨论板暂不可用", badge: null, pendingCount: null, ariaLabel: "讨论板暂不可用" };
			}
			if (current.status === "ready") {
				const data = current.data ?? {};
				if (data.leader && data.leader.bound === false) return { visible: false, reason: "no-leader" };
				const rawPending = Number(discussionBoardViewOf(data).pendingCount ?? data.pendingCount);
				const pending = Number.isFinite(rawPending) && rawPending > 0 ? Math.floor(rawPending) : 0;
				const badge = discussionBadgeTextOf(pending);
				return { visible: true, disabled: false, mode: "ready", title: pending > 0 ? `打开讨论板（${pending} 条待讨论）` : "打开讨论板", badge, pendingCount: pending, ariaLabel: pending > 0 ? `打开讨论板，${pending} 条待讨论` : "打开讨论板" };
			}
			return { visible: false, reason: "unknown" };
		}

		function DiscussionBoardDialog({ sessionId, onClose }) {
			const state = useDiscussionStateOf(sessionId, true);
			const data = state?.data ?? null;
			const boardView = discussionBoardViewOf(data);
			const items = boardView.items;
			const [drafts, setDrafts] = React.useState({});
			const [collapsed, setCollapsed] = React.useState({});
			const [inlineNoteEdits, setInlineNoteEdits] = React.useState({});
			const [inlineNoteErrors, setInlineNoteErrors] = React.useState({});
			const [focusTick, setFocusTick] = React.useState(0);
			const [revealTick, setRevealTick] = React.useState(0);
			const [itemErrors, setItemErrors] = React.useState({});
			const [saving, setSaving] = React.useState(false);
			const [submitError, setSubmitError] = React.useState(null);
			const [submittedNotice, setSubmittedNotice] = React.useState(null);
			const [conflict, setConflict] = React.useState(null);
			const [draftSavedAt, setDraftSavedAt] = React.useState(null);
			const [draftStorageUnavailable, setDraftStorageUnavailable] = React.useState(false);
			const [reorganizeConfirm, setReorganizeConfirm] = React.useState(false);
			const [reorganizeBusy, setReorganizeBusy] = React.useState(false);
			const [reorganizeError, setReorganizeError] = React.useState(null);
			const [reorganizeStatus, setReorganizeStatus] = React.useState(null);
			const [notifyRetrying, setNotifyRetrying] = React.useState(false);
			const dialogRef = React.useRef(null);
			const closeRef = React.useRef(null);
			const mountedRef = React.useRef(true);
			const controllersRef = React.useRef(new Map());
			const mutationTokensRef = React.useRef(new Set());
			const notifyRetryingRef = React.useRef(false);
			const reorganizeKeyRef = React.useRef(null);
			const submissionKeyRef = React.useRef(null);
			const submissionSignatureRef = React.useRef(null);
			const roundRef = React.useRef(data?.round ?? null);
			const autoCollapsedRef = React.useRef(new Set());
			const draftHydratedRef = React.useRef(false);
			const restoredDraftKeyRef = React.useRef(null);
			const draftSaveTimerRef = React.useRef(null);
			const itemToggleRefs = React.useRef(new Map());
			const itemErrorRefs = React.useRef(new Map());
			const itemNoteRefs = React.useRef(new Map());
			const itemInlineNoteRefs = React.useRef(new Map());
			const actionRefs = React.useRef(new Map());
			const focusRequestRef = React.useRef(null);
			const revealRequestRef = React.useRef(null);
			const requestFocus = (request) => { focusRequestRef.current = request; setFocusTick((value) => value + 1); };
			const requestReveal = (dkey) => { revealRequestRef.current = dkey; setRevealTick((value) => value + 1); };

			React.useEffect(() => {
				mountedRef.current = true;
				const previousOverflow = typeof document !== "undefined" && document.body ? document.body.style.overflow : null;
				if (typeof document !== "undefined" && document.body) document.body.style.overflow = "hidden";
				const timer = typeof setTimeout === "function" ? setTimeout(() => { try { closeRef.current?.focus?.(); } catch { /* ignore */ } }, 0) : null;
				return () => {
					mountedRef.current = false;
					if (timer !== null && typeof clearTimeout === "function") { try { clearTimeout(timer); } catch { /* ignore */ } }
					for (const controller of controllersRef.current.values()) { try { controller.abort?.(); } catch { /* ignore */ } }
					controllersRef.current.clear();
					for (const token of mutationTokensRef.current) { try { discussionStore.releaseMutation(sessionId, token); } catch { /* ignore */ } }
					mutationTokensRef.current.clear();
					for (const [key, notification] of Object.entries(discussionStore.get(sessionId)?.notifications ?? {})) {
						if (notification?.retrying === true) { try { discussionStore.setNotificationRetrying(sessionId, key, false, notification.generation); } catch { /* ignore */ } }
					}
					notifyRetryingRef.current = false;
					if (typeof document !== "undefined" && document.body && previousOverflow !== null) document.body.style.overflow = previousOverflow;
				};
			}, [sessionId]);

			React.useEffect(() => {
				if (!sessionId) return;
				discussionStore.refresh(sessionId, { force: true });
			}, [sessionId]);

			React.useEffect(() => {
				if (typeof document === "undefined" || typeof document.addEventListener !== "function") return undefined;
				const onDocumentKeyDown = (event) => {
					if (event?.key !== "Escape" && event?.key !== "Esc") return;
					event.preventDefault?.();
					onClose?.();
				};
				document.addEventListener("keydown", onDocumentKeyDown);
				return () => { try { document.removeEventListener("keydown", onDocumentKeyDown); } catch { /* ignore */ } };
			}, [onClose]);

			React.useEffect(() => {
				if (!data) return;
				const round = data.round ?? null;
				if (roundRef.current !== null && round !== roundRef.current) {
					roundRef.current = round;
					setDrafts({});
					setCollapsed({});
					setInlineNoteEdits({});
					setInlineNoteErrors({});
					autoCollapsedRef.current.clear();
					focusRequestRef.current = null;
					setItemErrors({});
					setSubmitError(null);
					setSubmittedNotice(null);
					setConflict(null);
					submissionKeyRef.current = null;
					submissionSignatureRef.current = null;
					for (const [key, controller] of [...controllersRef.current.entries()]) {
						if (key !== "notify") continue;
						try { controller.abort?.(); } catch { /* ignore */ }
						controllersRef.current.delete(key);
					}
					notifyRetryingRef.current = false;
					setNotifyRetrying(false);
				} else if (roundRef.current === null) {
					roundRef.current = round;
				}
			}, [data]);

			React.useEffect(() => {
				if (!sessionId) return;
				if (!data || data.hasBoard === false || state?.status === "error") return;
				const round = data.round ?? null;
				const restoreKey = `${sessionId}|${round}`;
				if (restoredDraftKeyRef.current === restoreKey) return;
				restoredDraftKeyRef.current = restoreKey;
				draftHydratedRef.current = false;
				const stored = discussionStoredDraftsOf(sessionId, round);
				if (stored.available === false) { setDraftStorageUnavailable(true); draftHydratedRef.current = true; return; }
				setDraftStorageUnavailable(false);
				const itemsNow = discussionBoardViewOf(data).items;
				const restorable = discussionRestorableDraftsOf({ items: itemsNow, readOnly: data.readOnly === true, storedDrafts: stored.drafts, round });
				if (Object.keys(restorable).length > 0) {
					setDrafts((previous) => ({ ...restorable, ...previous }));
					if (stored.savedAt) setDraftSavedAt(stored.savedAt);
				} else if (Object.keys(stored.drafts).length > 0) {
					discussionWriteStoredDraftsOf(sessionId, round, {}, null);
				}
				draftHydratedRef.current = true;
			}, [sessionId, data, state?.status]);

			React.useEffect(() => {
				if (!sessionId || !data) return undefined;
				if (data.readOnly === true) return undefined;
				const round = data.round ?? null;
				if (restoredDraftKeyRef.current !== `${sessionId}|${round}` || draftHydratedRef.current !== true) return undefined;
				if (draftSaveTimerRef.current !== null && typeof clearTimeout === "function") { try { clearTimeout(draftSaveTimerRef.current); } catch { /* ignore */ } draftSaveTimerRef.current = null; }
				if (saving === true || state?.saving === true) return undefined;
				const itemsNow = discussionBoardViewOf(data).items;
				const snapshot = discussionStoredDraftsSnapshotOf({ drafts, items: itemsNow, round });
				const timer = setTimeout(() => {
					draftSaveTimerRef.current = null;
					const at = Date.now();
					const ok = discussionWriteStoredDraftsOf(sessionId, round, snapshot, at);
					if (!ok) { setDraftStorageUnavailable(true); return; }
					setDraftStorageUnavailable(false);
					setDraftSavedAt(Object.keys(snapshot).length > 0 ? at : null);
				}, 500);
				draftSaveTimerRef.current = timer;
				return () => { if (typeof clearTimeout === "function") { try { clearTimeout(timer); } catch { /* ignore */ } } if (draftSaveTimerRef.current === timer) draftSaveTimerRef.current = null; };
			}, [drafts, sessionId, data, saving, state?.saving]);

			React.useEffect(() => {
				const request = focusRequestRef.current;
				if (!request) return;
				focusRequestRef.current = null;
				const target = request.kind === "error" ? itemErrorRefs.current.get(request.dkey) : request.kind === "note" ? itemNoteRefs.current.get(request.dkey) : request.kind === "inline-note" ? itemInlineNoteRefs.current.get(request.dkey) : itemToggleRefs.current.get(request.dkey);
				if (typeof target?.focus !== "function") return;
				if (typeof target.scrollIntoView === "function") { try { target.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch { /* ignore */ } }
				try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch { /* ignore */ } }
				if ((request.kind === "note" || request.kind === "inline-note") && typeof target.setSelectionRange === "function") { try { const end = String(target.value ?? "").length; target.setSelectionRange(end, end); } catch {} }
			}, [collapsed, itemErrors, data, focusTick, inlineNoteEdits]);

			React.useEffect(() => {
				const dkey = revealRequestRef.current;
				if (!dkey) return;
				revealRequestRef.current = null;
				const target = actionRefs.current.get(dkey);
				if (typeof target?.scrollIntoView !== "function") return;
				try { target.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch { /* ignore */ }
			}, [revealTick, drafts, collapsed, data]);

			const anySaving = state?.saving === true || saving === true || notifyRetrying === true || reorganizeBusy === true;
			const draftOf = (item) => drafts[discussionDraftKeyOf(data?.round, item.id)] ?? discussionDraftFromAnswerOf(item);
			const dirtyEntries = items.map((item, index) => {
				if (!item?.id) return null;
				const draft = draftOf(item);
				const dkey = discussionDraftKeyOf(data?.round, item.id);
				const removed = item.disposition === "removed" || item.displayState === "removed";
				const dirty = !removed && data?.readOnly !== true && discussionDraftDirtyOf(item, draft);
				const check = dirty ? discussionDraftValidateOf(item, draft) : { ok: true };
				return { item, index, draft, dkey, removed, dirty, check };
			}).filter((entry) => entry && entry.dirty);
			const invalidDirty = dirtyEntries.filter((entry) => !entry.check.ok);
			const canSubmit = Boolean(data) && data.readOnly !== true && data.leader?.bound !== false && state?.status !== "error" && dirtyEntries.length > 0 && invalidDirty.length === 0 && !anySaving;
			const draftStatusText = saving ? "正在提交决策…" : dirtyEntries.length === 0 ? "暂无未提交更改" : invalidDirty.length > 0 ? `${dirtyEntries.length} 项待提交 · 请先修正无效项` : `${dirtyEntries.length} 项待提交`;
			const clearItemFeedback = (dkey) => {
				setItemErrors((previous) => { if (!(dkey in previous)) return previous; const next = { ...previous }; delete next[dkey]; return next; });
			};
			const updateDraft = (item, update, options = {}) => {
				if (anySaving || discussionStore.isSaving(sessionId) || notifyRetryingRef.current) return;
				const dkey = discussionDraftKeyOf(data?.round, item.id);
				const currentDraft = draftOf(item);
				const nextDraft = typeof update === "function" ? update(currentDraft) : { ...currentDraft, ...update };
				setDrafts((previous) => ({ ...previous, [dkey]: nextDraft }));
				const actionKindOf = (value) => value?.kind === "exclude" || value?.kind === "shelve" || value?.kind === "explain" ? value.kind : value?.kind === "choose" && Array.isArray(value.selected) && value.selected.includes("other") ? "other" : "choose";
				const actionChanged = actionKindOf(nextDraft) !== actionKindOf(currentDraft);
				const plan = discussionDraftUpdatePlanOf(item, nextDraft, options, autoCollapsedRef.current.has(dkey));
				if (plan.expand) setCollapsed((previous) => (previous[dkey] === true ? { ...previous, [dkey]: false } : previous));
				if (plan.collapse) {
					autoCollapsedRef.current.add(dkey);
					setCollapsed((previous) => ({ ...previous, [dkey]: true }));
				}
				if (plan.focus === "toggle") requestFocus({ dkey, kind: "toggle" });
				else if (plan.focus === "note") requestFocus({ dkey, kind: "note" });
				if (actionChanged) requestReveal(dkey);
				clearItemFeedback(dkey);
				setSubmitError(null);
				setSubmittedNotice(null);
				submissionKeyRef.current = null;
				submissionSignatureRef.current = null;
			};
			const dropInlineNoteEdit = (dkey) => {
				setInlineNoteEdits((previous) => { if (!Object.prototype.hasOwnProperty.call(previous, dkey)) return previous; const next = { ...previous }; delete next[dkey]; return next; });
				setInlineNoteErrors((previous) => { if (!Object.prototype.hasOwnProperty.call(previous, dkey)) return previous; const next = { ...previous }; delete next[dkey]; return next; });
			};
			const openInlineNoteEdit = (item, dkey) => {
				if (anySaving || discussionStore.isSaving(sessionId) || notifyRetryingRef.current) return;
				const draft = draftOf(item);
				const note = typeof draft.note === "string" ? draft.note : "";
				setInlineNoteErrors((previous) => { if (!Object.prototype.hasOwnProperty.call(previous, dkey)) return previous; const next = { ...previous }; delete next[dkey]; return next; });
				setInlineNoteEdits((previous) => ({ ...previous, [dkey]: note }));
				requestFocus({ dkey, kind: "inline-note" });
			};
			const updateInlineNoteEdit = (dkey, value) => {
				setInlineNoteEdits((previous) => ({ ...previous, [dkey]: value }));
				setInlineNoteErrors((previous) => { if (!Object.prototype.hasOwnProperty.call(previous, dkey)) return previous; const next = { ...previous }; delete next[dkey]; return next; });
			};
			const saveInlineNoteEdit = (item, dkey) => {
				if (anySaving || discussionStore.isSaving(sessionId) || notifyRetryingRef.current) return;
				const buffer = inlineNoteEdits[dkey];
				if (typeof buffer !== "string") return;
				const draft = draftOf(item);
				const candidate = { ...draft, note: buffer };
				const check = discussionDraftValidateOf(item, candidate);
				if (!check.ok) {
					const message = check.error === "补充说明最多 500 字" ? check.error : `${check.error}；补充说明随决策一起提交，请先展开选择一项、解释、剔除或搁置`;
					setInlineNoteErrors((previous) => ({ ...previous, [dkey]: message }));
					return;
				}
				updateDraft(item, { note: buffer });
				dropInlineNoteEdit(dkey);
				requestFocus({ dkey, kind: "toggle" });
			};
			const submitAll = async () => {
				if (saving || discussionStore.isSaving(sessionId) || notifyRetryingRef.current) return;
				if (!dirtyEntries.length) return;
				if (invalidDirty.length > 0) {
					const errors = {};
					for (const entry of invalidDirty) errors[entry.dkey] = entry.check.error;
					setItemErrors((previous) => ({ ...previous, ...errors }));
					setCollapsed((previous) => {
						const next = { ...previous };
						for (const entry of invalidDirty) next[entry.dkey] = false;
						return next;
					});
					requestFocus({ dkey: invalidDirty[0].dkey, kind: "error" });
					return;
				}
				const current = discussionStore.get(sessionId);
				const baseRevision = current?.data?.revision;
				if (baseRevision === undefined || baseRevision === null) {
					setSubmitError("讨论板版本未知，全部草稿已保留，请先刷新讨论板");
					return;
				}
				const answers = dirtyEntries.map((entry) => ({ itemId: entry.item.id, answer: discussionAnswerPayloadOf(entry.draft, entry.item) }));
				const signature = discussionBatchSignatureOf(answers);
				if (!submissionKeyRef.current || submissionSignatureRef.current !== signature) {
					submissionKeyRef.current = `submit:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
					submissionSignatureRef.current = signature;
				}
				const submissionKey = submissionKeyRef.current;
				const token = discussionStore.beginMutation(sessionId, { kind: "submit" });
				if (token === null) return;
				mutationTokensRef.current.add(token);
				setSaving(true);
				setSubmitError(null);
				setItemErrors({});
				setConflict(null);
				setSubmittedNotice(null);
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				if (controller) controllersRef.current.set("submit", controller);
				const body = discussionSubmitPayloadOf({ baseRevision, submissionKey, answers });
				try {
					const response = await discussionFetchOf({ path: DISCUSSION_SUBMIT_ENDPOINT, method: "POST", sessionId, body, ifMatch: baseRevision, signal: controller?.signal });
					if (!mountedRef.current || response.aborted) return;
					if (response.ok === true) {
						const applied = discussionStore.applySubmit(sessionId, token, response);
						if (!applied) {
							const currentRevision = discussionStore.get(sessionId)?.data?.revision ?? null;
							setSubmitError("提交结果未能应用到当前讨论板（可能已刷新或切换会话），全部草稿已保留，请刷新核对后重试");
							setConflict({ code: "apply-stale", message: "提交结果未能应用到当前讨论板", revision: currentRevision, refreshing: false, note: "全部草稿已保留，请刷新核对后重新提交；未显示假成功。" });
							return;
						}
						mutationTokensRef.current.delete(token);
						setDrafts((previous) => {
							const next = { ...previous };
							for (const entry of dirtyEntries) delete next[entry.dkey];
							return next;
						});
						setItemErrors({});
						if (response.notify !== undefined && response.notify !== null) discussionStore.setNotification(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, response.notify, { submissionKey });
						else discussionStore.setNotification(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, null);
						submissionKeyRef.current = null;
						submissionSignatureRef.current = null;
						setSubmittedNotice(DISCUSSION_SUBMIT_USER_TEXT);
						if (typeof onClose === "function") setTimeout(() => { if (mountedRef.current) onClose(); }, 500);
						return;
					}
					const code = response.error?.code ?? `http-${response.status ?? 0}`;
					if (code === "submission-key-conflict") {
						submissionKeyRef.current = null;
						submissionSignatureRef.current = null;
					}
					const errorText = discussionSubmitErrorTextOf(code, response.error?.message ?? "");
					setSubmitError(errorText);
					if (code === "revision-conflict" || response.status === 409 || ["item-removed", "item-not-found", "board-not-found", "board-corrupt", "submission-key-conflict"].includes(code)) {
						setConflict({ code, message: response.error?.message ?? errorText, revision: response.error?.revision ?? response.revision ?? null, refreshing: false, note: "本次提交未保存；全部草稿已保留，请刷新核对后重新提交。" });
					}
				} catch (error) {
					if (!mountedRef.current) return;
					setSubmitError(`提交失败：${String(error?.message ?? error ?? "网络错误")}（全部草稿已保留）`);
				} finally {
					if (controller) controllersRef.current.delete("submit");
					if (mutationTokensRef.current.has(token)) {
						discussionStore.releaseMutation(sessionId, token);
						mutationTokensRef.current.delete(token);
					}
					if (mountedRef.current) setSaving(false);
				}
			};
			const retryNotification = async () => {
				if (notifyRetryingRef.current) return;
				const current = discussionStore.get(sessionId);
				const notification = current?.notifications?.[DISCUSSION_SUBMISSION_NOTIFY_KEY] ?? null;
				if (!notification || notification.status !== "failed") return;
				if (discussionStore.isSaving(sessionId)) return;
				const generation = notification.generation;
				const token = discussionStore.beginMutation(sessionId, { kind: "deliver-result", itemId: DISCUSSION_SUBMISSION_NOTIFY_KEY });
				if (token === null) return;
				mutationTokensRef.current.add(token);
				notifyRetryingRef.current = true;
				setNotifyRetrying(true);
				discussionStore.setNotificationRetrying(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, true, generation);
				const body = { ...PANEL_ACTOR, action: "deliver-result" };
				if (notification.requestId) body.requestId = notification.requestId;
				else if (notification.requestKey) body.requestKey = notification.requestKey;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				if (controller) controllersRef.current.set("notify", controller);
				try {
					const response = await discussionFetchOf({ path: DISCUSSION_REQUEST_ENDPOINT, method: "POST", sessionId, body, signal: controller?.signal });
					if (!mountedRef.current || response.aborted) return;
					if (response.ok === true && response.request?.status !== "failed") {
						discussionStore.deliverNotificationResult(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, response, generation);
					} else {
						const error = response.error ?? response.request?.error ?? { code: "notify-failed", message: "通知 leader 失败" };
						discussionStore.failNotificationRetry(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, error, response, generation);
					}
				} catch (error) {
					if (!mountedRef.current) return;
					discussionStore.failNotificationRetry(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, { code: "network", message: String(error?.message ?? error ?? "网络错误") }, null, generation);
				} finally {
					if (controller) controllersRef.current.delete("notify");
					if (mutationTokensRef.current.has(token)) {
						discussionStore.releaseMutation(sessionId, token);
						mutationTokensRef.current.delete(token);
					}
					if (discussionStore.get(sessionId)?.notifications?.[DISCUSSION_SUBMISSION_NOTIFY_KEY]?.retrying === true) discussionStore.setNotificationRetrying(sessionId, DISCUSSION_SUBMISSION_NOTIFY_KEY, false, generation);
					notifyRetryingRef.current = false;
					if (mountedRef.current) setNotifyRetrying(false);
				}
			};
			const refreshAfterConflict = async () => {
				if (!conflict || conflict.refreshing || discussionStore.isSaving(sessionId)) return;
				setConflict((previous) => (previous ? { ...previous, refreshing: true } : previous));
				await discussionStore.refresh(sessionId, { force: true });
				if (!mountedRef.current) return;
				const latest = discussionStore.get(sessionId);
				const failed = latest.status === "error";
				setConflict((previous) => {
					if (!previous) return previous;
					const revision = latest.data?.revision;
					return {
						...previous,
						refreshing: false,
						revision: revision ?? previous.revision,
					note: failed ? `刷新失败：${latest.error ? taskUserErrorTextOf(String(latest.error), latest.code ?? "", "operation") : "请稍后重试"}；你的草稿仍保留` : `已刷新到最新讨论板（revision ${revision ?? "?"}），你的草稿已保留，请核对后重新提交。`
					};
				});
				if (!failed) {
					setSubmitError(null);
					const fresh = discussionStore.get(sessionId)?.data;
					if (fresh) {
						const freshItems = discussionBoardViewOf(fresh).items;
						const round = fresh.round ?? null;
						setDrafts((previous) => {
							const next = {};
							for (const item of freshItems) {
								if (!item?.id) continue;
								if (item.disposition === "removed" || item.displayState === "removed") continue;
								const dkey = discussionDraftKeyOf(round, item.id);
								if (!Object.prototype.hasOwnProperty.call(previous, dkey)) continue;
								if (!discussionDraftDirtyOf(item, previous[dkey])) continue;
								next[dkey] = previous[dkey];
							}
							return next;
						});
					}
				}
			};
			const requestReorganize = async () => {
				if (reorganizeBusy || discussionStore.isSaving(sessionId)) return;
				let token = discussionStore.beginMutation(sessionId, { kind: "expired-reorganize" });
				if (token === null) return;
				mutationTokensRef.current.add(token);
				setReorganizeBusy(true);
				setReorganizeError(null);
				setReorganizeStatus(null);
				if (!reorganizeKeyRef.current) reorganizeKeyRef.current = `expired-reorganize:${data?.round ?? 0}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				if (controller) controllersRef.current.set("reorganize", controller);
				try {
					const response = await discussionFetchOf({ path: DISCUSSION_REQUEST_ENDPOINT, method: "POST", sessionId, body: { ...PANEL_ACTOR, action: "expired-reorganize", requestKey: reorganizeKeyRef.current }, signal: controller?.signal });
					if (!mountedRef.current || response.aborted) return;
					if (response.ok === true) {
						reorganizeKeyRef.current = null;
						setReorganizeConfirm(false);
						setReorganizeStatus("已请 leader 重新组织本讨论板，请等待 leader 发布新内容。");
						discussionStore.releaseMutation(sessionId, token);
						mutationTokensRef.current.delete(token);
						token = null;
						await discussionStore.refresh(sessionId, { force: true });
						return;
					}
					setReorganizeConfirm(false);
					setReorganizeError(discussionRequestErrorTextOf(response.error?.code, response.error?.message));
				} catch (error) {
					if (!mountedRef.current) return;
					setReorganizeConfirm(false);
					setReorganizeError(`请求失败：${String(error?.message ?? error ?? "网络错误")}`);
				} finally {
					if (controller) controllersRef.current.delete("reorganize");
					if (token !== null && mutationTokensRef.current.has(token)) {
						discussionStore.releaseMutation(sessionId, token);
						mutationTokensRef.current.delete(token);
					}
					if (mountedRef.current) setReorganizeBusy(false);
				}
			};
			const onDialogKeyDown = (event) => {
				if (event?.key === "Escape" || event?.key === "Esc") { event.preventDefault?.(); event.stopPropagation?.(); onClose?.(); return; }
				if (event?.key !== "Tab") return;
				const root = dialogRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const focusable = [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((element) => element?.disabled !== true);
				if (focusable.length === 0) return;
				const active = typeof document !== "undefined" ? document.activeElement : null;
				const first = focusable[0];
				const last = focusable[focusable.length - 1];
				if (event.shiftKey) {
					if (active === first || !root.contains(active)) { event.preventDefault?.(); try { last.focus?.(); } catch { /* ignore */ } }
				} else if (active === last) {
					event.preventDefault?.();
					try { first.focus?.(); } catch { /* ignore */ }
				}
			};

			const titleId = `moss-discussion-title-${String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "_")}`;
			const mode = data?.mode ?? null;
			const modeLabel = mode ? discussionLabelOfMode(mode) : "讨论板";
			const progress = boardView.progress;
			const expired = Boolean(data && (data.expiredNow === true || data.board?.expired === true));
			const staleRequest = data?.staleRequest ?? null;
			const notifications = state?.notifications ?? {};
			const rawNotification = notifications[DISCUSSION_SUBMISSION_NOTIFY_KEY] ?? null;
			const submissionNotification = rawNotification
				&& (rawNotification.round === null || rawNotification.round === undefined || data?.round === undefined || Number(rawNotification.round) === Number(data.round))
				&& (rawNotification.status === "failed" || rawNotification.retried === true)
				? rawNotification : null;
			const notifyBusy = notifyRetrying === true || rawNotification?.retrying === true;
			const dialogClassAttr = { "data-moss-discussion-dialog": true };
			const overlayNode = h("div", {
				"data-moss-discussion-overlay": true,
			},
				h("div", {
					...dialogClassAttr,
					ref: dialogRef,
					role: "dialog",
					"aria-modal": "true",
					"aria-labelledby": titleId,
					tabIndex: -1,
					onKeyDown: onDialogKeyDown
				},
					h("div", { "data-moss-discussion-header": true },
						h("div", { "data-moss-discussion-heading": true },
							h(MossGlyph, { size: 20 }),
							h("h2", { id: titleId, "data-moss-discussion-title": true }, "讨论板"),
							mode ? h("span", { "data-moss-discussion-mode": mode, "data-moss-discussion-mode-label": true }, modeLabel) : null
						),
						h("button", { ref: closeRef, type: "button", "data-moss-discussion-close": true, "aria-label": "关闭讨论板", title: "关闭（Esc）", onClick: () => onClose?.() }, "✕")
					),
					h("div", { "data-moss-discussion-body": true },
						data?.scope ? h("div", { "data-moss-discussion-scope": true, title: "讨论范围（只读）" },
							h("span", { "data-moss-discussion-scope-label": true }, "范围"),
							h("span", { "data-moss-discussion-scope-root": true }, String(data.scope.rootId ?? "")),
							data.scope.rootTitle ? h("span", { "data-moss-discussion-scope-title": true }, String(data.scope.rootTitle)) : null,
							Array.isArray(data.scope.taskIds) && data.scope.taskIds.length > 0 ? h("span", { "data-moss-discussion-scope-count": true }, `共 ${data.scope.taskIds.length} 个任务`) : null,
							data.scope.truncated === true ? h("span", { "data-moss-discussion-scope-truncated": true }, "范围过大，仅展示前 200 个任务") : null
						) : null,
						data ? h("div", { "data-moss-discussion-progress": true },
							h("span", { "data-moss-discussion-progress-text": true }, `已决定 ${progress.decided} / ${progress.total}`),
							h("span", { "data-moss-discussion-progress-detail": true }, `待决定 ${progress.pending} · 已答 ${progress.answered} · 剔除 ${progress.excluded} · 搁置 ${progress.shelved}${progress.explained ? ` · 已解释 ${progress.explained}` : ""}${progress.resolved ? ` · 已处理 ${progress.resolved}` : ""}${progress.removed ? ` · 已移除 ${progress.removed}` : ""}`)
						) : null,
						data?.intro ? h("p", { "data-moss-discussion-intro": true }, String(data.intro)) : null,
						data?.readOnly === true ? h("div", { "data-moss-discussion-readonly": true, role: "note" }, "这是历史轮次，只读查看；如需修改请切回当前轮。") : null,
						expired ? h("div", { "data-moss-discussion-expired": true, role: "status" },
							h("div", { "data-moss-discussion-expired-text": true }, "本轮讨论板已过期；你仍可继续提交，或请 leader 重新组织后再作答。"),
							h("div", { "data-moss-discussion-expired-actions": true },
								h("button", { type: "button", "data-moss-discussion-reorganize": true, disabled: reorganizeBusy || anySaving, onClick: () => { setReorganizeConfirm(true); setReorganizeError(null); setReorganizeStatus(null); } }, "请 leader 重新组织"),
								reorganizeConfirm ? h("div", { "data-moss-discussion-reorganize-confirm": true, role: "group", "aria-label": "确认重新组织" },
									h("span", null, "确定请 leader 重新组织？已提交的答案会保留，leader 可能需要发布新轮。"),
									h("button", { type: "button", "data-moss-discussion-reorganize-cancel": true, disabled: reorganizeBusy, onClick: () => setReorganizeConfirm(false) }, "取消"),
									h("button", { type: "button", "data-moss-discussion-reorganize-confirm-button": true, disabled: reorganizeBusy || anySaving, onClick: requestReorganize }, reorganizeBusy ? "发送中…" : "确认请求")
								) : null
							)
						) : null,
						reorganizeError ? h("div", { "data-moss-discussion-reorganize-error": true, role: "alert" }, reorganizeError) : null,
						reorganizeStatus ? h("div", { "data-moss-discussion-reorganize-status": true, role: "status" }, reorganizeStatus) : null,
						staleRequest && !expired ? h("div", { "data-moss-discussion-stale-request": true, role: "status" }, "已请 leader 重新组织讨论板，等待处理中。") : null,
						conflict ? h("div", { "data-moss-discussion-conflict": true, role: "alert" },
							h("span", { "data-moss-discussion-conflict-text": true }, `${conflict.message ?? "讨论板已更新"}。${conflict.note ?? ""}`),
							h("button", { type: "button", "data-moss-discussion-refresh": true, disabled: conflict.refreshing === true || anySaving, onClick: refreshAfterConflict }, conflict.refreshing ? "刷新中…" : "刷新核对")
						) : null,
						submitError ? h("div", { "data-moss-discussion-submit-error": true, role: "alert" }, submitError) : null,
						submittedNotice ? h("div", { "data-moss-discussion-submitted": true, role: "status", "aria-live": "polite" }, submittedNotice) : null,
						submissionNotification ? h("div", {
							"data-moss-discussion-notify": "submission",
							"data-moss-discussion-notify-status": submissionNotification.status,
							role: submissionNotification.status === "failed" ? "alert" : "status",
							"aria-live": submissionNotification.status === "failed" ? "assertive" : "polite"
						},
							h("span", { "data-moss-discussion-notify-text": true }, discussionNotifyTextOf(submissionNotification)),
							submissionNotification.status === "failed" ? h("button", {
								type: "button", "data-moss-discussion-notify-retry": "submission", "aria-label": "重试通知 leader", disabled: anySaving || notifyBusy, "aria-busy": notifyBusy ? "true" : undefined, onClick: () => retryNotification()
							}, notifyBusy ? "重试中…" : "重试通知") : null
						) : null,
						state.status === "error" ? h("div", { "data-moss-discussion-error": true, role: "alert" },
							h("div", { "data-moss-discussion-error-title": true }, state.httpStatus === 404 || state.code === "http-404" ? "讨论板服务暂不可用（HTTP 404）" : "讨论板读取失败"),
							h("div", { "data-moss-discussion-error-message": true }, state.error ?? "请稍后重试"),
							h("button", { type: "button", "data-moss-discussion-retry": true, onClick: () => discussionStore.refresh(sessionId, { force: true }) }, "重试读取")
						) : null,
						data && data.leader?.bound === false ? h("div", { "data-moss-discussion-no-leader": true, role: "status" }, "当前会话没有绑定 leader，暂时无法使用讨论板；请先恢复或重新绑定团队会话。") : null,
						data && state.status !== "error" && data.leader?.bound !== false && data.hasBoard === false ? h("div", { "data-moss-discussion-empty": true, role: "status" },
							h("div", { "data-moss-discussion-empty-title": true }, "还没有讨论板"),
							h("div", { "data-moss-discussion-empty-hint": true }, "在任务行菜单选择「讨论」或「复核」，请 leader 整理当前任务范围后，问题会出现在这里。")
						) : null,
						data && state.status !== "error" && data.leader?.bound !== false && data.hasBoard !== false && items.length === 0 ? h("div", { "data-moss-discussion-empty": true, role: "status" }, "讨论板还没有可作答的条目。") : null,
						items.length > 0 && data && data.leader?.bound !== false && state.status !== "error" ? h("div", { "data-moss-discussion-items": true },
							items.map((item, index) => {
								if (!item?.id) return null;
								const draft = draftOf(item);
								const dkey = discussionDraftKeyOf(data?.round, item.id);
								const removed = item.disposition === "removed" || item.displayState === "removed";
								const draftDirty = !removed && data?.readOnly !== true && discussionDraftDirtyOf(item, draft);
								const validation = draftDirty ? discussionDraftValidateOf(item, draft) : { ok: true };
								const localError = itemErrors[dkey] ?? (draftDirty && !validation.ok ? validation.error : null);
								const isCollapsed = collapsed[dkey] === true && !localError;
								const disabled = removed || data.readOnly === true || anySaving;
								const options = [...(Array.isArray(item.options) ? item.options : [])].filter((option) => option?.id && option.id !== "other");
								const allowOther = item.allowOther !== false;
								const otherDescription = discussionOtherDescriptionOf(item);
								const isChoice = draft.kind === "choose";
								const status = item.displayState ?? (item.answer ? (item.answer.kind === "exclude" ? "excluded" : item.answer.kind === "shelve" ? "shelved" : item.answer.kind === "explain" ? "explained" : "answered") : "pending");
								const definition = item.selection === "multi" ? "multi" : "single";
								const savedText = discussionSavedAnswerTextOf(item);
								const dispositionText = discussionLeaderDispositionTextOf(item);
								const draftSummaryText = draftDirty ? discussionDraftAnswerTextOf(item, draft) : null;
								const currentNoteText = typeof draft.note === "string" ? draft.note : "";
								const currentNoteSummary = currentNoteText.trim();
								const hasCurrentNote = currentNoteSummary.length > 0;
								const noteEditText = hasCurrentNote ? "编辑补充说明" : "补写补充说明";
								const noteEditTitle = removed ? "已移除条目不可编辑补充说明" : data?.readOnly === true ? "只读状态下不可编辑补充说明" : anySaving ? "保存中，暂不可编辑补充说明" : `${noteEditText}（在收起状态下直接编辑）`;
								const otherSelected = isChoice && allowOther && Array.isArray(draft.selected) && draft.selected.includes("other");
								const actionKind = otherSelected ? "other" : draft.kind === "exclude" || draft.kind === "shelve" || draft.kind === "explain" ? draft.kind : "neutral";
								const actionHint = discussionActionHintOf(actionKind, otherDescription);
								const otherHint = discussionActionHintOf("other", otherDescription);
								const actionSelected = actionHint.selected ? actionHint.kind : "none";
								const bodyId = `moss-discussion-item-body-${String(data?.round ?? 0)}-${String(item.id).replace(/[^A-Za-z0-9_-]/g, "_")}`;
								const itemToggle = h("button", {
									type: "button",
									"data-moss-discussion-item-toggle": item.id,
									"aria-expanded": !isCollapsed,
									"aria-controls": isCollapsed ? undefined : bodyId,
									"aria-label": isCollapsed ? `展开编辑：${String(item.title ?? "")}` : `收起：${String(item.title ?? "")}`,
									title: isCollapsed ? "展开编辑" : "收起",
									ref: (node) => { if (node) itemToggleRefs.current.set(dkey, node); else itemToggleRefs.current.delete(dkey); },
									disabled: anySaving,
									onClick: () => {
										if (anySaving) return;
										if (!isCollapsed && localError) { requestFocus({ dkey, kind: "error" }); return; }
										setCollapsed((previous) => ({ ...previous, [dkey]: !isCollapsed }));
									}
								}, isCollapsed ? "展开编辑" : "收起");
								return h("section", {
									key: item.id,
									"data-moss-discussion-item": item.id,
									"data-moss-discussion-item-state": status,
									"data-moss-discussion-selection": definition,
									"data-moss-discussion-answered": item.answer ? "true" : "false",
									"data-moss-discussion-dirty": draftDirty ? "true" : "false",
									"data-moss-discussion-item-collapsed": isCollapsed ? "true" : "false"
								},
									h("div", { "data-moss-discussion-item-head": true },
										h("span", { "data-moss-discussion-item-order": true }, `#${item.order ?? index + 1}`),
										h("h3", { "data-moss-discussion-item-title": true }, String(item.title ?? "")),
										status !== "pending" ? h("span", { "data-moss-discussion-item-state-label": status }, discussionDisplayStateLabelOf(status)) : null
									),
								savedText ? h("div", { "data-moss-discussion-saved": item.id, role: "note" },
										h("span", { "data-moss-discussion-saved-text": true }, savedText),
										dispositionText ? h("span", { "data-moss-discussion-saved-disposition": true }, dispositionText) : null
									) : null,
									isCollapsed && (draftSummaryText || !savedText) ? h("div", { "data-moss-discussion-collapsed-summary": item.id, role: "note" },
										h("span", { "data-moss-discussion-collapsed-label": true }, draftSummaryText ? "待提交：" : "尚未作答"),
										draftSummaryText ? h("span", { "data-moss-discussion-collapsed-text": true }, draftSummaryText) : null
									) : null,
									isCollapsed ? (Object.prototype.hasOwnProperty.call(inlineNoteEdits, dkey)
										? h("div", { "data-moss-discussion-collapsed-note": item.id, "data-moss-discussion-collapsed-note-editing": "true", "data-moss-discussion-collapsed-note-has-text": hasCurrentNote ? "true" : "false" },
											h("label", { "data-moss-discussion-collapsed-note-wrap": true },
												h("span", { "data-moss-discussion-collapsed-note-label": true }, "补充说明（选填，最多 500 字）"),
												h("textarea", {
													"data-moss-discussion-collapsed-note-input": item.id,
													"aria-label": `补充说明：${String(item.title ?? "")}`,
													ref: (node) => { if (node) itemInlineNoteRefs.current.set(dkey, node); else itemInlineNoteRefs.current.delete(dkey); },
													rows: 2,
													placeholder: "可补充你的判断依据或备注（解释时可写明哪里不理解）",
													value: inlineNoteEdits[dkey],
													disabled,
													onChange: (event) => updateInlineNoteEdit(dkey, String(event?.target?.value ?? ""))
												})
											),
											inlineNoteErrors[dkey] ? h("div", { "data-moss-discussion-collapsed-note-error": item.id, role: "alert" }, inlineNoteErrors[dkey]) : null,
											h("div", { "data-moss-discussion-collapsed-note-actions": true },
												h("button", { type: "button", "data-moss-discussion-collapsed-note-save": item.id, "aria-label": `保存补充说明：${String(item.title ?? "")}`, disabled, onClick: () => { if (disabled) return; saveInlineNoteEdit(item, dkey); } }, "保存"),
												h("button", { type: "button", "data-moss-discussion-collapsed-note-cancel": item.id, "aria-label": `取消编辑补充说明：${String(item.title ?? "")}`, disabled: anySaving, onClick: () => { if (anySaving) return; dropInlineNoteEdit(dkey); requestFocus({ dkey, kind: "toggle" }); } }, "取消"),
												itemToggle
											)
										)
										: h("div", { "data-moss-discussion-collapsed-note": item.id, "data-moss-discussion-collapsed-note-has-text": hasCurrentNote ? "true" : "false" },
											hasCurrentNote ? h("div", { "data-moss-discussion-collapsed-note-summary": item.id, role: "note", title: currentNoteSummary },
												h("span", { "data-moss-discussion-collapsed-note-label": true }, "补充说明："),
												h("span", { "data-moss-discussion-collapsed-note-text": true }, currentNoteSummary)
											) : null,
											h("button", {
												type: "button",
												"data-moss-discussion-note-edit": item.id,
												"aria-label": `${noteEditText}：${String(item.title ?? "")}`,
												title: noteEditTitle,
												disabled,
												onClick: () => {
													if (disabled || !isCollapsed) return;
													openInlineNoteEdit(item, dkey);
												}
											}, noteEditText),
											itemToggle
										)
									) : null,
									isCollapsed ? null : h("div", { id: bodyId, "data-moss-discussion-item-body": item.id },
										item.context ? h("div", { "data-moss-discussion-context": true }, String(item.context)) : null,
										Array.isArray(item.sourceRefs) && item.sourceRefs.length > 0 ? h("div", { "data-moss-discussion-source-refs": true },
											h("span", { "data-moss-discussion-source-label": true }, "关联"),
											item.sourceRefs.map((ref, refIndex) => h("span", { key: `${item.id}-ref-${refIndex}`, "data-moss-discussion-source-ref": String(ref?.taskId ?? ref?.path ?? ""), "data-moss-discussion-source-kind": String(ref?.kind ?? "") }, `${ref?.label ? `${ref.label} · ` : ""}${ref?.taskId ?? ""}${ref?.path ? ` ${ref.path}` : ""}${ref?.eventSeq !== undefined ? ` #${ref.eventSeq}` : ""}`))
										) : null,
										options.length > 0 ? h("div", { "data-moss-discussion-choices": true, "data-moss-discussion-choices-disabled": disabled ? "true" : "false" },
											options.map((option) => {
												const optionId = String(option?.id ?? "");
												const checked = isChoice && Array.isArray(draft.selected) && draft.selected.includes(optionId);
												const decision = discussionOptionDecisionOf(option);
												return h("label", { key: optionId, "data-moss-discussion-option": optionId, "data-moss-discussion-option-decision": decision },
													h("input", {
														type: definition === "multi" ? "checkbox" : "radio",
														name: definition === "single" ? `moss-discussion-${item.id}` : undefined,
														value: optionId,
														checked,
														disabled,
														onChange: () => updateDraft(item, (current) => {
															if (definition === "multi") {
																const selected = Array.isArray(current.selected) ? [...current.selected] : [];
																const has = selected.includes(optionId);
																return { ...current, kind: "choose", selected: has ? selected.filter((id) => id !== optionId) : [...selected, optionId] };
															}
															return { ...current, kind: "choose", selected: [optionId] };
														})
													}),
													h("span", { "data-moss-discussion-option-body": true },
														h("span", { "data-moss-discussion-option-label": true }, String(option?.label ?? (optionId === "other" ? "其他" : optionId))),
														h("span", { "data-moss-discussion-option-decision-tag": decision }, discussionOptionDecisionLabelOf(decision)),
														option?.description ? h("span", { "data-moss-discussion-option-desc": true }, String(option.description)) : null
													)
												);
											})
										) : null,
										h("div", { "data-moss-discussion-actions": true, "data-moss-discussion-action-selected": actionSelected, ref: (node) => { if (node) actionRefs.current.set(dkey, node); else actionRefs.current.delete(dkey); } },
											allowOther ? h("button", { type: "button", "data-moss-discussion-action": "other", "aria-pressed": otherSelected, title: otherHint.text, disabled, onClick: () => updateDraft(item, (current) => {
												const selected = current.kind === "choose" && Array.isArray(current.selected) ? [...current.selected] : [];
												const has = selected.includes("other");
												if (definition === "multi") return { ...current, kind: "choose", selected: has ? selected.filter((id) => id !== "other") : [...selected, "other"] };
												return { ...current, kind: "choose", selected: has ? [] : ["other"] };
											}, { keepExpanded: true, focusNote: true }) }, "其他") : null,
											h("button", { type: "button", "data-moss-discussion-action": "exclude", "aria-pressed": draft.kind === "exclude", title: DISCUSSION_ACTION_HINTS.exclude, disabled, onClick: () => updateDraft(item, (current) => ({ ...current, kind: current.kind === "exclude" ? "choose" : "exclude", selected: [] }), { keepExpanded: true, focusNote: true }) }, "剔除"),
											h("button", { type: "button", "data-moss-discussion-action": "shelve", "aria-pressed": draft.kind === "shelve", title: DISCUSSION_ACTION_HINTS.shelve, disabled, onClick: () => updateDraft(item, (current) => ({ ...current, kind: current.kind === "shelve" ? "choose" : "shelve", selected: [] }), { keepExpanded: true, focusNote: true }) }, "搁置"),
											h("button", { type: "button", "data-moss-discussion-action": "explain", "aria-pressed": draft.kind === "explain", title: DISCUSSION_ACTION_HINTS.explain, disabled, onClick: () => updateDraft(item, (current) => ({ ...current, kind: current.kind === "explain" ? "choose" : "explain", selected: [] }), { keepExpanded: true, focusNote: true }) }, "解释"),
											h("span", { "data-moss-discussion-explain-hint": true, "data-moss-discussion-action-hint": true, "data-moss-discussion-action-hint-kind": actionHint.kind, role: "note", "aria-live": "polite" }, actionHint.text)
										),
										h("div", { "data-moss-discussion-note-wrap": true },
											h("label", null,
												h("span", { "data-moss-discussion-note-label": true }, "补充说明（选填，最多 500 字）"),
												h("textarea", {
													"data-moss-discussion-note": item.id,
													ref: (node) => { if (node) itemNoteRefs.current.set(dkey, node); else itemNoteRefs.current.delete(dkey); },
													rows: 1,
													placeholder: "可补充你的判断依据或备注（解释时可写明哪里不理解）",
													value: draft.note ?? "",
													disabled,
													onChange: (event) => { const value = String(event?.target?.value ?? ""); updateDraft(item, { note: value }, { keepExpanded: true }); if (Object.prototype.hasOwnProperty.call(inlineNoteEdits, dkey)) updateInlineNoteEdit(dkey, value); }
												})
											),
											itemToggle
										),
										localError ? h("div", { "data-moss-discussion-item-error": item.id, role: "alert", tabIndex: -1, ref: (node) => { if (node) itemErrorRefs.current.set(dkey, node); else itemErrorRefs.current.delete(dkey); } }, localError) : null
									),
									h("div", { "data-moss-discussion-item-foot": true },
										h("span", { "data-moss-discussion-item-dirty": item.id, role: "status" }, draftDirty ? "有未提交更改" : item.answer ? "已提交" : "未作答")
									)
								);
							})
						) : null
					),
					h("div", { "data-moss-discussion-footer": true },
						h("div", { "data-moss-discussion-footer-hint": true }, "草稿会自动暂存在本地（未提交）；点击「提交决策」一次提交全部待提交更改。"),
						draftStorageUnavailable ? h("span", { "data-moss-discussion-draft-storage": "unavailable", role: "status" }, "本地存储不可用：草稿仅保留在当前页面") : null,
						draftSavedAt ? h("span", { "data-moss-discussion-draft-saved": true, "data-moss-discussion-draft-saved-at": draftSavedAt, role: "status", "aria-live": "polite" }, discussionDraftSavedTextOf(draftSavedAt)) : null,
						h("span", { "data-moss-discussion-draft-status": true, role: "status", "data-moss-discussion-dirty-count": dirtyEntries.length, "data-moss-discussion-invalid-count": invalidDirty.length }, draftStatusText),
						h("button", { type: "button", "data-moss-discussion-submit-all": true, disabled: !canSubmit, "aria-busy": saving ? "true" : undefined, title: canSubmit ? "一次提交全部待提交更改" : (dirtyEntries.length === 0 ? "没有待提交的更改" : invalidDirty.length > 0 ? "请先修正无效草稿" : anySaving ? "正在保存" : "不可提交"), onClick: submitAll }, saving ? "提交中…" : "提交决策"),
						h("button", { type: "button", "data-moss-discussion-footer-close": true, onClick: () => onClose?.() }, "关闭")
					)
				)
			);
			return overlayNode;
		}

		function SummaryView(props) {
			const { state, onRefresh, onSoftRefresh = null, sessionId, cooperativeRootId = undefined } = props;
			const panelBodyRef = React.useRef(null);
			const refreshOriginRef = React.useRef(null);
			const refreshTriggerRef = React.useRef(null);
			const retryInFlightRef = React.useRef(false);
			const [softRetrying, setSoftRetrying] = React.useState(false);
			const runRefresh = (origin = "manual") => {
				if (retryInFlightRef.current) return;
				const doc = typeof document !== "undefined" ? document : null;
				const bodyNode = panelBodyRef.current;
				const active = doc?.activeElement ?? null;
				const lost = !active || !doc || active === doc.body || active === doc.documentElement;
				const retryTrigger = active && typeof active.matches === "function" && active.matches("[data-moss-list-retry], [data-moss-soft-retry]") ? active : null;
				refreshOriginRef.current = origin;
				retryInFlightRef.current = true;
				const finish = (value) => {
					if (value === false) { refreshOriginRef.current = null; refreshTriggerRef.current = null; }
					retryInFlightRef.current = false;
					if (origin === "soft") setSoftRetrying(false);
				};
				let pending;
				if (origin === "soft") {
					const softBtn = bodyNode?.querySelector?.("[data-moss-soft-retry]");
					setSoftRetrying(true);
					if (typeof onSoftRefresh === "function") {
						refreshTriggerRef.current = retryTrigger || softBtn || null;
						if (lost && refreshTriggerRef.current) focusTaskNode(refreshTriggerRef.current);
						try { pending = onSoftRefresh(); } catch (error) { finish(); throw error; }
					} else {
						refreshTriggerRef.current = bodyNode;
						if (bodyNode) focusTaskNode(bodyNode);
						try { pending = onRefresh?.(); } catch (error) { finish(); throw error; }
					}
				} else {
					refreshTriggerRef.current = origin === "list" ? retryTrigger : null;
					if (bodyNode && ((active && (active === bodyNode || bodyNode.contains(active))) || lost)) focusTaskNode(bodyNode);
					try { pending = onRefresh?.(); } catch (error) { finish(); throw error; }
				}
				if (pending && typeof pending.then === "function") {
					pending.then((value) => finish(value), () => finish());
					return;
				}
				refreshOriginRef.current = null;
				refreshTriggerRef.current = null;
				finish();
			};
			React.useEffect(() => {
				const origin = refreshOriginRef.current;
				if (!origin) return;
				const doc = typeof document !== "undefined" ? document : null;
				const bodyNode = panelBodyRef.current;
				const active = doc?.activeElement ?? null;
				const lost = !active || !doc || active === doc.body || active === doc.documentElement;
				if (state.kind === "loading") {
					if (lost && bodyNode) { focusTaskNode(bodyNode); refreshTriggerRef.current = bodyNode; }
					return;
				}
				const failed = state.kind === "error" || Boolean(state.listError) || Boolean(state.softError);
				const trigger = refreshTriggerRef.current;
				const owned = active === bodyNode || Boolean(trigger && trigger !== bodyNode && trigger.isConnected !== false && active === trigger);
				refreshOriginRef.current = null;
				refreshTriggerRef.current = null;
				if (failed) {
					const retryBtn = bodyNode?.querySelector?.("[data-moss-list-retry], [data-moss-soft-retry]");
					if (retryBtn && (lost || owned)) focusTaskNode(retryBtn);
					else if (lost && bodyNode) {
						const alertNode = bodyNode.querySelector?.("[data-moss-list-error], [data-moss-soft-error]");
						if (alertNode && alertNode.tabIndex === -1) focusTaskNode(alertNode);
						else focusTaskNode(bodyNode);
					}
					return;
				}
				if (lost) { if (bodyNode) focusTaskNode(bodyNode); return; }
				if ((origin === "list" || origin === "soft") && owned && bodyNode) focusTaskNode(bodyNode);
			}, [state.kind, state.listError, state.softError, state.message, state.errorCode, state.listErrorCode, state.softErrorCode]);
			// 筛选与视图提到面板层：视图是一份全局当前状态，默认平铺；只有手动点列表上方的视图按钮才改变，切筛选不重置。
			const [filter, setFilter] = React.useState("active");
			const [activityFilters, setActivityFilters] = React.useState(() => []);
			// m34.5.3：面板级的两种视图 —— `board`（列表视图，现状）/ `events`（事件流）。
			// 事件流是列表面板的另一视图；切到事件流不改变筛选与列表请求，切回来还是原筛选。
			const [panelView, setPanelView] = React.useState("board");
			const [eventTypeSelection, setEventTypeSelection] = React.useState([]);
			const [eventMenuOpen, setEventMenuOpen] = React.useState(false);
			const [eventMenuPos, setEventMenuPos] = React.useState(null);
			const eventFilterWrapRef = React.useRef(null);
			const eventFilterTriggerRef = React.useRef(null);
			const eventMenuRef = React.useRef(null);
			const eventKeyboardOpenRef = React.useRef(null);
			const eventSelection = normalizeEventTypeFilters(eventTypeSelection);
			const eventSummary = eventTypeFilterSummaryOf(eventSelection);
			const placeEventMenu = () => {
				const anchor = eventFilterTriggerRef.current ?? eventFilterWrapRef.current;
				if (!anchor || typeof anchor.getBoundingClientRect !== "function") { setEventMenuPos(null); return; }
				const rect = anchor.getBoundingClientRect();
				const viewportWidth = (typeof window !== "undefined" && window.innerWidth) || (typeof document !== "undefined" && document.documentElement?.clientWidth) || 1024;
				const viewportHeight = (typeof window !== "undefined" && window.innerHeight) || (typeof document !== "undefined" && document.documentElement?.clientHeight) || 768;
				const width = Math.min(288, Math.max(240, viewportWidth - 16));
				const maxHeight = Math.min(360, Math.max(180, viewportHeight - 16));
				const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
				const below = rect.bottom + 4;
				const openAbove = below + maxHeight > viewportHeight - 8 && rect.top - 4 - maxHeight >= 8;
				const top = Math.max(8, Math.min(openAbove ? rect.top - 4 - maxHeight : below, viewportHeight - maxHeight - 8));
				setEventMenuPos((prev) => {
					const next = { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, width: `${Math.round(width)}px`, maxHeight: `${Math.round(maxHeight)}px` };
					return prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.maxHeight === next.maxHeight ? prev : next;
				});
			};
			const focusEventMenuOption = (which) => {
				const root = eventMenuRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const options = [...root.querySelectorAll("[data-moss-events-option]")];
				const target = which === "last" ? options[options.length - 1] : options[0];
				try { target?.focus?.(); } catch { /* ignore */ }
			};
			React.useEffect(() => {
				if (!eventMenuOpen) return undefined;
				const onOutside = (event) => {
					const wrap = eventFilterWrapRef.current;
					if (wrap && typeof wrap.contains === "function" && event?.target && wrap.contains(event.target)) return;
					setEventMenuOpen(false);
				};
				const onKey = (event) => {
					if (event?.key !== "Escape" && event?.key !== "Esc") return;
					event.preventDefault?.();
					setEventMenuOpen(false);
					const trigger = eventFilterTriggerRef.current;
					if (trigger && typeof trigger.focus === "function") trigger.focus();
				};
				const onResize = () => placeEventMenu();
				document.addEventListener("mousedown", onOutside);
				document.addEventListener("touchstart", onOutside);
				document.addEventListener("keydown", onKey);
				window.addEventListener?.("resize", onResize);
				return () => {
					document.removeEventListener("mousedown", onOutside);
					document.removeEventListener("touchstart", onOutside);
					document.removeEventListener("keydown", onKey);
					window.removeEventListener?.("resize", onResize);
				};
			}, [eventMenuOpen]);
			React.useEffect(() => { if (eventMenuOpen) placeEventMenu(); }, [eventMenuOpen]);
			React.useEffect(() => {
				if (!eventMenuOpen || !eventKeyboardOpenRef.current) return;
				const which = eventKeyboardOpenRef.current;
				eventKeyboardOpenRef.current = null;
				focusEventMenuOption(which);
			}, [eventMenuOpen, eventMenuPos]);
			React.useEffect(() => { if (panelView !== "events" && eventMenuOpen) setEventMenuOpen(false); }, [panelView]);
			const openEventMenu = (keyboardWhich = null) => { eventKeyboardOpenRef.current = keyboardWhich; placeEventMenu(); setEventMenuOpen(true); };
			const onEventCaretClick = () => {
				if (panelView !== "events") { setPanelView("events"); openEventMenu(null); return; }
				if (eventMenuOpen) { setEventMenuOpen(false); return; }
				openEventMenu(null);
			};
			const onEventCaretKeyDown = (event) => {
				if (event?.key === "ArrowDown" || event?.key === "ArrowUp") {
					event.preventDefault?.();
					const which = event.key === "ArrowDown" ? "first" : "last";
					if (panelView !== "events") { setPanelView("events"); openEventMenu(which); }
					else if (!eventMenuOpen) openEventMenu(which);
					else focusEventMenuOption(which);
				} else if ((event?.key === "Escape" || event?.key === "Esc") && eventMenuOpen) {
					event.preventDefault?.();
					setEventMenuOpen(false);
					try { eventFilterTriggerRef.current?.focus?.(); } catch { /* ignore */ }
				}
			};
			const onEventMenuKeyDown = (event) => {
				if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event?.key)) return;
				const root = eventMenuRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const buttons = [...root.querySelectorAll("button:not([disabled])")];
				if (!buttons.length) return;
				event.preventDefault?.();
				const active = typeof document !== "undefined" ? document.activeElement : null;
				const index = buttons.indexOf(active);
				let next = null;
				if (event.key === "Home") next = buttons[0];
				else if (event.key === "End") next = buttons[buttons.length - 1];
				else if (event.key === "ArrowDown") next = buttons[(index + 1 + buttons.length) % buttons.length];
				else next = buttons[(index - 1 + buttons.length) % buttons.length];
				try { next?.focus?.(); } catch { /* ignore */ }
			};
			const [settingsOpen, setSettingsOpen] = React.useState(false);
			const settingsGearRef = React.useRef(null);
			const settingsWasOpenRef = React.useRef(false);
			React.useEffect(() => {
				if (settingsWasOpenRef.current && !settingsOpen) {
					try { settingsGearRef.current?.focus?.(); } catch { /* focus restore best effort */ }
				}
				settingsWasOpenRef.current = settingsOpen;
			}, [settingsOpen]);
			const [view, setViewState] = React.useState(DEFAULT_VIEW);
			const setView = (next) => setViewState(normalizeViewOf(next));
			const cooperativeRoot = (cooperativeRootId !== undefined ? cooperativeRootId : cooperativeRootIdOf({ sessionId }));
			const cooperativeAvailable = typeof cooperativeRoot === "string" && cooperativeRoot.trim() !== "";
			const cooperativeSession = cooperativeAvailable ? cooperativeRoot.trim() : "";
			const [coopEnabled, setCoopEnabled] = React.useState(false);
			const [coopStatus, setCoopStatus] = React.useState(cooperativeAvailable ? "loading" : "unavailable");
			const [coopSaving, setCoopSaving] = React.useState(false);
			const [coopError, setCoopError] = React.useState(null);
			const [coopExpiresAt, setCoopExpiresAt] = React.useState(null);
			const [coopNow, setCoopNow] = React.useState(null);
			const [coopTtlMs, setCoopTtlMs] = React.useState(COOPERATIVE_DEFAULT_TTL_MS);
			const [coopScheduleNonce, setCoopScheduleNonce] = React.useState(0);
			const [coopFeedback, setCoopFeedback] = React.useState(null);
			const [reduceMotion, setReduceMotion] = React.useState(() => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)").matches === true : false));
			const coopSheenRef = React.useRef(null);
			const coopAnimationRef = React.useRef(null);
			const coopEpochRef = React.useRef(0);
			const coopRequestSeqRef = React.useRef(0);
			const coopAbortRef = React.useRef(null);
			const coopInFlightRef = React.useRef(new Set());
			const coopTimerRef = React.useRef(null);
			const coopSavingRef = React.useRef(false);
			const coopEnabledRef = React.useRef(false);
			const coopFeedbackRef = React.useRef(null);
			const coopFeedbackTimerRef = React.useRef(null);
			const coopFeedbackDeadlineRef = React.useRef(0);
			const coopFeedbackHoverRef = React.useRef(false);
			const coopFeedbackFocusRef = React.useRef(false);
			const coopFeedbackSeqRef = React.useRef(0);
			const discussionState = useDiscussionStateOf(cooperativeAvailable ? cooperativeSession : "", cooperativeAvailable);
			const [discussionOpen, setDiscussionOpen] = React.useState(false);
			const [discussionBusy, setDiscussionBusy] = React.useState({});
			const [discussionToast, setDiscussionToast] = React.useState(null);
			const discussionEntryRef = React.useRef(null);
			const discussionBusyRef = React.useRef({});
			const discussionKeysRef = React.useRef(new Map());
			const discussionControllersRef = React.useRef(new Set());
			const discussionToastTimerRef = React.useRef(null);
			const discussionToastSeqRef = React.useRef(0);
			const summaryMountedRef = React.useRef(true);
			const clearDiscussionToastTimer = () => {
				if (discussionToastTimerRef.current !== null && typeof clearTimeout === "function") { try { clearTimeout(discussionToastTimerRef.current); } catch { /* ignore */ } }
				discussionToastTimerRef.current = null;
			};
			const dismissDiscussionToast = () => { clearDiscussionToastTimer(); setDiscussionToast(null); };
			const showDiscussionToast = (kind, text) => {
				clearDiscussionToastTimer();
				const id = discussionToastSeqRef.current + 1;
				discussionToastSeqRef.current = id;
				setDiscussionToast({ kind, text, id });
				if (typeof setTimeout === "function") {
					discussionToastTimerRef.current = setTimeout(() => {
						discussionToastTimerRef.current = null;
						setDiscussionToast((current) => (current && current.id === id ? null : current));
					}, 6000);
				}
			};
			React.useEffect(() => {
				summaryMountedRef.current = true;
				return () => {
					summaryMountedRef.current = false;
					clearDiscussionToastTimer();
					for (const controller of discussionControllersRef.current) { try { controller.abort?.(); } catch { /* ignore */ } }
					discussionControllersRef.current.clear();
				};
			}, []);
			React.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onOpenDiscussionEvent = () => { if (!cooperativeAvailable || !cooperativeSession) return; setDiscussionOpen(true); };
				window.addEventListener("moss:discussion-open", onOpenDiscussionEvent);
				return () => { try { window.removeEventListener("moss:discussion-open", onOpenDiscussionEvent); } catch { /* ignore */ } };
			}, [cooperativeAvailable, cooperativeSession]);
			const discussOpenSeq = Number(discussionState?.data?.discussOpen?.seq ?? 0) || 0;
			const lastDiscussOpenSeqRef = React.useRef(null);
			React.useEffect(() => {
				if (lastDiscussOpenSeqRef.current === null) { lastDiscussOpenSeqRef.current = discussOpenSeq; return; }
				if (discussOpenSeq > lastDiscussOpenSeqRef.current) {
					lastDiscussOpenSeqRef.current = discussOpenSeq;
					if (cooperativeAvailable && cooperativeSession) setDiscussionOpen(true);
					return;
				}
				lastDiscussOpenSeqRef.current = discussOpenSeq;
			}, [discussOpenSeq, cooperativeAvailable, cooperativeSession]);
			const requestDiscussionPrepare = async (action, row) => {
				const rowId = typeof row?.id === "string" ? row.id.trim() : "";
				const key = `${action}:${rowId}`;
				if (!rowId || discussionBusyRef.current[key]) return;
				const availability = discussionActionAvailabilityOf(row);
				if ((action === "discussion" && !availability.discussion) || (action === "review" && !availability.review)) {
					const code = row?.removed === true ? "scope-removed" : (row?.section === "archived" ? "scope-archived" : (isMailboxNode(row) ? "mailbox" : "scope-not-active"));
					discussionKeysRef.current.delete(key);
					showDiscussionToast("error", discussionRequestErrorTextOf(code));
					return;
				}
				if (!cooperativeAvailable || !cooperativeSession) {
					showDiscussionToast("error", "当前会话没有绑定团队，无法请 leader 准备讨论或复核");
					return;
				}
				const current = discussionStore.get(cooperativeSession);
				if (current.status === "ready" && current.data?.leader?.bound === false) {
					showDiscussionToast("error", discussionRequestErrorTextOf("leader-not-found"));
					return;
				}
				const existingKey = discussionKeysRef.current.get(key);
				const requestKey = existingKey || `${action}:${rowId}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
				const plan = discussionPreparePayloadOf(action, rowId, requestKey);
				if (!plan.ok) { showDiscussionToast("error", plan.error); return; }
				discussionKeysRef.current.set(key, requestKey);
				discussionBusyRef.current = { ...discussionBusyRef.current, [key]: true };
				setDiscussionBusy((previous) => ({ ...previous, [key]: true }));
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				if (controller) discussionControllersRef.current.add(controller);
				try {
					const response = await discussionFetchOf({ path: DISCUSSION_REQUEST_ENDPOINT, method: "POST", sessionId: cooperativeSession, body: plan.payload, signal: controller?.signal });
					if (!summaryMountedRef.current || response.aborted) return;
					if (response.ok === true) {
						discussionKeysRef.current.delete(key);
						const label = action === "review" ? "复核" : "讨论";
						const count = Number(response.request?.scope?.count);
						const scopeText = Number.isFinite(count) && count > 1 ? `（共 ${count} 个任务）` : "";
						const queuedText = response.request?.status === "pending" ? "，已排队发送" : "";
						showDiscussionToast("success", `已请 leader 准备${label}：${rowId}${scopeText}${queuedText}`);
					} else {
						const code = response.error?.code ?? `http-${response.status ?? 0}`;
						if (discussionRequestNonRetryableOf(code)) discussionKeysRef.current.delete(key);
						showDiscussionToast("error", discussionRequestErrorTextOf(code, response.error?.message));
					}
				} catch (error) {
					if (!summaryMountedRef.current) return;
					showDiscussionToast("error", discussionRequestErrorTextOf("network", String(error?.message ?? error ?? "网络请求失败")));
				} finally {
					if (controller) discussionControllersRef.current.delete(controller);
					if (summaryMountedRef.current) {
						const nextBusy = { ...discussionBusyRef.current };
						delete nextBusy[key];
						discussionBusyRef.current = nextBusy;
						setDiscussionBusy(nextBusy);
					}
				}
			};
			const coopWindowOf = () => (typeof window !== "undefined" ? window : null);
			const clearCoopFeedbackTimer = () => {
				const win = coopWindowOf();
				const timer = coopFeedbackTimerRef.current;
				coopFeedbackTimerRef.current = null;
				if (timer !== null && win && typeof win.clearTimeout === "function") { try { win.clearTimeout(timer); } catch { /* ignore */ } }
			};
			const dismissCoopFeedback = () => {
				clearCoopFeedbackTimer();
				coopFeedbackDeadlineRef.current = 0;
				coopFeedbackHoverRef.current = false;
				coopFeedbackFocusRef.current = false;
				if (coopFeedbackRef.current !== null) {
					coopFeedbackRef.current = null;
					setCoopFeedback(null);
				}
			};
			const armCoopFeedbackTimer = (delay) => {
				const win = coopWindowOf();
				if (!win || typeof win.setTimeout !== "function" || typeof win.clearTimeout !== "function") return;
				if (coopFeedbackHoverRef.current || coopFeedbackFocusRef.current) return;
				const current = coopFeedbackRef.current;
				if (!current) return;
				const requested = Number(delay);
				const ms = Number.isFinite(requested) ? Math.max(0, requested) : COOPERATIVE_FEEDBACK_MS;
				if (ms <= 0) { dismissCoopFeedback(); return; }
				const expectId = current.id;
				coopFeedbackDeadlineRef.current = Date.now() + ms;
				const timer = win.setTimeout(() => {
					if (coopFeedbackTimerRef.current !== timer) return;
					coopFeedbackTimerRef.current = null;
					if (coopFeedbackHoverRef.current || coopFeedbackFocusRef.current) return;
					if (!coopFeedbackRef.current || coopFeedbackRef.current.id !== expectId) return;
					dismissCoopFeedback();
				}, ms);
				coopFeedbackTimerRef.current = timer;
			};
			const showCoopFeedback = (feedback) => {
				if (!feedback) return;
				clearCoopFeedbackTimer();
				coopFeedbackHoverRef.current = false;
				coopFeedbackFocusRef.current = false;
				const next = { ...feedback, id: coopFeedbackSeqRef.current + 1 };
				coopFeedbackSeqRef.current = next.id;
				coopFeedbackRef.current = next;
				setCoopFeedback(next);
				armCoopFeedbackTimer(COOPERATIVE_FEEDBACK_MS);
			};
			const pauseCoopFeedback = () => {
				if (coopFeedbackTimerRef.current === null) return;
				coopFeedbackDeadlineRef.current = Math.max(0, coopFeedbackDeadlineRef.current - Date.now());
				clearCoopFeedbackTimer();
			};
			const resumeCoopFeedback = () => {
				if (coopFeedbackHoverRef.current || coopFeedbackFocusRef.current) return;
				if (!coopFeedbackRef.current || coopFeedbackTimerRef.current !== null) return;
				armCoopFeedbackTimer(coopFeedbackDeadlineRef.current > 0 ? coopFeedbackDeadlineRef.current : COOPERATIVE_FEEDBACK_MS);
			};
			const onCoopFeedbackEnter = () => { coopFeedbackHoverRef.current = true; pauseCoopFeedback(); };
			const onCoopFeedbackLeave = () => { coopFeedbackHoverRef.current = false; resumeCoopFeedback(); };
			const onCoopFeedbackFocus = () => { coopFeedbackFocusRef.current = true; pauseCoopFeedback(); };
			const onCoopFeedbackBlur = (event) => {
				if (event && event.currentTarget && event.relatedTarget && typeof event.currentTarget.contains === "function" && event.currentTarget.contains(event.relatedTarget)) return;
				coopFeedbackFocusRef.current = false;
				resumeCoopFeedback();
			};
			coopEnabledRef.current = coopEnabled;
			const coopIsCurrentOf = (epoch, seq) => epoch === coopEpochRef.current && seq === coopRequestSeqRef.current;
			const coopReleaseRequestOf = (controller) => {
				if (controller) coopInFlightRef.current.delete(controller);
				if (controller && coopAbortRef.current === controller) coopAbortRef.current = null;
			};
			const abortCooperativeRequests = () => {
				for (const controller of [...coopInFlightRef.current]) {
					try { controller?.abort?.(); } catch { /* ignore abort failures */ }
				}
				coopInFlightRef.current.clear();
				try { coopAbortRef.current?.abort?.(); } catch { /* ignore abort failures */ }
				coopAbortRef.current = null;
			};
			const applyCooperativePayloadOf = (payload, epoch, seq, source = "load") => {
				if (!coopIsCurrentOf(epoch, seq)) return false;
				const next = payload?.state ?? {};
				const nextEnabled = next.enabled === true;
				const previousEnabled = coopEnabledRef.current;
				const ttl = Number(next.ttlMs);
				setCoopEnabled(nextEnabled);
				setCoopExpiresAt(next.expiresAt ?? null);
				setCoopNow(payload?.now ?? null);
				setCoopTtlMs(Number.isFinite(ttl) && ttl > 0 ? ttl : COOPERATIVE_DEFAULT_TTL_MS);
				setCoopStatus("ready");
				setCoopError(null);
				setCoopScheduleNonce((value) => value + 1);
				coopEnabledRef.current = nextEnabled;
				if (source === "manual") {
					if (nextEnabled && !previousEnabled) showCoopFeedback(cooperativeFeedbackOf("on", next, payload?.now ?? null));
					else if (!nextEnabled && previousEnabled) showCoopFeedback(cooperativeFeedbackOf("off", next, payload?.now ?? null));
				} else if (source === "expiry" && !nextEnabled && previousEnabled) {
					showCoopFeedback(cooperativeFeedbackOf(next.closeReason === "user" ? "off" : "expired", next, payload?.now ?? null));
				}
				return true;
			};
			React.useEffect(() => {
				if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
				const query = window.matchMedia("(prefers-reduced-motion: reduce)");
				const sync = () => setReduceMotion(query.matches === true);
				sync();
				if (typeof query.addEventListener === "function") {
					query.addEventListener("change", sync);
					return () => query.removeEventListener("change", sync);
				}
				if (typeof query.addListener === "function") {
					query.addListener(sync);
					return () => { if (typeof query.removeListener === "function") query.removeListener(sync); };
				}
			}, []);
			React.useEffect(() => {
				const sheen = coopSheenRef.current;
				if (coopAnimationRef.current) {
					coopAnimationRef.current.cancel();
					coopAnimationRef.current = null;
				}
				if (!coopEnabled || reduceMotion || !sheen || typeof sheen.animate !== "function") return;
				const animation = sheen.animate([{ transform: "translateX(-120%)" }, { transform: "translateX(120%)" }], { duration: 3200, iterations: Infinity, easing: "linear" });
				coopAnimationRef.current = animation;
				return () => {
					animation.cancel();
					if (coopAnimationRef.current === animation) coopAnimationRef.current = null;
				};
			}, [coopEnabled, reduceMotion]);
			React.useEffect(() => () => {
				clearCoopFeedbackTimer();
				coopFeedbackRef.current = null;
			}, []);
			React.useEffect(() => {
				const epoch = ++coopEpochRef.current;
				coopRequestSeqRef.current += 1;
				if (coopTimerRef.current) {
					clearTimeout(coopTimerRef.current);
					coopTimerRef.current = null;
				}
				dismissCoopFeedback();
				coopEnabledRef.current = false;
				abortCooperativeRequests();
				coopSavingRef.current = false;
				setCoopSaving(false);
				setCoopError(null);
				setCoopEnabled(false);
				setCoopExpiresAt(null);
				setCoopNow(null);
				if (!cooperativeAvailable) {
					setCoopStatus("unavailable");
					return;
				}
				setCoopStatus("loading");
				const seq = ++coopRequestSeqRef.current;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				coopAbortRef.current = controller;
				if (controller) coopInFlightRef.current.add(controller);
				cooperativeRequestOf(null, cooperativeSession, "GET", undefined, controller?.signal).then((payload) => {
					applyCooperativePayloadOf(payload, epoch, seq);
				}).catch((error) => {
					if (!coopIsCurrentOf(epoch, seq) || error?.name === "AbortError") return;
					setCoopEnabled(false);
					setCoopExpiresAt(null);
					setCoopStatus("ready");
			setCoopError(`协同模式状态读取失败：${error?.message ? taskUserErrorTextOf(String(error.message), error?.code ?? "", "operation") : "请稍后重试"}`);
					setCoopScheduleNonce((value) => value + 1);
				}).finally(() => {
					coopReleaseRequestOf(controller);
				});
				return () => {
					if (epoch === coopEpochRef.current) coopEpochRef.current += 1;
					coopRequestSeqRef.current += 1;
					if (coopTimerRef.current) {
						clearTimeout(coopTimerRef.current);
						coopTimerRef.current = null;
					}
					abortCooperativeRequests();
				};
			}, [cooperativeAvailable, cooperativeSession]);
			React.useEffect(() => {
				if (coopTimerRef.current) {
					clearTimeout(coopTimerRef.current);
					coopTimerRef.current = null;
				}
				if (!cooperativeAvailable || coopStatus !== "ready" || !coopEnabled) return;
				const remaining = cooperativeRemainingMsOf(coopExpiresAt, coopNow);
				if (remaining === null) return;
				const epoch = coopEpochRef.current;
				const wait = remaining > 0 ? remaining : 1000;
				coopTimerRef.current = setTimeout(() => {
					coopTimerRef.current = null;
					if (epoch !== coopEpochRef.current) return;
					const seq = ++coopRequestSeqRef.current;
					const controller = typeof AbortController === "function" ? new AbortController() : null;
					coopAbortRef.current = controller;
					if (controller) coopInFlightRef.current.add(controller);
					cooperativeRequestOf(null, cooperativeSession, "GET", undefined, controller?.signal).then((payload) => {
						applyCooperativePayloadOf(payload, epoch, seq, "expiry");
					}).catch((error) => {
						if (!coopIsCurrentOf(epoch, seq) || error?.name === "AbortError") return;
						dismissCoopFeedback();
						setCoopEnabled(false);
						coopEnabledRef.current = false;
						setCoopExpiresAt(null);
						setCoopStatus("ready");
			setCoopError(`协同模式到期确认失败，已安全关闭：${error?.message ? taskUserErrorTextOf(String(error.message), error?.code ?? "", "operation") : "请稍后重试"}`);
						setCoopScheduleNonce((value) => value + 1);
					}).finally(() => {
						coopReleaseRequestOf(controller);
					});
				}, Math.min(wait, 2147483647));
				return () => {
					if (coopTimerRef.current) {
						clearTimeout(coopTimerRef.current);
						coopTimerRef.current = null;
					}
				};
			}, [cooperativeAvailable, cooperativeSession, coopStatus, coopEnabled, coopExpiresAt, coopNow, coopScheduleNonce]);
			const onCooperativeToggle = (() => {
				if (!cooperativeAvailable || coopStatus !== "ready" || coopSavingRef.current || coopSaving) return;
				const epoch = coopEpochRef.current;
				const target = !coopEnabled;
				coopSavingRef.current = true;
				setCoopSaving(true);
				setCoopError(null);
				dismissCoopFeedback();
				if (coopTimerRef.current) {
					clearTimeout(coopTimerRef.current);
					coopTimerRef.current = null;
				}
				abortCooperativeRequests();
				const seq = ++coopRequestSeqRef.current;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				coopAbortRef.current = controller;
				if (controller) coopInFlightRef.current.add(controller);
				cooperativeRequestOf(null, cooperativeSession, "POST", target, controller?.signal).then((payload) => {
					applyCooperativePayloadOf(payload, epoch, seq, "manual");
				}).catch((error) => {
					if (!coopIsCurrentOf(epoch, seq) || error?.name === "AbortError") return;
			setCoopError(`协同模式保存失败：${error?.message ? taskUserErrorTextOf(String(error.message), error?.code ?? "", "operation") : "请稍后重试"}`);
					setCoopScheduleNonce((value) => value + 1);
				}).finally(() => {
					coopReleaseRequestOf(controller);
					if (!coopIsCurrentOf(epoch, seq)) return;
					coopSavingRef.current = false;
					setCoopSaving(false);
				});
			});
			React.useEffect(() => {
				if (!cooperativeAvailable || !cooperativeSession) return undefined;
				discussionStore.refresh(cooperativeSession, { force: false });
				return undefined;
			}, [cooperativeAvailable, cooperativeSession, state]);
			const [collapsed, setCollapsed] = React.useState(() => new Set());
			const [treeReady, setTreeReady] = React.useState(false);
			const [actionError, setActionError] = React.useState(null);
			// ── 详情抽屉（m0.59.3）──
			// 抽屉档位按**面板自己的宽度**算：容器 487px 时不该走全屏档（用视口宽度会错判）。
			const rootRef = React.useRef(null);
			const [containerWidth, setContainerWidth] = React.useState(() => (typeof window === "undefined" ? 900 : window.innerWidth));
			React.useEffect(() => {
				const element = rootRef.current;
				if (!element) return;
				const measure = () => {
					const width = element.clientWidth;
					if (width > 0) setContainerWidth(width);
				};
				measure();
				if (typeof ResizeObserver === "function") {
					const observer = new ResizeObserver(measure);
					observer.observe(element);
					return () => observer.disconnect();
				}
				window.addEventListener("resize", measure);
				return () => window.removeEventListener("resize", measure);
			}, []);
			// 响应式档位按**面板自己的宽度**算（m0.64.3）：侧栏只有 400 宽而视口 1920 时，
			// 用 window.innerWidth 会把桌面档（大内边距 / 不换行筛选条 / 概要卡片栅格）塞进侧栏里。
			const compact = containerWidth <= 599;
			const mobilePhone = phoneCompactViewportOf();
			const [selected, setSelected] = React.useState(null);      // { id, sessionId } | null
			const [detail, setDetail] = React.useState(null);          // /tasks-detail 的返回体
			// 事件翻页（m34.5）：只累积「更早几页」，服务端返回的那一页原样留在 detail 里。
			const [moreEvents, setMoreEvents] = React.useState({ id: null, pages: [], loading: false });
			const [detailLoading, setDetailLoading] = React.useState(false);
			const [detailError, setDetailError] = React.useState(null);
			const [detailActionError, setDetailActionError] = React.useState(null);
			const [detailHint, setDetailHint] = React.useState(null);
			const [reasonDraft, setReasonDraft] = React.useState("");
			// m0.63.159：解除受阻的理由草稿（与置挡的 reasonDraft 语义分开）
			const [unblockReasonDraft, setUnblockReasonDraft] = React.useState("");
			const [commentDraft, setCommentDraft] = React.useState("");
			const [commentSaved, setCommentSaved] = React.useState(null);   // 最近一次成功保存的评论（抽屉里持久展示）
			// 验收（m0.63.239）：详情页与行内共用**同一个确认框**（reviewDialogOf），这里只存它的状态。
			// 详情页的「验收 / 驳回」按钮只负责打开它，并在 intent 上区分默认焦点；提交仍走同一个纯函数出口。
			const [reviewDialog, setReviewDialog] = React.useState(null);
			const [reviewError, setReviewError] = React.useState(null);
			// 受阻原因的展开态（m0.63.109）：向上展开的面板；状态放在这里，抽屉保持纯渲染
			const [blockReasonOpen, setBlockReasonOpen] = React.useState(false);
			// 详情正文的展开态（m30.3.2）：与说明区一样放在这里，抽屉保持纯渲染。
			const [detailOpen, setDetailOpen] = React.useState(false);
			// 事件区的展开态（m0.63.295）：同上，状态在面板、抽屉只渲染。
			const [eventsOpen, setEventsOpen] = React.useState(false);

			// 底部抽屉的副作用（m0.63.109）：打开时锁 body 滚动（抽屉套抽屉时避免背景跟着滚），
			// 打开后把焦点移进抽屉，关闭时把焦点还给触发按钮。
			React.useEffect(() => {
				if (typeof document === "undefined") return undefined;
				if (!blockReasonOpen) return undefined;
				const body = document.body;
				const prevOverflow = body ? body.style.overflow : "";
				if (body) body.style.overflow = "hidden";
				const sheet = document.querySelector("[data-moss-reason-sheet]");
				try { sheet?.focus?.(); } catch { /* 焦点失败不影响渲染 */ }
				return () => {
					if (body) body.style.overflow = prevOverflow;
					try { document.querySelector("[data-moss-block-reason-trigger]")?.focus?.(); } catch { /* 同上 */ }
				};
			}, [blockReasonOpen]);
			// 附件（m0.62.49）：列表来自 /tasks-attachment，展开时按需取内容（>64KB 由 host 截断）。
			const [attachmentFiles, setAttachmentFiles] = React.useState([]);

			const [attachmentError, setAttachmentError] = React.useState(null);
			const [attachmentTagLibrary, setAttachmentTagLibrary] = React.useState(() => attachmentTagLibraryViewOf(null));
			const drawerLayout = detailLayoutOf(containerWidth);
			React.useEffect(() => {
				if (!selected) { setDetail(null); setAttachmentViewer(null); attachmentViewerRestoreRef.current = null; setAttachmentFiles([]); setAttachmentTagLibrary(attachmentTagLibraryViewOf(null)); return; }
				setAttachmentViewer(null);
				attachmentViewerRestoreRef.current = null;
				let alive = true;
				setDetailLoading(true);
				setDetailError(null);
				setDetailHint(null);
				setAttachmentFiles([]);

				setAttachmentError(null);
				setAttachmentTagLibrary(attachmentTagLibraryViewOf(null));
				fetchAttachments(selected.id, selected.sessionId)
					.then((result) => { if (alive) { setAttachmentFiles(result.files); setAttachmentTagLibrary(result.tagLibrary); } })
					.catch((e) => { if (alive) setAttachmentError(taskUserErrorTextOf(String(e?.message ?? e), e?.code ?? "", "operation")); });
				fetchDetail(selected.id, selected.sessionId)
					.then((data) => { if (alive) setDetail(data); })
					.catch((e) => { if (alive) { setDetail(null); setDetailError(taskUserErrorTextOf(String(e?.message ?? e), e?.code ?? "", "operation")); } })
					.finally(() => { if (alive) setDetailLoading(false); });
				return () => { alive = false; };
			}, [selected]);
			React.useEffect(() => {
				if (!selected || typeof window === "undefined") return;
				const onKey = (event) => {
					if (event.key !== "Escape" && event.key !== "Esc") return;
					if (attachmentViewerOpenRef.current) return;
					setSelected(null);
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [selected]);
			// ② 右滑关闭：起点/位移/时间都在 ref 里，拖动只更新 dragX（不改列表状态）
			const swipeRef = React.useRef(null);
			const [dragX, setDragX] = React.useState(0);
			// ③ 返回键：抽屉打开时压一条历史，popstate 只关抽屉
			const drawerHistoryRef = React.useRef(null);
			// 点附件行：与 refs 走同一条路 —— 把「文件名 + 绝对路径」包成 ref 形状交给 openRefMaterial，
			// 由它按 previewBridge.openResource 在右侧栏打开（面板不内联渲染任何内容）。
			// 受阻 / 解除受阻（S5）：唯一入口是 POST /tasks/set（field:"block", …）。
			// 置 block=true 必须带 blockReason（服务端 reason-required 也会拦，这里先挡一道）。
			const runBlockAction = async (id, nextBlocked) => {
				setDetailActionError(null);
				const text = String(reasonDraft ?? "").trim();
				if (nextBlocked && !text) { setDetailActionError("标记受阻必须写原因（在等什么）"); return false; }
				// m0.63.159：解除受阻同样必填理由（服务端 reason-required 会拒；这里先挡一道）。
				const unblockText = String(unblockReasonDraft ?? "").trim();
				if (!nextBlocked && !unblockText) { setDetailActionError("解除受阻必须写理由（为什么可以继续）"); return false; }
				// m13.4.1：解除理由**只**写 reviews 的 unblock 记录（含 reason 与归档的 blockReason），单一真源。
				// 旧口径（m0.63.171）同一个输入框还顺手把这段文本追加进节点说明，于是详情里同一段话出现两遍
				// （「说明」区 + 审核历史的「解除理由」）。要留评论请走「评论」按钮，别在解除动作里代劳。
				try {
					await postTask("/tasks/set", { id, field: "block", value: nextBlocked, ...(nextBlocked ? { blockReason: text } : { reason: unblockText }) }, sessionId);
					// m34.5.10：解除受阻只清 `waitFor`、**状态保持不动**（状态由动作推导，不再有人挑的去向）；
					// 原来这里会按下拉里选的去向再发一次 field:"status" —— 那是绕过动作链的第二条路，已随下拉一起删。
					setDetailHint(nextBlocked ? "已标记受阻（block=true）" : "已解除受阻（block=false），状态保持不动");
					runRefresh("manual");
					setReasonDraft("");
					setUnblockReasonDraft("");
					try { setDetail(await fetchDetail(id, selected?.sessionId)); } catch { /* 列表刷新会带出最新状态 */ }
					return true;
				} catch (e) {
					setDetailActionError(taskUserErrorTextOf(String(e?.message ?? e), e?.code ?? "", "operation"));
					return false;
				}
			};
			// 评论（m0.63.73）：已受阻节点上「我看了这条，补一句说明」。
			// 语义边界：**不是审核** —— reviews[] 只装 approve/reject/reopen，而且 reject 会覆盖 blockReason；
			// 所以评论**追加**到节点说明 reason（原文逐字保留），走 /tasks/set 的 reason 分支。
			/** 评论的落盘格式：**追加**到节点说明末尾，带日期戳前缀；原文逐字保留。 */
			const appendComment = (before, text) => {
				const head = String(before ?? "").trimEnd();
				const stamp = localDateStampOf();
				const blockText = `【评论 · ${stamp}】${text}`;
				return head ? `${head}

${blockText}` : blockText;
			};
			const runComment = async (id) => {
				setDetailActionError(null);
				// m0.63.171：受阻态只有一个输入框（解除理由），「评论」按钮也用它 —— 同一次输入、两条动作各写一次。
				const source = isBlockedNode(detail?.node) ? unblockReasonDraft : commentDraft;
				const text = String(source ?? "").trim();
				if (!text) { setDetailActionError("评论不能为空"); return false; }
				const value = appendComment(detail?.node?.reason, text);
				try {
					await postTask("/tasks/set", { id, field: "reason", value }, sessionId);
					setDetailHint("评论已追加到节点说明");
					setCommentSaved(text);   // 持久确认（抽屉里看得见，不是一闪而过的提示）
					if (isBlockedNode(detail?.node)) setUnblockReasonDraft(""); else setCommentDraft("");
					runRefresh("manual");
					try { setDetail(await fetchDetail(id, selected?.sessionId)); } catch { /* 列表刷新会带出最新内容 */ }
					return true;
				} catch (e) {
					setDetailActionError(taskUserErrorTextOf(String(e?.message ?? e), e?.code ?? "", "operation"));
					return false;
				}
			};
			const openAttachment = (file) => {
				setAttachmentError(null);
				openRefMaterial({ path: file?.path ?? file?.name ?? "", exists: file?.exists === true, absPath: file?.path ?? null });
			};
			const openDetail = (id, clickedSessionId) => {
				setAttachmentViewer(null);
				attachmentViewerRestoreRef.current = null;
				setDetailActionError(null);
				setReasonDraft("");
				setCommentDraft("");
				setCommentSaved(null);
				setReviewDialog(null);
				setReviewError(null);
				setBlockReasonOpen(false);
				setDetailOpen(false);
				setEventsOpen(false);
				setDetailHint(null);
				setDragX(0);
				// 换节点就丢掉上一节点的翻页（m34.5）：游标属于那一个节点的事件序列。
				setMoreEvents({ id: null, pages: [], loading: false });
				// 只动选中态：不 setCollapsed、不重建列表，左栏滚动位置与列宽都不受影响。
				setSelected((current) => nextSelection(current, id, detailSessionOf(clickedSessionId, sessionId)));
			};
			/** 载入更早的事件（m34.5）：拿当前页的 `nextCursor` 再取一页，追加进 `moreEvents`。
			 *  失败只留一句提示，不动已渲染的记录 —— 翻页失败不该把详情清空。 */
			const loadMoreEvents = async () => {
				const id = detail?.node?.id ?? null;
				if (!id) return;
				const page = eventsPageOfDetail(withMoreEvents(detail, moreEvents.id === id ? moreEvents.pages : []));
				if (!page.hasMore || !page.nextCursor) return;
				setMoreEvents((current) => ({ id, pages: current.id === id ? current.pages : [], loading: true }));
				try {
					const next = await fetchDetail(id, selected?.sessionId, { cursor: page.nextCursor });
					const eventsPage = next?.node?.events ?? next?.events ?? null;
					setMoreEvents((current) => ({
						id,
						pages: [...(current.id === id ? current.pages : []), ...(eventsPage ? [eventsPage] : [])],
						loading: false,
					}));
				} catch (e) {
					setMoreEvents((current) => ({ ...current, loading: false }));
					setDetailHint(`更早的记录读取失败：${String(e?.message ?? e)}`);
				}
			};
			// 渲染用的详情 = 服务端那一页 + 已翻到的更早几页（纯函数合并，状态里不存合并结果）
			const detailView = withMoreEvents(detail, moreEvents.id && moreEvents.id === detail?.node?.id ? moreEvents.pages : []);
			// ③ 只在「有抽屉 ↔ 没抽屉」切换时压栈/回滚；换节点走 retarget，栈深恒为 1
			const drawerOpen = Boolean(selected);
			React.useEffect(() => {
				if (!drawerOpen) return undefined;
				if (typeof window === "undefined") return undefined;
				const controller = createDrawerHistory(window);
				drawerHistoryRef.current = controller;
				// 首帧时 selected 就在闭包里，直接用它的 id 作为压栈标记
				controller.push(String(selected?.id ?? ""), () => setSelected(null));
				return () => {
					// ① dispose 内部会在已压栈时 back() 回滚，不留残条
					controller.dispose();
					drawerHistoryRef.current = null;
				};
			}, [drawerOpen]);
			React.useEffect(() => {
				// 换节点（A→B）：原地 replaceState 改标记，栈不加深
				if (!drawerOpen) return;
				drawerHistoryRef.current?.retarget(selected?.id ?? null, () => setSelected(null));
			}, [selected?.id]);
			const onSwipeStart = (event) => {
				const touch = event?.touches?.[0] ?? event?.changedTouches?.[0];
				if (!touch) return;
				swipeRef.current = { x: touch.clientX, y: touch.clientY, t: Date.now(), active: false };
			};
			const onSwipeMove = (event) => {
				const start = swipeRef.current;
				const touch = event?.touches?.[0];
				if (!start || !touch) return;
				const dx = touch.clientX - start.x;
				const dy = touch.clientY - start.y;
				if (!start.active) {
					if (Math.abs(dx) < 8) return;                    // 还没定向
					if (Math.abs(dy) > Math.abs(dx)) { swipeRef.current = null; return; }   // 竖向滚动，交给内容区
					start.active = true;
				}
				setDragX(Math.max(0, dx));
			};
			const onSwipeEnd = (event) => {
				const start = swipeRef.current;
				swipeRef.current = null;
				if (!start || !start.active) { setDragX(0); return; }
				const touch = event?.changedTouches?.[0] ?? event?.touches?.[0];
				const dx = touch ? touch.clientX - start.x : dragX;
				const dt = Math.max(1, Date.now() - start.t);
				if (swipeShouldClose({ dx, dt })) { setDragX(0); closeDetail(); return; }
				setDragX(0);
			};
			const closeDetail = () => {
				setAttachmentViewer(null);
				attachmentViewerRestoreRef.current = null;
				setDragX(0);
				// ③ 用户主动关闭：把打开时压的那条历史撤掉（浏览器返回栈不留脏条目），再清选中态
				const controller = drawerHistoryRef.current;
				if (controller && controller.pushed) controller.unwind(() => { /* popstate 会走同一条关闭路径 */ });
				setSelected(null);
				setDetail(null);
				setDetailError(null);
				setDetailActionError(null);
			};
			// 打开附件 / 引用路径（refs 与附件都走这条）：右侧栏预览，全局规范。旧 runDetailAction 删掉时连同它一起被误删，补回。
			const openRefMaterial = (ref) => {
				const plan = refOpenPlanOf(ref, { sessionId: sessionId ?? null });
				if (plan.action === "open") {
					try {
						previewBridge.openResource(plan.address);
						setDetailHint(plan.hint);
					} catch (e) {
						setDetailHint();
					}
					return;
				}
				if (plan.copy) {
					try { navigator.clipboard?.writeText?.(plan.copy); } catch { /* 剪贴板不可用就只给提示 */ }
				}
				setDetailHint(plan.hint);
			};
			// 行内动作的派发（tasks/set、add、archive、move）：旧 runDetailAction 被 S5 删掉时误删了它，这里补回。
			const perform = async (action) => {
				try {
					// m0.63.128：`archive` 指向**真归档**（/tasks/archive 现在执行 archiveNode，与 tasks_archive 工具同一实现）；
					// 「分离」走 /tasks/separate —— 面板此前把归档按钮接到了分离语义上，名字与行为不一致。
					// m0.63.239：`accept` 是验收（POST /tasks/accept {id, comment?}，与工具 tasks_accept 同一实现）。
					// m0.63.243：`reject` 是驳回（POST /tasks/reject {id, reason}，与工具 tasks_reject 同一实现）——
					// 原因由服务端落进 records 的 reject 记录，客户端不再拼节点说明、也不再借 set 改 status。
					// m34.5.11：`remove` 是**软删**（POST /tasks/remove {id}，与工具 tasks_remove 同一实现：写 `removed` 墓志铭、
					// 投影剔除；`detail` 仍可查）。客户端不拼理由 —— 墓志铭的 comment 由服务端按「谁在何时删了什么」落。
					const paths = { set: "/tasks/set", add: "/tasks/add", archive: "/tasks/archive", separate: "/tasks/separate", move: "/tasks/move", accept: "/tasks/accept", reject: "/tasks/reject", remove: "/tasks/remove", complete: "/tasks/complete" };
					const { type, ...payload } = action;
					// 归档必须带人写的理由（S8：不设超时自动归档）；面板没有理由输入框时用这一句显式标注来源，
					// 而不是伪装成人写理由 —— 需要「真的人写理由」要另开 UI 单（加输入框）。
					// m0.63.129：归档走统一构造口；缺理由就**不发请求**（不用机器文案顶替）。
					if (type === "archive") {
						const plan = archiveRequestOf(action);
						if (!plan.ok) {
							setActionError(plan.error);
							return false;
						}
					}
					await postTask(paths[type], payload, sessionId);
					setActionError(null);
					if (type === "complete") setDetailHint("已完成交付");
					runRefresh("manual");
					return true;
				} catch (e) {
					setActionError(taskUserErrorTextOf(String(e?.message ?? e), e?.code ?? "", "operation"));
					return false;
				}
			};
			// 验收（m0.63.239）：详情页的两个按钮**不直接提交**，只打开与行内同一个确认框
			//（一个输入框 + 两个按钮，意图由按下的按钮决定；从「驳回」进来默认焦点就在驳回上）。
			const openReviewDialog = (intent) => {
				const node = detail?.node ?? null;
				if (!node || !isPendingReview(node)) return;
				setReviewError(null);
				setReviewDialog({ id: node.id, title: node.title ?? "", refs: refPathsOf(detail?.refs), nodeReason: typeof node.reason === "string" ? node.reason : "", note: "", next: null, intent, submitting: false });
			};
			const submitReview = async (kind) => {
				const current = reviewDialog;
				if (!current || current.submitting === true) return false;
				const plan = reviewActionOf(current, kind);
				if (!plan.ok) { setReviewError(plan.error); return false; }
				setReviewError(null);
				setReviewDialog({ ...current, submitting: true });
				const ok = await perform(plan.action);
				if (!ok) { setReviewDialog({ ...current, submitting: false }); return false; }
				setReviewDialog(null);
				setDetailHint(kind === "reject" ? "已驳回：退回待办，原因已记入 reject 记录" : "已验收");
				try { setDetail(await fetchDetail(current.id, selected?.sessionId)); } catch { /* 列表刷新会带出最新状态 */ }
				return true;
			};
			const list = (Array.isArray(state.list) ? state.list : []).filter((node) => node?.section !== "archived");			const listView = buildViewNodes(list, new Set(list.map((node) => node.id)));
			// 依赖索引（S5）：byId 供「前置/后置」解析；dependsBy 若后端没给就按 dependsOn 反推（镜像字段的兜底）。
			const dependencyById = {};
			for (const node of list) if (node?.id) dependencyById[node.id] = node;
			const dependsByMap = {};
			for (const node of list) {
				for (const depId of Array.isArray(node?.dependsOn) ? node.dependsOn : []) {
					(dependsByMap[depId] ??= []).push(node.id);
				}
			}
			for (const node of list) {
				if (!node?.id) continue;
				const declared = Array.isArray(node.dependsBy) ? node.dependsBy : [];
				const derived = dependsByMap[node.id] ?? [];
				node.dependsBy = [...new Set([...declared, ...derived])];
			}
			const dependencies = { byId: dependencyById };
			const parentIds = new Set();
			for (const node of listView) if (listView.some((child) => child.parentId === node.id)) parentIds.add(node.id);
			const toggle = (id) => {
				const next = new Set(collapsed);
				if (next.has(id)) next.delete(id);
				else next.add(id);
				setCollapsed(next);
			};
			// m21.1.1：筛选变化时把命中项的祖先从 collapsed 里移除一次（不是渲染期豁免），之后用户点击说了算。
			const autoExpand = (ids) => {
				setCollapsed((prev) => {
					const next = new Set(prev);
					let changed = false;
					for (const id of ids) if (next.delete(id)) changed = true;
					return changed ? next : prev;
				});
			};
			const expandAll = () => setCollapsed(new Set());
			const collapseAll = () => setCollapsed(new Set(parentIds));
			const [attachmentViewer, setAttachmentViewer] = React.useState(null);
			const panelContentRef = React.useRef(null);
			const attachmentViewerOpenRef = React.useRef(false);
			const attachmentViewerRestoreRef = React.useRef(null);
			const viewerItemsNow = attachmentViewerItemsOf(attachmentDisplayModelOf({ attachments: attachmentFiles, refs: detail?.refInfo ?? [] }));
			const attachmentViewerIndexNow = attachmentViewer && Number.isInteger(Number(attachmentViewer.index)) ? Number(attachmentViewer.index) : -1;
			const activeAttachmentViewerItem = attachmentViewerIndexNow >= 0 ? viewerItemsNow[attachmentViewerIndexNow] ?? null : null;
			const attachmentViewerOpen = Boolean(activeAttachmentViewerItem);
			attachmentViewerOpenRef.current = attachmentViewerOpen;
			const attachmentViewerNarrow = containerWidth < 900;
			const openAttachmentViewer = (index, item) => {
				const i = Number(index);
				if (!Number.isInteger(i) || i < 0 || !viewerItemsNow[i]) return;
				const body = typeof document !== "undefined" ? document.querySelector("[data-moss-drawer-body]") : null;
				attachmentViewerRestoreRef.current = { key: viewerItemsNow[i].key, scrollTop: Number(body?.scrollTop) || 0 };
				setAttachmentViewer({ index: i });
			};
			const changeAttachmentViewerIndex = (nextIndex) => {
				setAttachmentViewer((current) => {
					if (!current) return current;
					const items = attachmentViewerItemsOf(attachmentDisplayModelOf({ attachments: attachmentFiles, refs: detail?.refInfo ?? [] }));
					const max = Math.max(0, items.length - 1);
					const index = Math.min(max, Math.max(0, Number(nextIndex) || 0));
					return index === current.index ? current : { index };
				});
			};
			const closeAttachmentViewer = () => setAttachmentViewer(null);
			React.useEffect(() => {
				if (attachmentViewer) return;
				const restore = attachmentViewerRestoreRef.current;
				if (!restore) return;
				attachmentViewerRestoreRef.current = null;
				const body = typeof document !== "undefined" ? document.querySelector("[data-moss-drawer-body]") : null;
				if (body) body.scrollTop = restore.scrollTop;
				if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
					const rows = Array.from(document.querySelectorAll("[data-moss-viewer-key]"));
					const origin = rows.find((el) => el?.getAttribute?.("data-moss-viewer-key") === restore.key);
					try { origin?.focus?.(); } catch { /* ignore */ }
				}
			}, [attachmentViewer]);
			React.useEffect(() => {
				const element = panelContentRef.current;
				if (!element) return;
				try {
					element.inert = Boolean(attachmentViewerOpen);
					if (attachmentViewerOpen) element.setAttribute("inert", "");
					else element.removeAttribute("inert");
				} catch { /* ignore */ }
			}, [attachmentViewerOpen]);
			React.useEffect(() => {
				if (attachmentViewer && !activeAttachmentViewerItem) setAttachmentViewer(null);
			}, [attachmentViewer, activeAttachmentViewerItem]);
			let body;
			if (state.kind === "loading") {
				body = h("div", { key: "pending", style: styles.empty }, "正在读取任务…");
			} else if (state.kind === "error") {
				body = h(
					"div",
					{ key: "content", style: styles.bodyContent },
					h(TaskList, { key: "list", nodes: undefined, error: state.message, errorCode: state.errorCode ?? null, errorRaw: state.errorRaw ?? null, onRetry: () => runRefresh("list"), flows: state.flows ?? null, kindLabels: state.kindLabels ?? null, view, collapsed, onToggle: toggle, onAutoExpand: autoExpand, onViewChange: setView, onExpandAll: expandAll, onCollapseAll: collapseAll, onAction: perform, actionError, onSelect: openDetail, selectedId: selected?.id ?? null, rowTriggerMode: drawerLayout.mode, filter, onFilter: setFilter, listWidth: containerWidth, mobile: mobilePhone, activityFilters, onActivityFiltersChange: setActivityFilters, onDiscussionAction: requestDiscussionPrepare, discussionBusy })
				);
			} else {
				const { counts, aggregate, container, work } = state.data;
				const empty = !counts || counts.total === 0;
				// 主卡三项（m0.63.276）：在做 / 待办只数**工种节点**；容器另列在次行。
				// `aggregate.inProgressLeaves` 是结构叶子口径，与 `work.inprocess` 不是一回事，别互相顶替。
				const doingCount = work ? (work.inprocess ?? 0) : (aggregate?.inProgressLeaves ?? 0);
				const todoCount = work ? (work.todo ?? 0) : (aggregate?.pending ?? 0);
				const emptyContainers = container?.empty ?? 0;
				const heroGridStyle = containerWidth >= HERO_GRID_MIN_WIDTH ? styles.heroGrid : { ...styles.heroGrid, ...styles.heroGridNarrow };
				body = h(
					"div",
					{ key: "content", style: styles.bodyContent },
					empty || mobilePhone
						? null
						: h(
								"div",
								null,
								h(
									"div",
									{ style: heroGridStyle },
									h("div", { style: styles.heroCard, "data-moss-metric": "workInprocess" }, h("div", { style: styles.heroLabel }, "在做"), h("div", { style: styles.heroValue }, String(doingCount))),
									h("div", { style: styles.heroCard, "data-moss-metric": "workTodo" }, h("div", { style: styles.heroLabel }, "待办"), h("div", { style: styles.heroValue }, String(todoCount))),
									h("div", { style: styles.heroCard, "data-moss-metric": "stuck" }, h("div", { style: styles.heroLabel }, "阻塞"), h("div", { style: styles.heroValue }, String(aggregate?.stuck ?? 0))),
									h("div", { style: styles.heroCard, "data-moss-metric": "processed" }, h("div", { style: styles.heroLabel }, "已处理"), h("div", { style: styles.heroValue }, String(aggregate?.processed ?? 0))),
									h("div", { style: styles.heroCard, "data-moss-metric": "container" }, h("div", { style: styles.heroLabel }, "容器"), h("div", { style: styles.heroValue }, String(container?.total ?? 0))),
									h("div", { style: styles.heroCard, "data-moss-metric": "emptyContainer" }, h("div", { style: styles.heroLabel }, "空容器"), h("div", { style: styles.heroValue }, String(emptyContainers)))
								)
							),
					h(TaskList, { key: "list", dependencies, nodes: list, error: state.listError, errorCode: state.listErrorCode ?? null, errorRaw: state.listErrorRaw ?? null, onRetry: () => runRefresh("list"), flows: state.flows ?? null, kindLabels: state.kindLabels ?? null, view, collapsed, onToggle: toggle, onAutoExpand: autoExpand, onViewChange: setView, onExpandAll: expandAll, onCollapseAll: collapseAll, onAction: perform, actionError, compact, onSelect: openDetail, selectedId: selected?.id ?? null, rowTriggerMode: drawerLayout.mode, filter, onFilter: setFilter, listWidth: containerWidth, mobile: mobilePhone, activityFilters, onActivityFiltersChange: setActivityFilters, onDiscussionAction: requestDiscussionPrepare, discussionBusy, delayWarnings: state.data?.delayWarnings ?? null })
				);
			}

			// 静默（自动）刷新失败时的提示：只加一条横幅，不替换 body、不卸载任何子组件。
			// m0.63.151：这块板有没有本面板没识别的口径。**只报警，不猜测**——
			// 把 review 猜成 inprocess、把 blocked:true 当没受阻，都是拿假信息骗用户。
			const boardTraits = state.kind === "ok" ? boardTraitsOf(state.list) : { statuses: [], blockedFields: [] };
			const boardWarningNote = boardTraits.statuses.length === 0 && boardTraits.blockedFields.length === 0
				? null
				: h(
						"div",
						{ "data-moss-board-warning": true, "data-moss-unknown-statuses": boardTraits.statuses.join(","), "data-moss-unknown-blocked-fields": boardTraits.blockedFields.join(","), style: styles.boardWarning },
						boardTraits.statuses.length > 0
							? h("div", null, `⚠ 本面板未识别的状态值 ${boardTraits.statuses.length} 种：${boardTraits.statuses.join("、")} —— 按原值显示，不做归类`)
							: null,
						boardTraits.blockedFields.length > 0
							? h("div", null, `⚠ 另有表示受阻的字段未被本面板纳入统计：${boardTraits.blockedFields.join("、")}`)
							: null
					);

			const softErrorText = state.kind === "ok" && state.softError ? taskUserErrorTextOf(state.softErrorRaw ?? state.softError, state.softErrorCode ?? "", "list") : null;
			const softErrorNote = state.kind === "ok" && softErrorText
				? h("div", { key: "soft-error", style: { ...styles.listError, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }, role: "status", "data-moss-soft-error": true, "data-moss-error-code": state.softErrorCode || undefined, "data-moss-error-raw": state.softErrorRaw || undefined },
					h("span", { style: { flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" } }, `自动刷新失败（显示上一次数据）：${softErrorText}`),
					typeof onRefresh === "function" || typeof onSoftRefresh === "function" ? h("button", { type: "button", "data-moss-soft-retry": true, "aria-label": "重试刷新任务列表", "aria-busy": softRetrying ? "true" : undefined, style: styles.listRetryButton, onClick: () => { runRefresh("soft"); } }, softRetrying ? "重试中…" : "重试") : null
				)
				: null;

			const drawerNode = selected
				? drawerShellOf(drawerLayout, h(DetailDrawer, {
						detail: detailView,
						// 详情响应与列表响应各带一份阶段展示表（m0.95.7）：抽屉里的状态词与列表同一词形。
						flows: (detailView?.flows ?? null),
						// kind 显示名两张表（m0.98.4）：详情响应同样带一份，缺省回落内建默认。
						kindLabels: (detailView?.kindLabels ?? null),
						onOpenViewer: openAttachmentViewer,
						onLoadMoreEvents: loadMoreEvents,
						moreLoading: moreEvents.loading === true,
						loading: detailLoading,
						error: detailError,
						layout: drawerLayout,
						viewportWidth: containerWidth,
						dragX,
						onSwipeStart,
						onSwipeMove,
						onSwipeEnd,
						reason: reasonDraft,
						onReason: setReasonDraft,
						comment: commentDraft,
						onComment: setCommentDraft,
						onCommentSubmit: (id) => runComment(id),
						commentSaved,
			blockReasonOpen,
			onToggleBlockReason: setBlockReasonOpen,
			detailOpen,
			onToggleDetail: setDetailOpen,
			eventsOpen,
			onToggleEvents: setEventsOpen,
			unblockReason: unblockReasonDraft,
			onUnblockReason: setUnblockReasonDraft,
						// 验收（m0.63.239）：详情页的按钮只打开共享确认框，intent 决定默认焦点（驳回入口 → 驳回）。
						onAccept: () => openReviewDialog("accept"),
						onReject: () => openReviewDialog("reject"),
						onClose: closeDetail,

						onUnblock: (id) => runBlockAction(id, false),

						onOpenRef: openRefMaterial,
						dependencies,
						onBlock: (id) => runBlockAction(id, true),
						attachments: attachmentFiles,

						attachmentError,
						onOpenAttachment: openAttachment,
						attachmentTagLibrary: attachmentTagLibraryViewOf(detail?.tagLibrary ?? attachmentTagLibrary),
						onOpenNode: (id) => openDetail(id, selected?.sessionId),
					actionError: detailActionError,
					hint: detailHint
				}), closeDetail)
				: null;
			// 验收确认框（m0.63.239）：与行内共用同一个渲染函数 —— 入口不同（抽屉按钮 / 行内 icon），框只有一个。
			const reviewDialogNode = reviewDialog
				? h(PanelLayer, null, reviewDialogOf({
					id: reviewDialog.id,
					title: reviewDialog.title,
					refs: reviewDialog.refs,
					note: reviewDialog.note,
					intent: reviewDialog.intent,
					submitting: reviewDialog.submitting,
					error: reviewError,
					// 下一验收人（m34.5）：详情页的入口用当前抽屉里的节点（含 kind）
					node: detail?.node ?? null,
					next: reviewDialog.next ?? null,
					onNext: (value) => setReviewDialog((cur) => (cur ? { ...cur, next: value } : cur)),
					onNote: (value) => setReviewDialog((cur) => (cur ? { ...cur, note: value } : cur)),
					onCancel: () => setReviewDialog(null),
					onAccept: () => submitReview("accept"),
					onReject: () => submitReview("reject")
				}))
				: null;
			const discussionOverlayOpen = discussionOpen === true && cooperativeAvailable === true && Boolean(cooperativeSession);
			const basePanelStyle = (attachmentViewerOpen || discussionOverlayOpen)
				? { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, minWidth: 0, boxSizing: "border-box", margin: compact ? "-10px -12px" : "-20px -24px", padding: 0 }
				: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, minWidth: 0 };
			const viewerOverlayNode = activeAttachmentViewerItem
				? h("div", {
					key: "attachment-viewer-overlay",
					style: styles.attachmentViewerOverlay,
					"data-moss-viewer-overlay": true,
					role: "dialog",
					"aria-modal": "true",
					"aria-label": "附件预览"
				},
					h(AttachmentViewer, {
						key: "attachment-viewer",
						item: activeAttachmentViewerItem,
						items: viewerItemsNow,
						index: attachmentViewerIndexNow,
						total: viewerItemsNow.length,
						nodeId: selected?.id ?? detail?.node?.id ?? null,
						sessionId: selected?.sessionId ?? sessionId ?? null,
						narrow: attachmentViewerNarrow,
						onIndexChange: changeAttachmentViewerIndex,
						onClose: closeAttachmentViewer
					}))
				: null;
			const coopActive = coopEnabled === true && coopStatus === "ready";
			const coopBusy = coopStatus === "loading" || coopSaving;
			const coopTtlMinutes = Math.max(1, Math.round((Number.isFinite(Number(coopTtlMs)) && Number(coopTtlMs) > 0 ? Number(coopTtlMs) : COOPERATIVE_DEFAULT_TTL_MS) / 60000));
			const coopRemaining = coopActive ? cooperativeRemainingMsOf(coopExpiresAt, coopNow) : null;
			const coopRemainingMinutes = coopRemaining === null ? null : Math.max(0, Math.ceil(coopRemaining / 60000));
			const coopBaseTitle = coopStatus === "loading" ? "协同模式：正在读取状态…" : coopSaving ? "协同模式：正在保存…" : coopActive ? `协同模式已开启：开启后 ${coopTtlMinutes} 分钟无新用户消息自动关闭${coopRemainingMinutes === null ? "" : `（剩余约 ${coopRemainingMinutes} 分钟）`}` : `协同模式已关闭：开启后 ${coopTtlMinutes} 分钟无新用户消息自动关闭`;
			const coopTitle = coopError ? `${coopBaseTitle}；${coopError}` : coopBaseTitle;
			const coopAriaLabel = coopActive ? "协同模式（已开启）" : coopStatus === "loading" ? "协同模式（正在读取）" : coopSaving ? "协同模式（正在保存）" : "协同模式（已关闭）";
			const coopDescription = coopError || `开启后 ${coopTtlMinutes} 分钟无新用户消息自动关闭`;
			const discussionEntry = discussionEntryPlanOf(discussionState, cooperativeAvailable);
			const discussionEntryNode = discussionEntry.visible ? h("button", {
				ref: discussionEntryRef,
				type: "button",
				"data-moss-discussion-entry": true,
				"data-moss-discussion-mode": discussionEntry.mode,
				"data-moss-discussion-pending": discussionEntry.pendingCount > 0 ? "true" : "false",
				"aria-haspopup": "dialog",
				"aria-expanded": discussionOpen,
				"aria-label": discussionEntry.ariaLabel,
				title: discussionEntry.title,
				disabled: discussionEntry.disabled === true,
				style: { ...styles.cooperativeButton, opacity: discussionEntry.disabled === true ? 0.56 : 1, cursor: discussionEntry.disabled === true ? "default" : "pointer" },
				onClick: () => { if (discussionEntry.disabled === true) return; setDiscussionOpen(true); }
			},
				h("span", { "data-moss-discussion-entry-label": true }, DISCUSSION_ENTRY_TEXT),
				discussionEntry.badge ? h("span", { "data-moss-discussion-badge": true, "aria-hidden": "true" }, discussionEntry.badge) : null
			) : null;
			const discussionToastNode = discussionToast ? h("div", {
				role: discussionToast.kind === "error" ? "alert" : "status",
				"aria-live": discussionToast.kind === "error" ? "assertive" : "polite",
				"data-moss-discussion-toast": true,
				"data-moss-discussion-toast-kind": discussionToast.kind
			},
				h("span", { "data-moss-discussion-toast-text": true }, discussionToast.text),
				h("button", { type: "button", "data-moss-discussion-toast-close": true, "aria-label": "关闭提示", onClick: dismissDiscussionToast }, "✕")
			) : null;
			const coopFeedbackNode = coopFeedback ? h(
				"div",
				{
					role: "status",
					"aria-live": "polite",
					"aria-atomic": "true",
					"data-moss-cooperative-feedback": true,
					"data-moss-cooperative-feedback-kind": coopFeedback.kind,
					"data-moss-cooperative-feedback-id": coopFeedback.id,
					onMouseEnter: onCoopFeedbackEnter,
					onMouseLeave: onCoopFeedbackLeave,
					onFocus: onCoopFeedbackFocus,
					onBlur: onCoopFeedbackBlur
				},
				h("span", { "aria-hidden": "true", "data-moss-cooperative-feedback-mark": true }, coopFeedback.mark),
				h(
					"div",
					{ "data-moss-cooperative-feedback-content": true },
					h("div", { "data-moss-cooperative-feedback-title": true }, coopFeedback.title),
					h("div", { "data-moss-cooperative-feedback-desc": true }, coopFeedback.description),
					coopFeedback.meta ? h("div", { "data-moss-cooperative-feedback-meta": true }, coopFeedback.meta) : null,
					h("div", { "data-moss-cooperative-feedback-quote": true }, `注入原文：${coopFeedback.quote}`)
				),
				h("button", { type: "button", "data-moss-cooperative-feedback-close": true, "aria-label": "关闭协同模式提示", title: "关闭提示", onClick: dismissCoopFeedback }, "×")
			) : null;
			const eventFilterSummaryText = eventSelection.length === 0 || eventSummary.all ? "全部" : eventSelection.length === 1 ? eventSummary.label : `${eventSelection.length}项`;
			const eventModeLabel = `事件 · ${eventFilterSummaryText}`;
			const eventModeTitle = eventSummary.title;
			const eventModeAria = `事件视图；${eventSummary.aria}`;
			const eventCaretAria = `筛选事件类型（当前${eventSummary.selectedCount === 0 ? "全部事件" : eventSummary.all ? "全部 12 项已选" : `已选 ${eventSummary.selectedCount} 项：${eventSummary.short}`}）`;
			const eventChevronGlyph = h("svg", { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true", focusable: "false", "data-moss-event-mode-caret": true }, h("path", { d: "M2.5 4.25 6 7.75 9.5 4.25", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" }));
			const showSettingsGear = !selected && !attachmentViewerOpen;
			const settingsGearIcon = h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false" },
				h("circle", { cx: 12, cy: 12, r: 3.2 }),
				h("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" })
			);
			return h(
				PanelPortalContext.Provider,
				{ value: rootRef },
				h(
				"div",
				{
					ref: rootRef,
					style: compact ? { ...styles.root, padding: "10px 12px" } : styles.root,
					"data-moss-tasks-root": true,
					"data-moss-panel": true,
					"data-moss-viewer-open": attachmentViewerOpen ? "true" : undefined,
					"data-moss-discussion-open": discussionOverlayOpen ? "true" : undefined,
					"data-moss-drawer-open": selected ? "true" : undefined,
					"data-moss-drawer-mode": selected ? drawerLayout.mode : undefined,
					"data-moss-settings-open": settingsOpen ? "true" : undefined
				},
				h("div", { ref: panelContentRef, style: basePanelStyle, "data-moss-panel-content": true, "aria-hidden": attachmentViewerOpen || settingsOpen || discussionOverlayOpen ? "true" : undefined, inert: attachmentViewerOpen || settingsOpen || discussionOverlayOpen ? "" : undefined },
				h(
					"div",
					{ style: compact ? { ...styles.header, marginBottom: "8px" } : styles.header },
					cooperativeAvailable ? h(
						"div",
						{ "data-moss-discussion-left": true, style: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flexWrap: "wrap" } },
						h(
							"button",
							{
								type: "button",
								"data-moss-cooperative-toggle": true,
								"data-moss-cooperative-root": cooperativeSession,
								"data-moss-cooperative-on": coopActive ? "true" : "false",
								"data-moss-cooperative-loading": coopStatus === "loading" ? "true" : "false",
								"data-moss-cooperative-saving": coopSaving ? "true" : "false",
								"aria-pressed": coopActive,
								"aria-busy": coopBusy ? "true" : undefined,
								disabled: coopBusy,
								"aria-label": coopAriaLabel,
								"aria-description": coopDescription,
								title: coopTitle,
								style: { ...styles.cooperativeButton, opacity: coopBusy ? 0.9 : 1, cursor: coopBusy ? "default" : "pointer" },
								onClick: onCooperativeToggle
							},
							h("span", { "data-moss-cooperative-sheen": true, ref: coopSheenRef, "aria-hidden": "true", style: { opacity: coopActive && !reduceMotion ? 1 : 0, transition: coopActive && !reduceMotion ? "opacity 180ms ease" : "none" } }),
							h("span", { "data-moss-cooperative-label": true, style: styles.cooperativeLabel }, "协同模式")
						),
						discussionEntryNode
					) : null,
					h(
						"div",
						{ style: styles.headerControls, "data-moss-controls": true },
						h(React.Fragment, null,
							h("button", { type: "button", "data-moss-mode": "board", "aria-pressed": panelView === "board", style: panelView === "board" ? { ...styles.button, ...styles.buttonActive } : styles.button, onClick: () => { setEventMenuOpen(false); setPanelView("board"); } }, "任务"),
							h("div", { ref: eventFilterWrapRef, style: { ...styles.activityWrap, ...(panelView === "events" ? styles.activityWrapActive : {}), flex: "0 1 auto", maxWidth: "100%", minWidth: 0, height: "28px", borderRadius: "4px" }, "data-moss-events-filter-wrap": true },
								h("button", {
									type: "button",
									"data-moss-mode": "events",
									"data-moss-events-filter-main": true,
									"aria-pressed": panelView === "events",
									"aria-label": eventModeAria,
									title: eventModeTitle,
									style: { ...buttonBase, flex: "1 1 auto", maxWidth: "100%", minWidth: 0, height: "auto", alignSelf: "stretch", margin: "-1px 0 -1px -1px", padding: "0 6px 0 12px", border: "none", borderRadius: "4px 0 0 4px", background: "transparent", color: "inherit", fontWeight: "inherit", gap: "4px", justifyContent: "flex-start" },
									onClick: () => { setPanelView("events"); }
								},
									h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: "0 1 auto" }, "data-moss-event-mode-label": true }, eventModeLabel)
								),
								h("button", {
									type: "button",
									ref: eventFilterTriggerRef,
									"data-moss-events-filter-caret": true,
									"data-moss-events-filter-count": eventSelection.length,
									"data-moss-events-filter-mode": eventSelection.length === 0 ? "all" : eventSummary.all ? "all-selected" : "selected",
									"aria-haspopup": "menu",
									"aria-expanded": eventMenuOpen && panelView === "events",
									"aria-controls": "moss-event-type-filter-menu",
									"aria-label": eventCaretAria,
									title: `${eventSummary.title}；点击${eventMenuOpen && panelView === "events" ? "收起" : "展开"}事件类型筛选`,
									style: { ...buttonBase, flex: "0 0 32px", width: "32px", minWidth: "32px", height: "auto", alignSelf: "stretch", margin: "-1px -1px -1px 0", padding: 0, border: "none", borderRadius: "0 4px 4px 0", background: "transparent", color: "inherit", fontWeight: "inherit", gap: 0, position: "relative" },
									onClick: onEventCaretClick,
									onKeyDown: onEventCaretKeyDown
								},
									h("span", { "aria-hidden": "true", style: { ...styles.activityChevron, flex: "none", transform: eventMenuOpen && panelView === "events" ? "rotate(180deg)" : "none" }, "data-moss-event-mode-caret": true }, eventChevronGlyph)
								),
								eventMenuOpen && panelView === "events" ? h("div", {
									ref: eventMenuRef,
									id: "moss-event-type-filter-menu",
									role: "menu",
									"aria-label": "筛选事件类型",
									"data-moss-events-menu": true,
									style: { ...styles.activityPopover, position: "fixed", ...(eventMenuPos ? { left: eventMenuPos.left, top: eventMenuPos.top, width: eventMenuPos.width, maxWidth: "none", maxHeight: eventMenuPos.maxHeight } : {}), right: "auto", padding: "10px", gap: "8px", borderRadius: "6px", overflowY: "auto" },
									onKeyDown: onEventMenuKeyDown
								},
									h("div", { style: styles.eventsMenuHeader, "data-moss-events-menu-header": true },
										h("span", { style: { ...styles.configNote, flex: "1 1 auto", minWidth: 0 }, "data-moss-events-menu-title": true }, "事件类型"),
										h("button", { type: "button", "data-moss-events-select-all": true, "data-moss-events-action": true, style: { ...styles.button, height: undefined, padding: undefined, fontSize: undefined, lineHeight: undefined, background: undefined, border: undefined, color: undefined }, disabled: eventSelection.length === EVENT_TYPE_FILTER_OPTIONS.length, onClick: () => setEventTypeSelection([...EVENT_TYPE_FILTER_IDS]) }, "全选"),
										h("button", { type: "button", "data-moss-events-clear": true, "data-moss-events-action": true, style: { ...styles.button, height: undefined, padding: undefined, fontSize: undefined, lineHeight: undefined, background: undefined, border: undefined, color: undefined }, disabled: eventSelection.length === 0, onClick: () => setEventTypeSelection([]) }, "清空")
									),
									h("div", { style: styles.eventsOptionGrid, "data-moss-events-option-grid": true },
										EVENT_TYPE_FILTER_OPTIONS.map((option) => {
											const checked = eventSelection.includes(option.id);
											const tone = recordMetaOf(option.id === "other" ? "skipped" : option.id).tone;
											return h("button", {
												key: option.id,
												type: "button",
												role: "menuitemcheckbox",
												"aria-checked": checked,
												"data-moss-events-type": option.id,
												"data-moss-events-option": option.id,
												"data-moss-events-selected": checked ? "true" : "false",
												"data-moss-events-query-types": option.types.join(","),
												style: { ...styles.activityOption, background: undefined, color: undefined, border: undefined, fontWeight: undefined, flex: "0 0 auto", width: "auto", minWidth: 0, maxWidth: "100%", height: "30px", minHeight: "30px", padding: "6px 9px", gap: "5px", borderRadius: "6px" },
												onClick: () => setEventTypeSelection((prev) => toggleEventTypeFilter(prev, option.id))
											},
												h("span", { "aria-hidden": "true", "data-moss-event-chip-dot": true, style: { background: tone.fg } }),
												h("span", { style: { ...styles.activityOptionLabel, flex: "0 0 auto", overflow: "visible", whiteSpace: "nowrap" }, "data-moss-event-chip-label": option.id }, option.label),
												checked ? h("span", { "aria-hidden": "true", "data-moss-events-checkmark": true }, "✓") : null
											);
										})
									)
								) : null
							),
							compact
						? h("button", { type: "button", "aria-label": "刷新", style: styles.button, onClick: () => runRefresh("manual") }, "↻")
						: h("button", { type: "button", style: styles.button, onClick: () => runRefresh("manual") }, "刷新")
						)
					)
				),
					coopError ? h("div", { role: "alert", "data-moss-cooperative-error": true, style: { color: color.danger, margin: "-4px 0 8px" } }, coopError) : null,
					coopFeedbackNode,
					discussionToastNode,
								h("div", { key: "panel-body", ref: panelBodyRef, tabIndex: -1, "aria-label": "任务面板内容区", style: { ...styles.body, outline: "none" }, "data-moss-body": true },
					softErrorNote,
					boardWarningNote,
					panelView === "events"
						? h(EventStreamView, { key: "events", sessionId, flows: state.flows ?? null, kindLabels: state.kindLabels ?? null, typeSelection: eventTypeSelection, onOpenNode: (id) => openDetail(id, selected?.sessionId) })
						: body),
				drawerNode,
				reviewDialogNode,
				compact && !showSettingsGear ? null : h(
					"div",
					{ style: styles.panelFooter, "data-moss-panel-footer": true },
					!compact ? h("div", { style: { ...styles.footer, ...styles.panelFooterHint }, "data-moss-panel-footer-hint": true }, "每 5 秒自动刷新，窗口获得焦点时也会刷新。") : null,
					showSettingsGear ? h("button", {
						ref: settingsGearRef,
						type: "button",
						"data-moss-open-settings": true,
						"aria-label": "MOSS 团队设置",
						"aria-haspopup": "dialog",
						"aria-expanded": settingsOpen ? "true" : "false",
						title: "MOSS 团队设置",
						style: styles.settingsGear,
						onClick: () => setSettingsOpen(true)
					}, settingsGearIcon) : null
				)),
				viewerOverlayNode,
				discussionOpen && cooperativeAvailable && cooperativeSession ? h(DiscussionBoardDialog, {
					key: `discussion-${cooperativeSession}`,
					sessionId: cooperativeSession,
					onClose: () => {
						setDiscussionOpen(false);
						try { setTimeout(() => { try { discussionEntryRef.current?.focus?.(); } catch { /* ignore */ } }, 0); } catch { /* ignore */ }
					}
				}) : null,
				settingsOpen ? h("div", { style: styles.settingsOverlay, "data-moss-settings-overlay": true },
					h(SettingsSection, { ctx: panelSettingsCtx, overlay: true, panelWidth: containerWidth, onClose: () => setSettingsOpen(false) })
				) : null
				)
			);
		}

		function Panel() {
			const store = getSummaryStore("global");
			const [state, refresh, refreshSoft] = useSummaryStore(store);
			return h(PanelBoundary, null, h(SummaryView, { state, onRefresh: refresh, onSoftRefresh: refreshSoft, sessionId: null }));
		}

		/** 会话面板入口（m0.63.400）：**本组件自身不调用任何 hook**。
		 *  切换会话时 sessionId / store / 注入的 useSessions 都会变，而「读预设」那一步必须调 hook；
		 *  于是按「有没有 useSessions」分成两个子组件 —— React 按组件类型各记一条 hook 链，
		 *  类型之间不比较数量，同一类型的每次渲染数量恒定，切换面板就不会再撞 #310。
		 *  tab 类型是按 kind 全局注册的（无法按会话注册），所以「按预设隐藏」只能在 body 兜底：
		 *  槽位标准 kit 给每个 entry 都提供全局 useSessions，用它读本会话的 agentPreset。 */
		function SessionPanel({ sessionId, store, useSessions }) {
			if (!sessionId || !store) return null;
			if (typeof useSessions === "function") return h(SessionPanelWithPreset, { sessionId, store, useSessions });
			return h(SessionPanelWithoutPreset, { sessionId, store });
		}

		/** 读不到会话投影（服务缺失）时的隐藏说明：老 moss-team 会话的面板**不能因为读不到就关掉**，
		 *  所以这一支落在「放行」那一侧，等到真读到非 moss-team 预设再隐藏。 */
		function presetHiddenNode(sessionId, reason) {
			return h(
				"div",
				{ style: { padding: "16px", color: color.caption, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.prose }, "data-moss-preset-hidden": reason, "data-moss-tasks-session": sessionId },
				h("div", null, "当前模式不提供 MOSS 团队任务面板。"),
				h("div", null, "团队面板只在「moss-team」预设的会话里出现；其它预设（含协议模式、标准模式）不显示。")
			);
		}

		/** 有会话投影读取器时：无条件调用它一次读本会话的 agentPreset，再按预设决定显示面板还是隐藏说明。 */
		function SessionPanelWithPreset({ sessionId, store, useSessions }) {
			const sessionView = useSessions((state) => ({ preset: presetOfSessionState(state, sessionId), cooperativeRootId: cooperativeRootIdOf({ sessionId, sessions: state }) }));
			const preset = sessionView?.preset;
			const plan = panelPresetPlan({ preset, readerAvailable: true });
			if (!plan.allow) return presetHiddenNode(sessionId, plan.reason);
			return h(SessionPanelBody, { sessionId, store, cooperativeRootId: sessionView?.cooperativeRootId });
		}

		/** 没有读取器：`readerAvailable=false` 一律放行，交给 body 兜底（老会话的面板不能被关掉）。 */
		function SessionPanelWithoutPreset({ sessionId, store }) {
			return h(SessionPanelBody, { sessionId, store });
		}

		/** 面板兜底（m0.63.251）：**任何渲染异常只替换面板自己的内容**，不黑整块面板。
		 *  用 class 是 React 的硬要求 —— error boundary 只有 getDerivedStateFromError / componentDidCatch 两个入口，
		 *  函数组件没有。这里只负责「让人看得见」：一句 message + 刷新；黑屏连哪里错了都看不到。 */
		class PanelBoundary extends React.Component {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error };
			}
			render() {
				const error = this.state?.error ?? null;
				if (!error) return this.props.children ?? null;
				const message = String(error?.message ?? error);
				// 样式全复用既有键（title 用 modalTitle、message 用 listError、提示用 hint）：
				// 兜底是「让人看见」，不是新视觉；新增带字号的 style 键会破坏样式护栏（test-tasks-review-ui）。
				return h(
					"div",
					{ style: { boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "8px", padding: "16px" }, "data-moss-panel-error": true, role: "alert" },
					h("div", { style: styles.modalTitle }, "面板出错了"),
					h("div", { style: { ...styles.listError, padding: 0, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }, "data-moss-panel-error-message": true }, message),
					h("div", { style: styles.hint }, "刷新后重试；若反复出现，把这句错误发给维护者。"),
					h("button", {
						type: "button",
						"data-moss-panel-reload": true,
						style: styles.button,
						onClick: () => { try { window.location.reload(); } catch { /* 没有 location 的宿主忽略 */ } }
					}, "刷新")
				);
			}
		}

		function SessionPanelBody({ sessionId, store, cooperativeRootId = undefined }) {
			const [state, refresh, refreshSoft] = useSummaryStore(store);
			const [claim, setClaim] = React.useState({ phase: "checking", pending: null, error: null, busy: false });
			React.useEffect(() => {
				if (!sessionId) { setClaim({ phase: "ready", pending: null, error: null, busy: false }); return undefined; }
				let alive = true;
				const check = async () => {
					try {
						const response = await fetch(`/workspace-team/claim-state?sessionId=${encodeURIComponent(sessionId)}`, { credentials: "same-origin", cache: "no-store" });
						const body = response && response.status === 200 ? await response.json().catch(() => null) : null;
						if (!alive || !body) return;
						if (body.ok === true && body.enabled === true && body.bound === false && body.pendingClaim && Array.isArray(body.pendingClaim.candidates) && body.pendingClaim.candidates.length > 0) {
							setClaim((previous) => (previous.busy ? previous : { phase: "pending", pending: body.pendingClaim, error: null, busy: false }));
						} else if (body.ok === true && (body.bound === true || body.enabled !== true || !body.pendingClaim)) {
							setClaim((previous) => (previous.busy ? previous : { phase: "ready", pending: null, error: null, busy: false }));
						}
					} catch { /* claim-state polling is best effort */ }
				};
				void check();
				const timer = window.setInterval(() => { void check(); }, 15000);
				return () => { alive = false; window.clearInterval(timer); };
			}, [sessionId]);
			const resolveClaim = async (route, payload, failPrefix) => {
				if (claim.busy || !claim.pending) return;
				setClaim((previous) => ({ ...previous, busy: true, error: null }));
				try {
					const response = await fetch(route, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(payload) });
					const body = await response.json().catch(() => null);
					if (response && response.ok && body && body.ok === true) {
						setClaim({ phase: "ready", pending: null, error: null, busy: false });
						try { refresh?.(); } catch { /* ignore */ }
						return;
					}
					const code = body && body.error && body.error.code ? body.error.code : (route.includes("create-own") ? "create_failed" : "claim_failed");
					setClaim((previous) => ({ ...previous, busy: false, error: failPrefix + code }));
				} catch { setClaim((previous) => ({ ...previous, busy: false, error: failPrefix + "网络错误" })); }
			};
			const pendingCard = claim.pending ? h("div", { className: "moss-migration-notice moss-claim-panel", "data-moss-claim-panel": "true" },
				h("span", { className: "moss-migration-copy" },
					h("span", { className: "moss-migration-title", "data-moss-claim-panel-text": "true" }, claim.error ? claim.error : "此目录有未接手的面板，是否接手？"),
					h("span", { className: "moss-migration-hint", "data-moss-claim-panel-hint": "true" }, "接手后由当前会话继续使用该面板；不接手则为当前会话新建独立面板。")
				),
				h("span", { className: "moss-migration-actions" },
					h("button", { type: "button", "data-moss-claim-panel-takeover": "true", className: "moss-migration-primary", disabled: claim.busy, onClick: () => { void resolveClaim("/workspace-team/claim", { sessionId, teamId: claim.pending.candidates[0].teamId, workspaceRoot: claim.pending.workspaceRoot || undefined }, "接手失败："); } }, claim.busy ? "接手…" : "接手"),
					h("button", { type: "button", "data-moss-claim-panel-dismiss": "true", className: "moss-migration-ghost", disabled: claim.busy, onClick: () => { void resolveClaim("/workspace-team/create-own", { sessionId, workspaceRoot: claim.pending.workspaceRoot || undefined }, "新建面板失败："); } }, "不接手")
				)
			) : null;
			return h(
				"div",
				{ style: { height: "100%", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }, "data-moss-tasks-session": sessionId },
				pendingCard
					? h("div", { style: { flex: "1 1 auto", minHeight: 0, overflow: "auto" }, "data-moss-claim-panel-wrap": "true" }, pendingCard)
					: claim.phase === "checking"
						? h("div", { style: { flex: "1 1 auto", minHeight: 0 }, "data-moss-claim-panel-checking": "true" })
						: h(PanelBoundary, null, h(SummaryView, { state, onRefresh: refresh, onSoftRefresh: refreshSoft, sessionId, cooperativeRootId }))
			);
		}

		function TabTitleWithSessions({ sessionId, useSessions }) {
			const preset = useSessions((state) => presetOfSessionState(state, sessionId));
			if (preset !== "moss-team") return null;
			return h("span", null, "MOSS Team");
		}
		function TabTitle({ sessionId, useSessions } = {}) {
			if (typeof useSessions === "function") return h(TabTitleWithSessions, { sessionId, useSessions });
			return h("span", null, "MOSS Team");
		}
		function MossGuideEntryCard({ title, description, useTabInfo }) {
			const tabInfo = typeof useTabInfo === "function" ? useTabInfo() : null;
			const open = () => {
				const actions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null;
				if (!actions) return;
				if (typeof actions.openTab === "function") actions.openTab(KIND, { replaceTab: true });
				if (typeof actions.close === "function") actions.close();
			};
			return h("button", { type: "button", className: "moss-guide-entry", "data-moss-guide-entry": KIND, onClick: open },
				h("span", { className: "moss-guide-entry-icon", "aria-hidden": "true" }, h(MossGlyph, { size: description === undefined ? 22 : 26 })),
				h("span", { className: "moss-guide-entry-text" },
					h("span", { className: "moss-guide-entry-title" }, typeof title === "string" && title ? title : "MOSS Team"),
					description === undefined ? null : h("span", { className: "moss-guide-entry-description" }, description)
				)
			);
		}
		function MossGuideEntryWithSessions({ sessionId, useSessions, title, description, useTabInfo }) {
			const preset = useSessions((state) => presetOfSessionState(state, sessionId));
			if (preset !== "moss-team") return h("span", { "data-moss-guide-hidden": true, style: { display: "none" } });
			return h(MossGuideEntryCard, { title, description, useTabInfo });
		}
		function MossGuideEntry({ sessionId, useSessions, title, description, useTabInfo } = {}) {
			if (typeof useSessions === "function" && typeof sessionId === "string") return h(MossGuideEntryWithSessions, { sessionId, useSessions, title, description, useTabInfo });
			return h(MossGuideEntryCard, { title, description, useTabInfo });
		}

		/** moss-team 入口图标（透明填充 M）：任务面板 guide 与设置导航共用。
		 *  源字形为单一填充路径；光学 viewBox 29 14 42 72 居中裁透明留白（源 100 画布，path d 原样保留）。
		 *  紫色主题：浅色 #7C3AED、暗色 #A78BFA，随宿主 color-scheme/暗色属性自动切换；背景透明，无描边/id/title/圆点。 */
		const MOSS_COMMANDER_BURN_LAYER_CLASSES = Object.freeze(["moss-commander-burn-layer moss-commander-burn-trail", "moss-commander-burn-layer moss-commander-burn-flame", "moss-commander-burn-layer moss-commander-burn-core", "moss-commander-burn-layer moss-commander-burn-rekindle"]);
		const MOSS_HERO_LAYER_CLASSES = Object.freeze(["moss-hero-layer moss-hero-fill", "moss-hero-layer moss-hero-glow", "moss-hero-layer moss-hero-edge", "moss-hero-layer moss-hero-edge-accent"]);
		function mossHeroDefsOf(key = "moss-hero-defs") {
			return h("defs", { key },
				h("linearGradient", { id: "mossHeroFillGrad", x1: "0", y1: "0", x2: "0.8", y2: "1" },
					h("stop", { offset: "0", stopColor: "#E0E7FF", stopOpacity: ".52" }),
					h("stop", { offset: ".42", stopColor: "#C4B5FD", stopOpacity: ".34" }),
					h("stop", { offset: "1", stopColor: "#7DD3FC", stopOpacity: ".18" })
				),
				h("linearGradient", { id: "mossHeroEdgeGrad", x1: "0", y1: "0", x2: "1", y2: "1" },
					h("stop", { offset: "0", stopColor: "#67E8F9" }),
					h("stop", { offset: ".34", stopColor: "#A78BFA" }),
					h("stop", { offset: ".68", stopColor: "#F0ABFC" }),
					h("stop", { offset: "1", stopColor: "#FDE68A" })
				),
				h("linearGradient", { id: "mossHeroEdgeBackGrad", x1: "1", y1: "1", x2: "0", y2: "0" },
					h("stop", { offset: "0", stopColor: "#FDE68A" }),
					h("stop", { offset: ".45", stopColor: "#F0ABFC" }),
					h("stop", { offset: "1", stopColor: "#67E8F9" })
				)
			);
		}
		function MossGlyph({ size = 16, className, burn = false, hero = false }) {
			const parts = [
				h("path", { fill: MOSS_GLYPH_FILL, d: MOSS_GLYPH_PATH_D }),
				...(burn === true ? MOSS_COMMANDER_BURN_LAYER_CLASSES.map((layerClass) => h("path", { key: layerClass, className: layerClass, d: MOSS_GLYPH_PATH_D })) : []),
				...(hero === true ? [mossHeroDefsOf(), ...MOSS_HERO_LAYER_CLASSES.map((layerClass) => h("path", { key: layerClass, className: layerClass, d: MOSS_GLYPH_PATH_D, pathLength: 100 }))] : []),
			];
			return h(
				"svg",
				{ width: size, height: size, viewBox: "29 14 42 72", "aria-hidden": "true", className, "data-moss-glyph": "entry" },
				...parts
			);
		}

		const SESSION_PRESET_ICON_SLOT = "sidebar.session.row.leading";
		const SESSION_PRESET_ICON_ID = "moss-team.session-preset-icon";
		const SESSION_ROW_BRIDGE_SLOT = "shell.overlay";
		const SESSION_ROW_BRIDGE_ID = "moss-team.session-row-bridge";
		const SESSION_ROW_BRIDGE_ORDER = 480;
		const SESSION_PRESET_ICON_LABEL = "MOSS 团队模式会话";
		const SESSION_PRESET_ICON_STYLE = Object.freeze({ flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", width: "16px", height: "20px", minWidth: "16px", maxWidth: "16px", overflow: "hidden", boxSizing: "border-box", pointerEvents: "none", userSelect: "none", color: "inherit" });
		const SESSION_BRIDGE_ICON_STYLE = "flex:none;display:inline-flex;align-items:center;justify-content:center;width:9.333px;height:16px;min-width:9.333px;max-width:9.333px;margin-left:5px;margin-right:calc(4px - var(--dsh-sidebar-label-gap, 6px));box-sizing:border-box;line-height:0;overflow:visible;pointer-events:none;user-select:none;";
		const SESSION_BRIDGE_SVG_STYLE = "display:block;width:9.333px;height:16px;max-width:none;flex:none;overflow:visible;";
		let sessionRowBridgeRegistered = false;
		let sessionRowBridgeMounts = 0;
		function mossTeamSessionIdKeyOf(state) {
			const byId = state?.byId;
			if (!byId || typeof byId !== "object") return "";
			const ids = [];
			for (const id of Object.keys(byId)) if (presetOfSessionState(state, id) === "moss-team") ids.push(id);
			return ids.sort().join("\n");
		}
		function mossTeamSessionIdsOf(state) {
			const key = mossTeamSessionIdKeyOf(state);
			return new Set(key ? key.split("\n") : []);
		}
		function MossSessionPresetIconMark() {
			return h("span", {
				style: SESSION_PRESET_ICON_STYLE,
				"aria-hidden": "true",
				title: SESSION_PRESET_ICON_LABEL,
				"data-moss-session-icon": "moss-team",
				"data-moss-session-icon-mode": "static",
				"data-moss-session-icon-source": "slot",
			}, h(MossGlyph, { size: 16 }));
		}
		function MossSessionPresetIconWithSessions({ sessionId, useSessions }) {
			const preset = useSessions((state) => presetOfSessionState(state, sessionId));
			if (preset !== "moss-team") return null;
			return h(MossSessionPresetIconMark);
		}
		function MossSessionPresetIcon({ sessionId, useSessions }) {
			if (sessionRowBridgeRegistered || sessionRowBridgeMounts > 0) return null;
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!sid || typeof useSessions !== "function") return null;
			return h(MossSessionPresetIconWithSessions, { sessionId: sid, useSessions });
		}
		function isBridgeSessionIcon(node) {
			return Boolean(node && node.nodeType === 1 && typeof node.getAttribute === "function" && node.getAttribute("data-moss-session-icon-mode") === "bridge");
		}
		function isBridgeSessionWordmark(node) {
			return Boolean(node && node.nodeType === 1 && typeof node.getAttribute === "function" && node.getAttribute("data-moss-team-wordmark-mode") === "bridge");
		}
		function isBridgeOwnedNode(node) {
			return isBridgeSessionIcon(node) || isBridgeSessionWordmark(node);
		}
		function createMossTeamWordmark(document, mode = "normal") {
			const leaderMode = mode === "commander" || mode === "hero" ? mode : "normal";
			const label = MOSS_TEAM_WORDMARK_LABELS[leaderMode];
			const wordmark = document.createElement("span");
			wordmark.setAttribute("data-moss-team-wordmark", label);
			wordmark.setAttribute("data-moss-team-wordmark-mode", "bridge");
			wordmark.setAttribute("data-moss-leader-mode", leaderMode);
			wordmark.setAttribute("aria-hidden", "true");
			const ink = document.createElement("span");
			ink.setAttribute("data-moss-team-wordmark-ink", label);
			ink.setAttribute("aria-hidden", "true");
			ink.textContent = label;
			wordmark.appendChild(ink);
			return wordmark;
		}
		function createMossSessionBridgeIcon(document, state) {
			const icon = document.createElement("span");
			icon.setAttribute("data-moss-session-icon", "moss-team");
			icon.setAttribute("data-moss-session-icon-mode", "bridge");
			icon.setAttribute("data-moss-session-icon-state", typeof state === "string" && state ? state : "idle");
			icon.setAttribute("aria-hidden", "true");
			icon.setAttribute("title", SESSION_PRESET_ICON_LABEL);
			icon.style.cssText = SESSION_BRIDGE_ICON_STYLE;
			const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
			svg.setAttribute("viewBox", "29 14 42 72");
			svg.setAttribute("width", "9.333");
			svg.setAttribute("height", "16");
			svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
			svg.setAttribute("aria-hidden", "true");
			svg.setAttribute("focusable", "false");
			svg.setAttribute("data-moss-glyph", "session");
			svg.style.cssText = SESSION_BRIDGE_SVG_STYLE;
			const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
			path.setAttribute("d", MOSS_GLYPH_PATH_D);
			path.setAttribute("fill", MOSS_GLYPH_FILL);
			path.setAttribute("class", "moss-session-glyph-base");
			svg.appendChild(path);
			for (const layerClass of MOSS_COMMANDER_BURN_LAYER_CLASSES) {
				const layer = document.createElementNS("http://www.w3.org/2000/svg", "path");
				layer.setAttribute("d", MOSS_GLYPH_PATH_D);
				layer.setAttribute("class", layerClass);
				svg.appendChild(layer);
			}
			icon.appendChild(svg);
			return icon;
		}
		function ensureMossHeroBridgeLayers(svg) {
			if (!svg || typeof svg.querySelector !== "function" || typeof svg.appendChild !== "function") return;
			if (svg.querySelector(".moss-hero-layer")) return;
			const doc = svg.ownerDocument;
			if (!doc || typeof doc.createElementNS !== "function") return;
			const ns = "http://www.w3.org/2000/svg";
			const addStops = (gradient, stops) => {
				for (const [offset, color, opacity] of stops) {
					const stop = doc.createElementNS(ns, "stop");
					stop.setAttribute("offset", offset);
					stop.setAttribute("stop-color", color);
					if (opacity !== undefined) stop.setAttribute("stop-opacity", opacity);
					gradient.appendChild(stop);
				}
			};
			const defs = doc.createElementNS(ns, "defs");
			defs.setAttribute("data-moss-hero-defs", "true");
			const fillGrad = doc.createElementNS(ns, "linearGradient");
			fillGrad.setAttribute("id", "mossHeroFillGrad");
			fillGrad.setAttribute("x1", "0"); fillGrad.setAttribute("y1", "0"); fillGrad.setAttribute("x2", "0.8"); fillGrad.setAttribute("y2", "1");
			addStops(fillGrad, [["0", "#E0E7FF", ".52"], [".42", "#C4B5FD", ".34"], ["1", "#7DD3FC", ".18"]]);
			const edgeGrad = doc.createElementNS(ns, "linearGradient");
			edgeGrad.setAttribute("id", "mossHeroEdgeGrad");
			edgeGrad.setAttribute("x1", "0"); edgeGrad.setAttribute("y1", "0"); edgeGrad.setAttribute("x2", "1"); edgeGrad.setAttribute("y2", "1");
			addStops(edgeGrad, [["0", "#67E8F9"], [".34", "#A78BFA"], [".68", "#F0ABFC"], ["1", "#FDE68A"]]);
			const backGrad = doc.createElementNS(ns, "linearGradient");
			backGrad.setAttribute("id", "mossHeroEdgeBackGrad");
			backGrad.setAttribute("x1", "1"); backGrad.setAttribute("y1", "1"); backGrad.setAttribute("x2", "0"); backGrad.setAttribute("y2", "0");
			addStops(backGrad, [["0", "#FDE68A"], [".45", "#F0ABFC"], ["1", "#67E8F9"]]);
			defs.appendChild(fillGrad); defs.appendChild(edgeGrad); defs.appendChild(backGrad);
			if (typeof svg.insertBefore === "function" && svg.firstChild) svg.insertBefore(defs, svg.firstChild); else svg.appendChild(defs);
			for (const layerClass of MOSS_HERO_LAYER_CLASSES) {
				const layer = doc.createElementNS(ns, "path");
				layer.setAttribute("d", MOSS_GLYPH_PATH_D);
				layer.setAttribute("class", layerClass);
				layer.setAttribute("pathLength", "100");
				svg.appendChild(layer);
			}
		}
		function removeMossHeroBridgeLayers(svg) {
			if (!svg || typeof svg.querySelectorAll !== "function") return;
			for (const node of Array.from(svg.querySelectorAll(".moss-hero-layer, [data-moss-hero-defs]"))) node.remove?.();
		}
		function createMossSessionRowController({ document: docArg = null, window: winArg = null, getTeamIds = () => new Set(), now = null, commander = undefined } = {}) {
			const doc = docArg ?? (typeof document !== "undefined" ? document : null);
			const win = winArg ?? (typeof window !== "undefined" ? window : null);
			const raf = win && typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame.bind(win) : (cb) => setTimeout(cb, 16);
			const caf = win && typeof win.cancelAnimationFrame === "function" ? win.cancelAnimationFrame.bind(win) : clearTimeout;
			const MO = win && typeof win.MutationObserver === "function" ? win.MutationObserver : (typeof MutationObserver !== "undefined" ? MutationObserver : null);
			const icons = new Map();
			const wordmarks = new Map();
			const rowWatches = new Map();
			let observer = null;
			let scope = null;
			let frame = 0;
			let poll = 0;
			let disposed = false;
			let started = false;
			const bridgeIconsIn = (row) => row && row.children ? Array.from(row.children).filter(isBridgeSessionIcon) : [];
			const releaseRowWatch = (row) => {
				const watch = rowWatches.get(row) ?? null;
				if (!watch) return;
				rowWatches.delete(row);
				try { watch.unwatch(); } catch {}
			};
			const removeRowIcons = (row) => {
				releaseRowWatch(row);
				for (const icon of bridgeIconsIn(row)) icon.remove?.();
				icons.delete(row);
			};
			const removeTitleMark = (title) => { try { title?.removeAttribute?.("data-moss-team-title"); } catch {} };
			const removeRowWordmark = (row) => {
				const record = wordmarks.get(row) ?? null;
				if (record) {
					record.el?.remove?.();
					removeTitleMark(record.title);
					wordmarks.delete(row);
				}
				for (const mark of row && row.children ? Array.from(row.children).filter(isBridgeSessionWordmark) : []) mark.remove?.();
				const stray = row && typeof row.querySelectorAll === "function" ? Array.from(row.querySelectorAll("[data-moss-team-title]")) : [];
				for (const title of stray) removeTitleMark(title);
				try { row?.removeAttribute?.("data-moss-team-row"); } catch {}
			};
			const removeRowDecorations = (row) => {
				removeRowIcons(row);
				removeRowWordmark(row);
			};
			const rowAnalysisOf = (row) => {
				if (!row || row.nodeType !== 1 || typeof row.getAttribute !== "function") return null;
				const rowKey = row.getAttribute("data-row-key");
				if (typeof rowKey !== "string" || !rowKey.startsWith("session:")) return null;
				const sessionId = rowKey.slice("session:".length);
				const hostChildren = Array.from(row.children || []).filter((child) => !isBridgeOwnedNode(child));
				if (hostChildren.length <= 2 || row.hasAttribute("aria-description")) return null;
				const slot = hostChildren[0];
				const title = hostChildren[1];
				if (!slot || slot.tagName !== "SPAN" || !title || title.tagName !== "SPAN") return null;
				let state = "idle";
				for (const child of Array.from(slot.children || [])) {
					if (child && typeof child.hasAttribute === "function" && child.hasAttribute("data-state")) { state = child.getAttribute("data-state") || "idle"; break; }
				}
				return { sessionId, title, state };
			};
			const scopeOf = () => {
				if (!doc || typeof doc.querySelectorAll !== "function") return null;
				const row = doc.querySelector('[data-row-key^="session:"]');
				if (row) {
					const root = row.closest?.('[data-sidebar-scrollport], [data-shortcut-modal="sidebar"], [role="dialog"][aria-modal="true"], [role="tree"]') ?? row.parentElement;
					if (root) return root;
				}
				return doc.querySelector('[data-sidebar-scrollport], [data-shortcut-modal="sidebar"], [role="dialog"][aria-modal="true"], [role="tree"]');
			};
			const sync = () => {
				if (disposed || !doc || typeof doc.querySelectorAll !== "function") return;
				const rawTeams = typeof getTeamIds === "function" ? getTeamIds() : getTeamIds;
				const teamIds = rawTeams instanceof Set ? rawTeams : new Set(Array.isArray(rawTeams) ? rawTeams : []);
				const rows = Array.from(doc.querySelectorAll('[data-row-key^="session:"]'));
				const seen = new Set();
				for (const row of rows) {
					seen.add(row);
					const analysis = rowAnalysisOf(row);
					if (!analysis || !teamIds.has(analysis.sessionId)) { removeRowDecorations(row); continue; }
					const existing = bridgeIconsIn(row);
					let icon = existing[0] ?? null;
					for (let i = 1; i < existing.length; i += 1) existing[i].remove?.();
					if (!icon) icon = createMossSessionBridgeIcon(doc, analysis.state);
					if (icon.parentNode !== row || icon.nextElementSibling !== analysis.title) row.insertBefore(icon, analysis.title);
					if (icon.getAttribute("data-moss-session-icon-state") !== analysis.state) icon.setAttribute("data-moss-session-icon-state", analysis.state);
					icons.set(row, icon);
					const cmd = commander === undefined ? commanderStore : commander;
					let leaderMode = "normal";
					if (cmd && typeof cmd.watch === "function") {
						let watch = rowWatches.get(row) ?? null;
						if (watch && watch.sessionId !== analysis.sessionId) {
							releaseRowWatch(row);
							watch = null;
						}
						if (!watch) {
							let active = true;
							const release = cmd.watch(analysis.sessionId, () => { if (active) schedule(); });
							watch = { sessionId: analysis.sessionId, unwatch: () => { active = false; try { release?.(); } catch {} } };
							rowWatches.set(row, watch);
						}
						const state = typeof cmd.getState === "function" ? cmd.getState(analysis.sessionId) : null;
						if (commanderStateIsHeroOf(state)) leaderMode = "hero";
						else if (commanderStateIsOnOf(state)) leaderMode = "commander";
						if (commanderStateIsOnOf(state)) icon.setAttribute("data-moss-commander-on", "true");
						else icon.removeAttribute("data-moss-commander-on");
						const svg = icon.querySelector?.("svg") ?? null;
						if (commanderStateIsHeroOf(state)) {
							icon.setAttribute("data-moss-hero-on", "true");
							ensureMossHeroBridgeLayers(svg);
						} else {
							icon.removeAttribute("data-moss-hero-on");
							removeMossHeroBridgeLayers(svg);
						}
					}
					let record = wordmarks.get(row) ?? null;
					const existingMarks = Array.from(row.children || []).filter(isBridgeSessionWordmark);
					let mark = record?.el && existingMarks.includes(record.el) ? record.el : (existingMarks[0] ?? null);
					for (const extra of existingMarks) if (extra !== mark) extra.remove?.();
					if (!mark) mark = createMossTeamWordmark(doc);
					if (!record || record.el !== mark) {
						if (record) removeTitleMark(record.title);
						record = { el: mark, title: analysis.title };
						wordmarks.set(row, record);
					}
					if (record.title !== analysis.title) {
						removeTitleMark(record.title);
						record.title = analysis.title;
					}
					if (record.title.getAttribute("data-moss-team-title") !== "moss-team") record.title.setAttribute("data-moss-team-title", "moss-team");
					const wordmarkLabel = MOSS_TEAM_WORDMARK_LABELS[leaderMode] ?? MOSS_TEAM_WORDMARK_TEXT;
					if (record.el.getAttribute("data-moss-team-wordmark") !== wordmarkLabel) record.el.setAttribute("data-moss-team-wordmark", wordmarkLabel);
					if (record.el.getAttribute("data-moss-leader-mode") !== leaderMode) record.el.setAttribute("data-moss-leader-mode", leaderMode);
					const wordmarkInk = Array.from(record.el.children || []).find((child) => child && typeof child.getAttribute === "function" && child.getAttribute("data-moss-team-wordmark-ink") !== null) ?? null;
					if (wordmarkInk) {
						if (wordmarkInk.getAttribute("data-moss-team-wordmark-ink") !== wordmarkLabel) wordmarkInk.setAttribute("data-moss-team-wordmark-ink", wordmarkLabel);
						if (wordmarkInk.textContent !== wordmarkLabel) wordmarkInk.textContent = wordmarkLabel;
					}
					if (record.el.parentNode !== row || record.title.nextElementSibling !== record.el) row.insertBefore(record.el, record.title.nextSibling);
					if (row.getAttribute("data-moss-team-row") !== "moss-team") row.setAttribute("data-moss-team-row", "moss-team");
				}
				for (const row of new Set([...icons.keys(), ...wordmarks.keys()])) if (!seen.has(row) || !row.isConnected) removeRowDecorations(row);
			};
			const schedule = () => {
				if (disposed || frame) return;
				frame = raf(() => { frame = 0; if (!disposed) sync(); });
			};
			const onMutations = (mutations) => {
				if (disposed) return;
				let relevant = false;
				for (const mutation of mutations || []) {
					if (mutation.type === "attributes") { if (mutation.attributeName === "data-state" || mutation.attributeName === "data-row-key") { relevant = true; break; } continue; }
					if (mutation.type !== "childList") continue;
					const target = mutation.target;
					if (target && target.nodeType === 1 && target.closest?.('[data-moss-session-icon-mode="bridge"], [data-moss-team-wordmark-mode="bridge"]')) continue;
					const changed = [...Array.from(mutation.addedNodes || []), ...Array.from(mutation.removedNodes || [])].filter((node) => node && node.nodeType === 1);
					if (changed.length > 0 && changed.every(isBridgeOwnedNode)) continue;
					relevant = true; break;
				}
				if (relevant) schedule();
			};
			const ensureObserver = () => {
				if (!MO || !doc) return;
				const next = scopeOf();
				if (next === scope && scope) return;
				observer?.disconnect();
				scope = next;
				if (!scope) return;
				observer = new MO(onMutations);
				observer.observe(scope, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state", "data-row-key"] });
			};
			const api = {
				start() {
					if (started || disposed) return api;
					started = true;
					doc?.documentElement?.setAttribute?.("data-moss-session-bridge", "active");
					ensureObserver();
					sync();
					if (win && typeof win.setInterval === "function") poll = win.setInterval(() => {
						if (disposed) return;
						const previous = scope;
						ensureObserver();
						if (scope !== previous) sync();
					}, 800);
					return api;
				},
				sync,
				schedule,
				dispose() {
					if (disposed) return;
					disposed = true;
					if (frame) { caf(frame); frame = 0; }
					if (poll) { win?.clearInterval?.(poll); poll = 0; }
					observer?.disconnect(); observer = null; scope = null;
					for (const row of new Set([...icons.keys(), ...wordmarks.keys()])) removeRowDecorations(row);
					for (const row of [...rowWatches.keys()]) releaseRowWatch(row);
					try {
						for (const node of Array.from(doc?.querySelectorAll?.('[data-moss-team-wordmark-mode="bridge"], [data-moss-team-row], [data-moss-team-title]') || [])) {
							if (isBridgeSessionWordmark(node)) node.remove?.();
							removeTitleMark(node);
							try { node.removeAttribute?.("data-moss-team-row"); } catch {}
						}
					} catch {}
					try { doc?.documentElement?.removeAttribute?.("data-moss-session-bridge"); } catch {}
					started = false;
				},
				debug() { return { scope, icons: icons.size, wordmarks: wordmarks.size, watches: rowWatches.size, disposed, started, observing: Boolean(observer) }; },
			};
			return api;
		}
		function SessionRowPresetBridgeWithSessions({ useSessions }) {
			const idsKey = useSessions((state) => mossTeamSessionIdKeyOf(state));
			const ids = React.useMemo(() => new Set(idsKey ? idsKey.split("\n") : []), [idsKey]);
			const idsRef = React.useRef(ids);
			idsRef.current = ids;
			const controllerRef = React.useRef(null);
			React.useEffect(() => {
				if (typeof document === "undefined") return undefined;
				const controller = createMossSessionRowController({ document, window: typeof window !== "undefined" ? window : null, getTeamIds: () => idsRef.current });
				controllerRef.current = controller;
				sessionRowBridgeMounts += 1;
				controller.start();
				return () => {
					controller.dispose();
					sessionRowBridgeMounts = Math.max(0, sessionRowBridgeMounts - 1);
					if (controllerRef.current === controller) controllerRef.current = null;
				};
			}, []);
			React.useEffect(() => { controllerRef.current?.sync(); }, [idsKey]);
			return null;
		}
		function SessionRowPresetBridge({ useSessions }) {
			if (typeof useSessions !== "function") return null;
			return h(SessionRowPresetBridgeWithSessions, { useSessions });
		}
		const TEAM_MODEL_SLOT = "conversation.input.activity";
		const TEAM_MODEL_SLOT_ID = "moss-team-model-settings";
		const TEAM_MODEL_TITLE_ID = "moss-team-model-title";
		const TEAM_MODEL_PANEL_ID = "moss-team-model-panel";
		const TEAM_MODEL_MODES = Object.freeze({ ROLE: "role", MEMBER: "member" });
		const TEAM_MODEL_MODE_NAMES = Object.freeze({ "one-shot": "一次性成员", external: "外部成员", unknown: "类型未知" });

		function teamModelNonEmptyStringOf(value) {
			return typeof value === "string" && value.trim() ? value.trim() : "";
		}

		function teamModelSelectionOf(value) {
			if (!value || typeof value !== "object") return null;
			const provider = teamModelNonEmptyStringOf(value.provider);
			const model = teamModelNonEmptyStringOf(value.model);
			if (!provider || !model) return null;
			const out = { provider, model };
			const effort = teamModelNonEmptyStringOf(value.reasoningEffort);
			if (effort) out.reasoningEffort = effort;
			return out;
		}

		function teamModelRouteKeyOf(selection) {
			const sel = teamModelSelectionOf(selection);
			return sel ? JSON.stringify([sel.provider, sel.model]) : "";
		}

		function teamModelChoiceOfKey(key) {
			try {
				const parsed = JSON.parse(String(key ?? ""));
				if (Array.isArray(parsed) && parsed.length === 2) return teamModelSelectionOf({ provider: parsed[0], model: parsed[1] });
			} catch {}
			return null;
		}

		function teamModelRouteTextOf(selection) {
			const sel = teamModelSelectionOf(selection);
			return sel ? `${sel.provider} / ${sel.model}` : "未读取";
		}

		function teamModelRemoteErrorTextOf(error) {
			if (error === null || error === undefined) return "远端未返回有效结果";
			if (typeof error === "string") return error || "未知错误";
			const code = teamModelNonEmptyStringOf(error.code);
			const message = teamModelNonEmptyStringOf(error.message);
			if (code && message) return `${code}: ${message}`;
			return message || code || teamModelNonEmptyStringOf(error.error?.message) || String(error) || "未知错误";
		}

		function teamModelSelectionEqualsOf(left, right) {
			const a = teamModelSelectionOf(left);
			const b = teamModelSelectionOf(right);
			if (!a || !b) return a === b;
			return a.provider === b.provider && a.model === b.model && (a.reasoningEffort ?? "") === (b.reasoningEffort ?? "");
		}

		function teamModelPolicyOf(value) {
			if (value === null || value === undefined) return null;
			if (typeof value !== "object" || value.mode !== "role") return null;
			const leader = teamModelSelectionOf(value.leader);
			const member = teamModelSelectionOf(value.member);
			if (!leader || !member) return null;
			return { mode: "role", leader, member };
		}

		function teamModelRolePolicyOf({ leader = null, member = null, catalog = null } = {}) {
			const leaderSelection = teamModelEffectiveSelectionOf(leader, catalog);
			const memberSelection = teamModelEffectiveSelectionOf(member, catalog);
			if (!leaderSelection || !memberSelection) return null;
			return { mode: "role", leader: leaderSelection, member: memberSelection };
		}

		function teamModelPolicyEqualsOf(left, right) {
			const a = teamModelPolicyOf(left);
			const b = teamModelPolicyOf(right);
			if (!a || !b) return a === b;
			return a.mode === b.mode && teamModelSelectionEqualsOf(a.leader, b.leader) && teamModelSelectionEqualsOf(a.member, b.member);
		}

		async function teamModelPolicyRequestOf(runtime, sessionId, method = "GET", policy = null) {
			const source = runtime ?? {};
			const explicitFetch = typeof source.fetch === "function" ? source.fetch : (typeof source.fetchImpl === "function" ? source.fetchImpl : null);
			const fetchImpl = explicitFetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
			if (!fetchImpl) return { ok: false, error: { code: "fetch-unavailable", message: "网络请求不可用" } };
			const url = `/moss-team/model-policy?sessionId=${encodeURIComponent(String(sessionId ?? ""))}`;
			const init = method === "POST"
				? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId, policy }) }
				: { method: "GET" };
			let response;
			try {
				response = await fetchImpl(url, init);
			} catch (error) {
				return { ok: false, error: { code: "network", message: String(error?.message ?? error) || "网络错误" } };
			}
			let data = null;
			try {
				data = typeof response?.json === "function" ? await response.json() : response;
			} catch {
				if (response && response.ok === false) return { ok: false, error: { code: `http-${response.status ?? "error"}`, message: `模型策略接口返回 HTTP ${response.status ?? "错误"}` } };
				return { ok: false, error: { code: "invalid-response", message: "模型策略接口返回无效 JSON" } };
			}
			if (data && typeof data === "object" && data.ok === true) {
				const raw = data.policy === undefined ? null : data.policy;
				if (raw === null || raw === undefined) return { ok: true, policy: null };
				const normalized = teamModelPolicyOf(raw);
				if (!normalized) return { ok: false, error: { code: "invalid-policy", message: "模型策略数据格式无效" } };
				return { ok: true, policy: normalized };
			}
			if (data && typeof data === "object" && data.ok === false) {
				return { ok: false, error: { code: data.error?.code || "policy-error", message: teamModelRemoteErrorTextOf(data.error) } };
			}
			if (response && response.ok === false) return { ok: false, error: { code: `http-${response.status ?? "error"}`, message: `模型策略接口返回 HTTP ${response.status ?? "错误"}` } };
			return { ok: false, error: { code: "invalid-response", message: "模型策略接口返回无效结果" } };
		}

		function teamModelListSnapshotOf(input) {
			if (!input) return null;
			if (typeof input.getSnapshot === "function") return input.getSnapshot();
			if (input.list) return teamModelListSnapshotOf(input.list);
			if (input.snapshot) return teamModelListSnapshotOf(input.snapshot);
			return input;
		}

		function teamModelProjectionValueOf(snapshot, sessionId, key) {
			if (!snapshot || !sessionId || !key) return undefined;
			const values = snapshot.projectionsBySession?.[sessionId]?.values;
			if (values && Object.prototype.hasOwnProperty.call(values, key)) return values[key];
			const row = snapshot.byId?.[sessionId];
			if (row?.projectionValues && Object.prototype.hasOwnProperty.call(row.projectionValues, key)) return row.projectionValues[key];
			const direct = snapshot.projectionsBySession?.[sessionId];
			if (direct && Object.prototype.hasOwnProperty.call(direct, key)) return direct[key];
			return undefined;
		}

		function teamModelCurrentOf(snapshot, sessionId) {
			const raw = teamModelProjectionValueOf(snapshot, sessionId, "modelSelection");
			if (!raw || typeof raw !== "object") return null;
			const next = teamModelSelectionOf(raw.next);
			if (next) return next;
			const lastUsed = teamModelSelectionOf(raw.lastUsed);
			if (lastUsed) return lastUsed;
			return teamModelSelectionOf(raw);
		}

		function teamModelSettingsVisibleOf({ sessionId = null, snapshot = null, sessions = null } = {}) {
			if (!sessionId) return false;
			const snap = teamModelListSnapshotOf(snapshot ?? sessions?.list);
			if (!snap) return false;
			let address = null;
			try { address = sessions?.subagentAddress?.(sessionId) ?? null; } catch { address = null; }
			if (address) return false;
			const row = snap.byId?.[sessionId];
			if (!row) return false;
			if (row.parentId) return false;
			if (row.origin === "subagent" || row.origin === "addressed-child" || row.isSubagent === true) return false;
			const preset = teamModelProjectionValueOf(snap, sessionId, "agentPreset");
			if (preset !== "moss-team") return false;
			return true;
		}

		function teamModelMembersOf({ rootId = null, snapshot = null, sessions = null } = {}) {
			const snap = teamModelListSnapshotOf(snapshot ?? sessions?.list);
			if (!rootId || !snap) return [];
			const rows = snap.byId ?? {};
			const idOrder = Array.isArray(snap.ids) ? snap.ids : Object.keys(rows);
			const orderOf = new Map(idOrder.map((id, i) => [id, i]));
			const byParent = new Map();
			for (const [id, row] of Object.entries(rows)) {
				if (!row || !row.parentId) continue;
				const list = byParent.get(row.parentId) ?? [];
				list.push({ id, row });
				byParent.set(row.parentId, list);
			}
			for (const list of byParent.values()) {
				list.sort((a, b) => ((orderOf.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (orderOf.get(b.id) ?? Number.MAX_SAFE_INTEGER))
					|| ((Number(a.row.updatedAt) || 0) - (Number(b.row.updatedAt) || 0))
					|| String(a.id).localeCompare(String(b.id)));
			}
			const directChildrenOf = (parentId) => {
				const out = [];
				const seen = new Set();
				const rawCatalog = teamModelProjectionValueOf(snap, parentId, "subagentCatalog");
				const catalog = Array.isArray(rawCatalog) ? rawCatalog : (Array.isArray(rawCatalog?.entries) ? rawCatalog.entries : []);
				for (const entry of catalog) {
					const id = teamModelNonEmptyStringOf(entry?.id ?? entry?.childId ?? entry?.sessionId);
					if (!id || seen.has(id)) continue;
					seen.add(id);
					out.push({ id, entry, row: rows[id] ?? null });
				}
				for (const item of byParent.get(parentId) ?? []) {
					if (seen.has(item.id)) continue;
					seen.add(item.id);
					out.push({ id: item.id, entry: null, row: item.row });
				}
				return out;
			};
			const visited = new Set([rootId]);
			const members = [];
			const visit = (parentId, depth, parentPath) => {
				for (const item of directChildrenOf(parentId)) {
					if (visited.has(item.id)) continue;
					visited.add(item.id);
					const row = item.row;
					const entry = item.entry;
					const identity = teamModelProjectionValueOf(snap, item.id, "subagentIdentity");
					const rawMode = teamModelNonEmptyStringOf(entry?.mode) || teamModelNonEmptyStringOf(row?.subagentMode) || teamModelNonEmptyStringOf(identity?.mode) || "unknown";
					const mode = ["continuable", "one-shot", "external", "unknown"].includes(rawMode) ? rawMode : "unknown";
					const name = teamModelNonEmptyStringOf(entry?.name) || teamModelNonEmptyStringOf(row?.name) || teamModelNonEmptyStringOf(row?.subagentName) || teamModelNonEmptyStringOf(identity?.name);
					const label = teamModelNonEmptyStringOf(entry?.label) || teamModelNonEmptyStringOf(row?.label) || "";
					const title = teamModelNonEmptyStringOf(row?.title) || "";
					const displayTitle = teamModelNonEmptyStringOf(row?.displayTitle) || title;
					const displayName = name || label || displayTitle || title || item.id;
					const pathNames = [...parentPath, displayName];
					members.push({
						id: item.id,
						sessionId: item.id,
						parentId,
						depth,
						mode,
						rawMode,
						switchable: mode === "continuable",
						name,
						label,
						title: title || displayTitle || undefined,
						displayTitle: displayTitle || undefined,
						displayName,
						path: pathNames.join(" / "),
						pathNames,
						running: row?.running === true,
						online: Boolean(row),
						status: row?.running === true ? "running" : (row ? "idle" : "offline")
					});
					visit(item.id, depth + 1, pathNames);
				}
			};
			visit(rootId, 1, []);
			return members;
		}

		function teamModelCatalogOf(groups) {
			const normalizedGroups = [];
			const options = [];
			const byKey = new Map();
			for (const group of Array.isArray(groups) ? groups : []) {
				if (!group || !teamModelNonEmptyStringOf(group.id)) continue;
				const groupId = String(group.id);
				const groupName = teamModelNonEmptyStringOf(group.name) || groupId;
				const models = [];
				for (const model of Array.isArray(group.models) ? group.models : []) {
					if (!model || !teamModelNonEmptyStringOf(model.id)) continue;
					const choice = { provider: groupId, model: String(model.id) };
					const key = teamModelRouteKeyOf(choice);
					if (!key || byKey.has(key)) continue;
					const effort = teamModelNonEmptyStringOf(model.reasoning?.defaultEffort);
					const entry = {
						key,
						provider: groupId,
						model: String(model.id),
						groupId,
						providerName: groupName,
						modelName: teamModelNonEmptyStringOf(model.name) || String(model.id),
						description: teamModelNonEmptyStringOf(model.description),
						defaultEffort: effort || undefined
					};
					byKey.set(key, entry);
					options.push(entry);
					models.push(entry);
				}
				if (models.length) normalizedGroups.push({ id: groupId, name: groupName, models });
			}
			return { groups: normalizedGroups, options, byKey };
		}

		function teamModelCatalogFromInputOf(catalogOrGroups) {
			if (catalogOrGroups && catalogOrGroups.byKey && catalogOrGroups.groups && catalogOrGroups.options) return catalogOrGroups;
			return teamModelCatalogOf(catalogOrGroups);
		}

		function teamModelEffectiveSelectionOf(selection, catalogOrGroups = null) {
			const sel = teamModelSelectionOf(selection);
			if (!sel) return null;
			const catalog = catalogOrGroups ? teamModelCatalogFromInputOf(catalogOrGroups) : null;
			const entry = catalog?.byKey?.get(teamModelRouteKeyOf(sel));
			const out = { provider: sel.provider, model: sel.model };
			if (entry?.defaultEffort) out.reasoningEffort = entry.defaultEffort;
			return out;
		}

		function teamModelCurrentMapOf({ rootId = null, members = [], snapshot = null, directoryCurrent = null, overrides = {} } = {}) {
			const snap = teamModelListSnapshotOf(snapshot);
			const map = {};
			if (!rootId) return map;
			map[rootId] = teamModelSelectionOf(overrides?.[rootId]) ?? teamModelSelectionOf(directoryCurrent) ?? teamModelCurrentOf(snap, rootId);
			for (const member of Array.isArray(members) ? members : []) {
				const id = member?.sessionId ?? member?.id;
				if (!id) continue;
				map[id] = teamModelSelectionOf(overrides?.[id]) ?? teamModelCurrentOf(snap, id);
			}
			return map;
		}

		function teamModelDraftMapOf({ rootId = null, members = [], currentMap = {} } = {}) {
			const drafts = {};
			if (!rootId) return drafts;
			drafts[rootId] = teamModelSelectionOf(currentMap?.[rootId]);
			for (const member of Array.isArray(members) ? members : []) {
				if (member?.switchable && member.sessionId) drafts[member.sessionId] = teamModelSelectionOf(currentMap?.[member.sessionId]);
			}
			return drafts;
		}

		function teamModelUnifiedMemberSelectionOf({ members = [], drafts = {} } = {}) {
			const switchable = (Array.isArray(members) ? members : []).filter((member) => member?.switchable === true);
			if (!switchable.length) return { status: "empty", selection: null, count: 0, uniformKey: "" };
			const selections = switchable.map((member) => teamModelSelectionOf(drafts?.[member.sessionId]));
			if (selections.some((selection) => !selection)) return { status: "mixed", selection: null, count: switchable.length, uniformKey: "" };
			const keys = selections.map((selection) => teamModelRouteKeyOf(selection));
			if (keys.every((key) => key === keys[0])) return { status: "uniform", selection: selections[0], count: switchable.length, uniformKey: keys[0] };
			return { status: "mixed", selection: null, count: switchable.length, uniformKey: "" };
		}

		function teamModelChangePlanOf({ rootId = null, mode = TEAM_MODEL_MODES.ROLE, members = [], drafts = {}, current = {}, currentMap = null, catalog = null, groups = undefined } = {}) {
			const cat = (catalog || groups !== undefined) ? teamModelCatalogFromInputOf(catalog ?? groups) : null;
			const currentBy = currentMap ?? current ?? {};
			const out = [];
			const seen = new Set();
			const addTarget = (targetId, role, chosen, member = null) => {
				if (!targetId || seen.has(targetId)) return;
				const selection = teamModelSelectionOf(chosen);
				if (!selection) return;
				const old = teamModelSelectionOf(currentBy[targetId]);
				if (old && teamModelRouteKeyOf(old) === teamModelRouteKeyOf(selection)) return;
				const complete = teamModelEffectiveSelectionOf(selection, cat);
				if (!complete) return;
				seen.add(targetId);
				const target = { targetId, sessionId: targetId, role, member: member ?? null, selection: complete, provider: complete.provider, model: complete.model };
				if (complete.reasoningEffort) target.reasoningEffort = complete.reasoningEffort;
				out.push(target);
			};
			addTarget(rootId, "leader", drafts?.[rootId], null);
			const switchable = (Array.isArray(members) ? members : []).filter((member) => member?.switchable === true && member.sessionId);
			if (mode === TEAM_MODEL_MODES.ROLE) {
				const unified = teamModelUnifiedMemberSelectionOf({ members: switchable, drafts });
				if (unified.status === "uniform" && unified.selection) {
					for (const member of switchable) addTarget(member.sessionId, "member", unified.selection, member);
				}
			} else if (mode === TEAM_MODEL_MODES.MEMBER) {
				for (const member of switchable) addTarget(member.sessionId, "member", drafts?.[member.sessionId], member);
			}
			return out;
		}

		function teamModelMemberModeTextOf(mode) {
			return TEAM_MODEL_MODE_NAMES[mode] || TEAM_MODEL_MODE_NAMES.unknown;
		}

		const TM_FONT = FONT_SIZE;
		const TM_LINE = LINE_HEIGHT;
		const teamModelStyles = {
			trigger: { boxSizing: "border-box", display: "inline-flex", alignItems: "center", justifyContent: "center", width: "24px", height: "24px", padding: 0, margin: "0 2px 0 -6px", border: "none", borderRadius: "6px", cursor: "pointer", flex: "0 0 auto", marginRight: "2px" },
			overlay: { position: "fixed", inset: 0, zIndex: 10080, display: "flex", alignItems: "center", justifyContent: "center", padding: "12px", boxSizing: "border-box", background: "rgba(0,0,0,.32)" },
			dialog: { width: "min(720px, calc(100vw - 24px))", maxHeight: "calc(100dvh - 24px)", boxSizing: "border-box", display: "flex", flexDirection: "column", minHeight: 0, background: color.bg, color: color.primary, border: `1px solid ${color.border}`, borderRadius: "12px", boxShadow: "0 12px 32px rgba(0,0,0,.24), 0 2px 8px rgba(0,0,0,.12)", overflow: "hidden", fontSize: TM_FONT.s14, lineHeight: TM_LINE.text22 },
			header: { flex: "0 0 auto", display: "flex", alignItems: "center", gap: "8px", padding: "12px 14px", borderBottom: `1px solid ${color.border}` },
			title: { flex: "1 1 auto", minWidth: 0, margin: 0, fontSize: TM_FONT.base16, lineHeight: TM_LINE.text22, fontWeight: 600 },
			close: { ...styles.button, width: "36px", height: "36px", minWidth: "36px", minHeight: "36px", padding: 0, flex: "0 0 auto", border: "none", background: "transparent", borderRadius: "8px" },
			body: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", WebkitOverflowScrolling: "touch", overscrollBehavior: "contain", padding: "12px 16px 16px", display: "flex", flexDirection: "column", gap: "12px" },
			notice: { display: "grid", gap: "4px", padding: "10px 12px", border: `1px solid ${color.border}`, borderRadius: "8px", background: color.soft, fontSize: TM_FONT.xxs12, lineHeight: TM_LINE.base18, color: color.secondary },
			noticeStrong: { color: color.primary, fontWeight: 600 },
			modeTabs: { display: "flex", flexWrap: "wrap", gap: "6px" },
			modeTab: { ...styles.button, height: "32px", padding: "0 14px", border: `1px solid ${color.border}`, background: "transparent", color: color.secondary, borderRadius: "8px" },
			modeTabActive: { ...styles.button, height: "32px", padding: "0 14px", border: `1px solid ${color.edge}`, background: color.soft, color: color.primary, borderRadius: "8px", fontWeight: 600 },
			section: { display: "flex", flexDirection: "column", gap: "8px", minWidth: 0 },
			sectionTitle: { fontSize: TM_FONT.xs13, lineHeight: TM_LINE.body20, fontWeight: 600, color: color.primary },
			row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", minWidth: 0, padding: "10px 12px", border: `1px solid ${color.border}`, borderRadius: "8px", background: color.soft },
			rowMain: { flex: "1 1 180px", minWidth: 0, display: "grid", gap: "2px" },
			rowName: { fontWeight: 600, overflowWrap: "anywhere", minWidth: 0 },
			rowNameNested: { fontWeight: 500, overflowWrap: "anywhere", minWidth: 0 },
			hint: { fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.secondary, overflowWrap: "anywhere" },
			caption: { fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.caption, overflowWrap: "anywhere" },
			badge: { display: "inline-flex", alignItems: "center", padding: "1px 6px", borderRadius: "4px", border: `1px solid ${color.border}`, fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.secondary, background: color.bg },
			select: { flex: "0 1 260px", width: "260px", maxWidth: "100%", minWidth: 0, height: "34px", boxSizing: "border-box", padding: "0 8px", borderRadius: "6px", border: `1px solid ${color.edge}`, background: color.bg, color: color.primary, fontSize: TM_FONT.xs13, lineHeight: TM_LINE.tight, fontFamily: "inherit" },
			noticeLine: { fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.warning, overflowWrap: "anywhere" },
			unavailable: { fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.warning, overflowWrap: "anywhere" },
			unsupportedBox: { display: "grid", gap: "4px", padding: "8px 10px", border: `1px dashed ${color.border}`, borderRadius: "8px", background: color.bg },
			unsupportedItem: { display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center", minWidth: 0, fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.secondary, overflowWrap: "anywhere" },
			resultBox: { display: "grid", gap: "4px", padding: "8px 10px", borderRadius: "8px", border: `1px solid ${color.border}`, background: color.soft, fontSize: TM_FONT.xs13, lineHeight: TM_LINE.body20 },
			resultSuccess: { color: color.primary, fontWeight: 600 },
			resultFailure: { color: color.danger, overflowWrap: "anywhere" },
			progress: { fontSize: TM_FONT.xs13, lineHeight: TM_LINE.body20, color: color.secondary },
			footer: { flex: "0 0 auto", display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", justifyContent: "flex-end", padding: "10px 16px calc(10px + env(safe-area-inset-bottom, 0px))", borderTop: `1px solid ${color.border}`, background: color.bg },
			footerHint: { flex: "1 1 180px", minWidth: 0, fontSize: TM_FONT.xs11, lineHeight: TM_LINE.caption16, color: color.secondary },
			primaryButton: { ...styles.button, height: "34px", padding: "0 16px", border: `1px solid ${color.primary}`, background: color.primary, color: color.bg, borderRadius: "8px", fontWeight: 600 },
			secondaryButton: { ...styles.button, height: "34px", padding: "0 14px", borderRadius: "8px" }
		};

		function useTeamModelSnapshotOf(store) {
			const [, setTick] = React.useState(0);
			React.useEffect(() => {
				if (!store || typeof store.subscribe !== "function") return undefined;
				const unsubscribe = store.subscribe(() => setTick((value) => value + 1));
				return typeof unsubscribe === "function" ? unsubscribe : undefined;
			}, [store]);
			return store && typeof store.getSnapshot === "function" ? store.getSnapshot() : (store ?? null);
		}

		function teamModelRuntimePartsOf(runtime) {
			const source = runtime ?? {};
			const explicitFetch = typeof source.fetch === "function" ? source.fetch : (typeof source.fetchImpl === "function" ? source.fetchImpl : null);
			const globalFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
			return { sessions: source.sessions ?? null, modelDirectories: source.modelDirectories ?? null, remote: source.remote ?? null, fetchImpl: explicitFetch ?? globalFetch };
		}

		const COMMANDER_ENDPOINT = "/moss-team/commander-mode";
		const LEADER_MODE_ENDPOINT = "/moss-team/leader-mode";
		const COMMANDER_REFRESH_MIN_MS = 1500;
		const TEAM_MODEL_TRIGGER_ATTR = Object.freeze({ "data-moss-team-model-trigger": true });
		const COMMANDER_WHITELIST_FALLBACK = "dmt_*、tdb_recall";
		const HERO_BLACKLIST_FALLBACK = "team_member、send_message、wait_agent、list_agents、dmt_arrange";
		const LEADER_MODE_IDS = Object.freeze(["normal", "commander", "hero"]);
		const SWITCH_ROLE = "switch";
		const MOSS_COMMANDER_CSS = `
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"]{position:relative!important;isolation:isolate;z-index:1}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg{position:relative;z-index:1}
[data-moss-commander-panel]{display:grid;gap:10px;padding:12px 12px 13px;border-radius:10px;border:1px solid color-mix(in srgb,#7C3AED 18%,var(--dsw-alias-border-l1,#e2e8f0));background:linear-gradient(180deg,rgba(124,58,237,.055),rgba(124,58,237,.025)),var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);box-sizing:border-box;min-width:0}
body[data-ds-dark-theme] [data-moss-commander-panel]{border-color:rgba(167,139,250,.26);background:linear-gradient(180deg,rgba(167,139,250,.10),rgba(139,92,246,.045)),var(--dsw-alias-bg-layer-2,#232324)}
[data-moss-commander-panel][data-moss-commander-panel-status="unavailable"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 24%,var(--dsw-alias-border-l1,#e2e8f0));background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 4%,var(--dsw-alias-bg-layer-2,#fff))}
body[data-ds-dark-theme] [data-moss-commander-panel][data-moss-commander-panel-status="unavailable"]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 7%,var(--dsw-alias-bg-layer-2,#232324))}
[data-moss-commander-panel-head]{display:flex;align-items:center;gap:8px;min-width:0}
[data-moss-commander-panel-mark]{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:20px;height:20px;border-radius:50%;background:radial-gradient(circle at 50% 42%,rgba(124,58,237,.20),rgba(124,58,237,.08));box-shadow:inset 0 0 0 1px rgba(124,58,237,.32)}
[data-moss-commander-panel-mark]::before{content:"";display:block;width:6px;height:6px;border-radius:50%;background:#7C3AED}
body[data-ds-dark-theme] [data-moss-commander-panel-mark]{background:radial-gradient(circle at 50% 42%,rgba(167,139,250,.26),rgba(139,92,246,.10));box-shadow:inset 0 0 0 1px rgba(196,181,253,.40)}
body[data-ds-dark-theme] [data-moss-commander-panel-mark]::before{background:#C4B5FD}
[data-moss-commander-panel-title]{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-commander-panel-badge]{margin-left:auto;display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.24);font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-bg-layer-2,#fff);white-space:nowrap}
[data-moss-commander-panel-badge][data-moss-commander-panel-badge-on="true"]{border-color:rgba(124,58,237,.36);background:rgba(124,58,237,.10);color:#5B21B6}
body[data-ds-dark-theme] [data-moss-commander-panel-badge][data-moss-commander-panel-badge-on="true"]{border-color:rgba(196,181,253,.42);background:rgba(139,92,246,.20);color:#DDD6FE}
[data-moss-commander-panel-desc]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-commander-panel-meta]{display:grid;gap:2px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 3%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-commander-panel-meta] strong{color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}
[data-moss-commander-panel-row]{display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;padding-top:2px}
[data-moss-commander-switch-label]{display:grid;gap:1px;min-width:0;font-size:13px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-commander-switch-sub]{font-size:11px;line-height:16px;font-weight:400;color:var(--dsw-alias-label-secondary,#555)}
[data-moss-commander-switch]{position:relative;display:inline-flex;align-items:center;justify-content:flex-start;flex:0 0 auto;width:40px;height:24px;padding:3px;box-sizing:border-box;border-radius:999px;border:1px solid rgba(127,127,127,.34);background:rgba(127,127,127,.16);cursor:pointer;font:inherit;transition:background-color 160ms ease,border-color 160ms ease,box-shadow 160ms ease;outline-offset:2px}
[data-moss-commander-switch-knob]{display:block;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.24);transform:translateX(0);transition:transform 160ms ease,background-color 160ms ease;pointer-events:none}
[data-moss-commander-switch][data-moss-commander-switch-on="true"]{background:linear-gradient(135deg,#7C3AED,#6D28D9);border-color:rgba(124,58,237,.62);box-shadow:0 1px 3px rgba(109,40,217,.22),inset 0 1px 0 rgba(255,255,255,.22)}
[data-moss-commander-switch][data-moss-commander-switch-on="true"] [data-moss-commander-switch-knob]{transform:translateX(14px);background:#F5F3FF}
body[data-ds-dark-theme] [data-moss-commander-switch]{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.24)}
body[data-ds-dark-theme] [data-moss-commander-switch][data-moss-commander-switch-on="true"]{background:linear-gradient(135deg,#A78BFA,#8B5CF6);border-color:rgba(196,181,253,.62);box-shadow:0 0 6px rgba(139,92,246,.24),inset 0 1px 0 rgba(255,255,255,.18)}
body[data-ds-dark-theme] [data-moss-commander-switch-knob]{background:#E5E7EB}
body[data-ds-dark-theme] [data-moss-commander-switch][data-moss-commander-switch-on="true"] [data-moss-commander-switch-knob]{transform:translateX(14px);background:#FAF5FF}
[data-moss-commander-switch]:hover:not(:disabled){border-color:rgba(124,58,237,.48)}
[data-moss-team-model-dialog] [data-moss-commander-switch]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-team-model-dialog] [data-moss-commander-switch]:focus-visible{outline-color:#A78BFA}
[data-moss-commander-switch]:disabled{opacity:.58;cursor:default}
[data-moss-commander-panel-feedback]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-commander-panel-feedback][data-moss-commander-feedback-kind="error"]{color:var(--dsw-alias-state-error-primary,#c0392b);font-weight:500}
[data-moss-commander-panel-actions]{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
[data-moss-commander-retry]{height:26px;padding:0 10px;border-radius:6px;border:1px solid rgba(127,127,127,.30);background:transparent;color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;cursor:pointer;font-family:inherit}
[data-moss-team-model-dialog] [data-moss-commander-retry]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px}
@media (hover: hover) and (pointer: fine){
[data-moss-commander-retry]:hover{background:rgba(127,127,127,.10)}
}
@keyframes moss-commander-m-burn-trail{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:.82}10%{opacity:.9}72%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:1}86%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:1}100%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-flame{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:1}10%{clip-path:inset(0 0 86% 0);-webkit-clip-path:inset(0 0 86% 0);opacity:1}72%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:1}77%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:0}100%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-core{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:1}4%{clip-path:inset(0 0 95% 0);-webkit-clip-path:inset(0 0 95% 0);opacity:1}72%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:1}75%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:0}100%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-rekindle{0%,84%{opacity:0}90%{opacity:.9}96%{opacity:.6}100%{opacity:0}}
.moss-commander-burn-layer{display:none;pointer-events:none}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-layer,[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-layer{display:inline}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-trail{fill:#3B1A2A!important;animation:moss-commander-m-burn-trail 2.8s linear infinite}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-flame{fill:#FF7A18!important;animation:moss-commander-m-burn-flame 2.8s linear infinite}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-core{fill:#FFE7A3!important;animation:moss-commander-m-burn-core 2.8s linear infinite}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-rekindle{fill:#F0D9FF!important;animation:moss-commander-m-burn-rekindle 2.8s linear infinite}
body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-trail{fill:#6B3442!important}
body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-flame{fill:#FF9438!important}
body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-core{fill:#FFF0B8!important}
body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-rekindle{fill:#FFE4C4!important}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-trail{fill:#4A2630!important;animation:moss-commander-m-burn-trail 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-flame{fill:#E58A45!important;animation:moss-commander-m-burn-flame 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-core{fill:#F5E3B0!important;animation:moss-commander-m-burn-core 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-rekindle{fill:#EAD9FF!important;animation:moss-commander-m-burn-rekindle 3.2s linear infinite}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-trail{fill:#6B3A46!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-flame{fill:#E8924C!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-core{fill:#F0DFAD!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-rekindle{fill:#F5D9B8!important}
@media (prefers-reduced-motion: reduce){
[data-moss-commander-switch],[data-moss-commander-switch-knob]{transition:none!important}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-layer,[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-layer{display:none!important;animation:none!important}
}
@media (forced-colors: active){
[data-moss-commander-switch]{border-color:CanvasText}
[data-moss-commander-switch][data-moss-commander-switch-on="true"]{background:Highlight;border-color:Highlight}
[data-moss-commander-panel]{border-color:CanvasText}
[data-moss-team-model-trigger][data-moss-commander-on="true"] [data-moss-glyph] .moss-commander-burn-layer,[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-layer{display:none!important}
}
[data-moss-team-model-dialog] [data-moss-team-model-body]{gap:14px!important;padding:16px 18px 18px!important}
[data-moss-team-model-dialog] > div:first-child{padding:14px 18px!important;background:color-mix(in srgb,var(--dsw-alias-bg-layer-2,#fff) 88%,transparent)}
body[data-ds-dark-theme] [data-moss-team-model-dialog] > div:first-child{background:color-mix(in srgb,#232324 88%,transparent)}
[data-moss-team-model-dialog] > div:last-child{padding:12px 18px calc(12px + env(safe-area-inset-bottom, 0px))!important;gap:10px!important}
[data-moss-team-model-section]{display:grid;gap:10px;min-width:0}
[data-moss-team-model-section-head]{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:4px 10px;min-width:0}
[data-moss-team-model-section-title]{margin:0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-team-model-section-hint]{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#555)}
[data-moss-commander-panel] + [data-moss-team-model-section]{border-top:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,#e2e8f0) 80%,transparent);padding-top:14px}
body[data-ds-dark-theme] [data-moss-commander-panel] + [data-moss-team-model-section]{border-top-color:rgba(255,255,255,.10)}
@media (max-width: 420px){
[data-moss-team-model-dialog] [data-moss-team-model-body]{padding:14px 12px 16px!important;gap:12px!important}
[data-moss-team-model-dialog] > div:first-child{padding:12px 14px!important}
[data-moss-team-model-dialog] > div:last-child{padding:10px 14px calc(10px + env(safe-area-inset-bottom, 0px))!important}
[data-moss-team-model-dialog] > div:last-child > div{flex:1 1 100%!important;min-width:0!important}
[data-moss-commander-panel]{padding:11px 11px 12px}
[data-moss-commander-panel-row]{gap:10px}
}
@media (prefers-reduced-motion: reduce){
[data-moss-team-model-dialog] *{scroll-behavior:auto!important}
}
@keyframes moss-hero-trace{from{stroke-dashoffset:0}to{stroke-dashoffset:-100}}
.moss-hero-layer{display:none;pointer-events:none}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-layer,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-layer{display:inline}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-fill,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-fill{fill:url(#mossHeroFillGrad)!important;opacity:1}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] > path:not(.moss-commander-burn-layer):not(.moss-hero-layer),[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg > path:not(.moss-commander-burn-layer):not(.moss-hero-layer){fill:transparent!important}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-glow,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-glow{display:none!important}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-edge,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge{fill:none!important;stroke:url(#mossHeroEdgeGrad)!important;stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:28 72;opacity:.98;animation:moss-hero-trace 4.8s linear infinite}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-edge-accent,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge-accent{display:none!important}
[data-moss-leader-mode-panel]{display:grid;gap:10px;padding:12px 12px 13px;border-radius:10px;border:1px solid color-mix(in srgb,#7C3AED 18%,var(--dsw-alias-border-l1,#e2e8f0));background:linear-gradient(180deg,rgba(124,58,237,.055),rgba(124,58,237,.025)),var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);box-sizing:border-box;min-width:0}
body[data-ds-dark-theme] [data-moss-leader-mode-panel]{border-color:rgba(167,139,250,.26);background:linear-gradient(180deg,rgba(167,139,250,.10),rgba(139,92,246,.045)),var(--dsw-alias-bg-layer-2,#232324)}
[data-moss-leader-mode-panel][data-moss-leader-mode-panel-status="unavailable"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 24%,var(--dsw-alias-border-l1,#e2e8f0))}
[data-moss-leader-mode-panel-head]{display:flex;align-items:center;gap:8px;min-width:0}
[data-moss-leader-mode-panel-mark]{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:20px;height:20px;border-radius:50%;background:radial-gradient(circle at 50% 42%,rgba(124,58,237,.20),rgba(124,58,237,.08));box-shadow:inset 0 0 0 1px rgba(124,58,237,.32)}
[data-moss-leader-mode-panel-mark]::before{content:"";display:block;width:6px;height:6px;border-radius:50%;background:#7C3AED}
body[data-ds-dark-theme] [data-moss-leader-mode-panel-mark]{background:radial-gradient(circle at 50% 42%,rgba(167,139,250,.26),rgba(139,92,246,.10));box-shadow:inset 0 0 0 1px rgba(196,181,253,.40)}
body[data-ds-dark-theme] [data-moss-leader-mode-panel-mark]::before{background:#C4B5FD}
[data-moss-leader-mode-panel-title]{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-leader-mode-panel-badge]{margin-left:auto;display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.24);font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-bg-layer-2,#fff);white-space:nowrap}
[data-moss-leader-mode-panel-badge][data-moss-leader-mode-badge-on="true"]{border-color:rgba(124,58,237,.36);background:rgba(124,58,237,.10);color:#5B21B6}
body[data-ds-dark-theme] [data-moss-leader-mode-panel-badge][data-moss-leader-mode-badge-on="true"]{border-color:rgba(196,181,253,.42);background:rgba(139,92,246,.20);color:#DDD6FE}
[data-moss-leader-mode-panel-desc]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-leader-mode-options]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
[data-moss-leader-mode-option]{appearance:none;display:grid;gap:3px;justify-items:start;text-align:left;min-width:0;padding:9px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:transparent;color:var(--dsw-alias-label-primary,#1a1a2e);font:inherit;cursor:pointer;transition:border-color 160ms ease,background-color 160ms ease}
body[data-ds-dark-theme] [data-moss-leader-mode-option]{border-color:rgba(255,255,255,.14)}
[data-moss-leader-mode-option]:hover:not(:disabled){border-color:rgba(124,58,237,.48)}
[data-moss-leader-mode-option]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-leader-mode-option]:focus-visible{outline-color:#A78BFA}
[data-moss-leader-mode-option]:disabled{opacity:.58;cursor:default}
[data-moss-leader-mode-option][aria-pressed="true"]{border-color:rgba(124,58,237,.58);background:rgba(124,58,237,.10);box-shadow:inset 0 0 0 1px rgba(124,58,237,.12)}
body[data-ds-dark-theme] [data-moss-leader-mode-option][aria-pressed="true"]{border-color:rgba(196,181,253,.6);background:rgba(139,92,246,.20)}
[data-moss-leader-mode-option][data-mode="hero"][aria-pressed="true"]{border-color:rgba(14,165,233,.58);background:linear-gradient(135deg,rgba(14,165,233,.12),rgba(139,92,246,.12))}
body[data-ds-dark-theme] [data-moss-leader-mode-option][data-mode="hero"][aria-pressed="true"]{border-color:rgba(125,211,252,.6);background:linear-gradient(135deg,rgba(56,189,248,.18),rgba(139,92,246,.20))}
[data-moss-leader-mode-options] [data-moss-leader-mode-option][data-moss-commander-switch]{position:static;display:grid;width:auto;height:auto;min-width:0;min-height:0;max-width:none;flex:1 1 auto;flex-basis:auto;gap:3px;justify-content:flex-start;justify-items:start;align-items:start;padding:9px 10px;border-radius:8px;box-sizing:border-box;white-space:normal;text-align:left;font:inherit;cursor:pointer}[data-moss-leader-mode-options] [data-moss-leader-mode-option][data-moss-commander-switch][aria-pressed="false"]{background:transparent;border-color:var(--dsw-alias-border-l1,#e2e8f0);box-shadow:none}body[data-ds-dark-theme] [data-moss-leader-mode-options] [data-moss-leader-mode-option][data-moss-commander-switch][aria-pressed="false"]{border-color:rgba(255,255,255,.14)}[data-moss-leader-mode-options] [data-moss-leader-mode-option][data-moss-commander-switch][aria-pressed="false"]:hover:not(:disabled){border-color:rgba(124,58,237,.48)}
[data-moss-leader-mode-option-label]{font-size:13px;font-weight:600;line-height:18px}
[data-moss-leader-mode-option-desc]{font-size:11px;line-height:15px;font-weight:400;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-leader-mode-panel-meta]{display:grid;gap:2px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 3%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-leader-mode-panel-meta] strong{color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}
[data-moss-leader-mode-panel-feedback]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}
[data-moss-leader-mode-panel-feedback][data-moss-leader-mode-feedback-kind="error"]{color:var(--dsw-alias-state-error-primary,#c0392b);font-weight:500}
[data-moss-leader-mode-retry]{height:26px;padding:0 10px;border-radius:6px;border:1px solid rgba(127,127,127,.30);background:transparent;color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;cursor:pointer;font-family:inherit}
[data-moss-leader-mode-retry]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px}
@media (max-width:420px){[data-moss-leader-mode-options]{grid-template-columns:1fr}[data-moss-leader-mode-option]{grid-template-columns:auto 1fr;align-items:center;gap:8px}[data-moss-leader-mode-option-desc]{grid-column:2}}
@media (prefers-reduced-motion: reduce){
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-glow,[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-edge-accent,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-glow,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge-accent{display:none!important}
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-edge,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge{animation:none!important;stroke-dasharray:100 0;opacity:.75}
}
@media (forced-colors: active){
[data-moss-team-model-trigger][data-moss-hero-on="true"] [data-moss-glyph] .moss-hero-layer,[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-layer{display:none!important}
[data-moss-leader-mode-panel]{border-color:CanvasText}
[data-moss-leader-mode-option][aria-pressed="true"]{border-color:Highlight}
}`;

		function commanderErrorOf(error) {
			if (error === null || error === undefined) return { code: "commander-error", message: "未知错误" };
			if (typeof error === "string") return { code: "commander-error", message: error.trim() || "未知错误" };
			const code = teamModelNonEmptyStringOf(error.code) || "commander-error";
			const message = teamModelNonEmptyStringOf(error.message) || code;
			return { code, message };
		}

		function commanderEmptyStateOf(phase = "idle") {
			return { phase, leader: false, mode: "normal", enabled: false, heroEnabled: false, effective: "off", config: null, heroConfig: null, applied: null, updatedAt: null, saving: false, error: null, stateError: null, getError: null, announcement: "", loaded: false };
		}

		function commanderStateIsOnOf(state) {
			return Boolean(state && state.phase === "ready" && state.leader === true && !state.stateError && state.enabled === true && state.effective === "on");
		}

		function leaderModeOf(state) {
			if (!state || state.leader !== true) return "normal";
			if (state.mode === "hero" && !state.stateError) return "hero";
			if (state.mode === "commander" && state.phase === "ready" && !state.stateError) return "commander";
			if (state.phase === "ready" && !state.stateError && commanderStateIsOnOf(state)) return "commander";
			return "normal";
		}

		function commanderStateIsHeroOf(state) {
			return Boolean(state && state.phase === "ready" && state.leader === true && !state.stateError && (state.mode === "hero" || state.heroEnabled === true) && state.effective === "on");
		}

		function heroBlacklistTextOf(config) {
			const list = Array.isArray(config?.toolBlacklist) ? config.toolBlacklist.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
			return list.length ? list.join("、") : HERO_BLACKLIST_FALLBACK;
		}

		async function commanderStateRequestOf(runtime, sessionId, method = "GET", enabled = undefined, signal = undefined) {
			const source = runtime ?? {};
			let explicitFetch = null;
			try {
				explicitFetch = typeof source.fetch === "function" ? source.fetch : (typeof source.fetchImpl === "function" ? source.fetchImpl : null);
			} catch {
				explicitFetch = null;
			}
			const fetchImpl = explicitFetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
			if (!fetchImpl) return { ok: false, error: { code: "fetch-unavailable", message: "网络请求不可用" } };
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!sid) return { ok: false, error: { code: "invalid-session", message: "缺少 sessionId" } };
			const url = `${COMMANDER_ENDPOINT}?sessionId=${encodeURIComponent(sid)}`;
			const verb = String(method ?? "GET").toUpperCase();
			const init = verb === "POST"
				? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: sid, enabled: enabled === true }), ...(signal ? { signal } : {}) }
				: { method: "GET", ...(signal ? { signal } : {}) };
			let response;
			try {
				response = await fetchImpl(url, init);
			} catch (error) {
				if (signal?.aborted || error?.name === "AbortError") return { ok: false, aborted: true, error: { code: "aborted", message: "请求已取消" } };
				return { ok: false, error: { code: "network", message: String(error?.message ?? error) || "网络错误" } };
			}
			const status = typeof response?.status === "number" ? response.status : null;
			let data = null;
			let parsed = true;
			try {
				data = typeof response?.json === "function" ? await response.json() : response;
			} catch {
				parsed = false;
			}
			if (data && typeof data === "object" && data.ok === true) return { ok: true, payload: data, status };
			if (data && typeof data === "object" && data.ok === false) {
				const rawCode = teamModelNonEmptyStringOf(data.error?.code);
				const rawMessage = teamModelNonEmptyStringOf(data.error?.message);
				return { ok: false, status, error: { code: rawCode || "commander-error", message: rawMessage || rawCode || "未知错误" } };
			}
			if (!parsed || (response && response.ok === false)) return { ok: false, status, error: { code: `http-${status ?? "error"}`, message: `指挥官模式接口返回 HTTP ${status ?? "错误"}` } };
			return { ok: false, status, error: { code: "invalid-response", message: "指挥官模式接口返回无效结果" } };
		}

		async function leaderModeStateRequestOf(runtime, sessionId, method = "GET", mode = undefined, signal = undefined) {
			const source = runtime ?? {};
			let explicitFetch = null;
			try {
				explicitFetch = typeof source.fetch === "function" ? source.fetch : (typeof source.fetchImpl === "function" ? source.fetchImpl : null);
			} catch {
				explicitFetch = null;
			}
			const fetchImpl = explicitFetch ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
			if (!fetchImpl) return { ok: false, error: { code: "fetch-unavailable", message: "网络请求不可用" } };
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			if (!sid) return { ok: false, error: { code: "invalid-session", message: "缺少 sessionId" } };
			const url = `${LEADER_MODE_ENDPOINT}?sessionId=${encodeURIComponent(sid)}`;
			const verb = String(method ?? "GET").toUpperCase();
			const init = verb === "POST"
				? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: sid, mode }), ...(signal ? { signal } : {}) }
				: { method: "GET", ...(signal ? { signal } : {}) };
			let response;
			try {
				response = await fetchImpl(url, init);
			} catch (error) {
				if (signal?.aborted || error?.name === "AbortError") return { ok: false, aborted: true, error: { code: "aborted", message: "请求已取消" } };
				return { ok: false, error: { code: "network", message: String(error?.message ?? error) || "网络错误" } };
			}
			const status = typeof response?.status === "number" ? response.status : null;
			let data = null;
			let parsed = true;
			try {
				data = typeof response?.json === "function" ? await response.json() : response;
			} catch {
				parsed = false;
			}
			if (data && typeof data === "object" && data.ok === true) return { ok: true, payload: data, status };
			if (data && typeof data === "object" && data.ok === false) {
				const rawCode = teamModelNonEmptyStringOf(data.error?.code);
				const rawMessage = teamModelNonEmptyStringOf(data.error?.message);
				return { ok: false, status, error: { code: rawCode || "leader-mode-error", message: rawMessage || rawCode || "未知错误" } };
			}
			if (!parsed || (response && response.ok === false)) return { ok: false, status, error: { code: `http-${status ?? "error"}`, message: `Leader 模式接口返回 HTTP ${status ?? "错误"}` } };
			return { ok: false, status, error: { code: "invalid-response", message: "Leader 模式接口返回无效结果" } };
		}

		function createCommanderStore() {
			const records = new Map();
			let globalAttached = false;
			const isHiddenDoc = () => typeof document !== "undefined" && document.visibilityState === "hidden";
			const ensureRecord = (sessionId) => {
				let record = records.get(sessionId);
				if (!record) {
					record = { sessionId, state: commanderEmptyStateOf("idle"), listeners: new Set(), activeCount: 0, runtime: null, epoch: 0, controller: null, inFlight: false, stale: false, lastAt: 0, trailing: null, savingRef: false };
					records.set(sessionId, record);
				}
				return record;
			};
			const clearTrailing = (record) => {
				if (record.trailing !== null) {
					clearTimeout(record.trailing);
					record.trailing = null;
				}
			};
			const emit = (record) => {
				for (const listener of [...record.listeners]) {
					try { listener(record.state); } catch {}
				}
			};
			const setState = (record, next) => {
				record.state = next;
				emit(record);
			};
			const patchState = (record, patch) => setState(record, { ...record.state, ...patch });
			const abortGet = (record, invalidate) => {
				clearTrailing(record);
				record.stale = false;
				if (record.controller) {
					const controller = record.controller;
					record.controller = null;
					record.inFlight = false;
					try { controller.abort(); } catch {}
				}
				if (invalidate && !record.savingRef) record.epoch += 1;
			};
			const applyGetResult = (record, result) => {
				if (result?.ok === true) {
					const data = result.payload ?? {};
					if (data.leader === true) {
						const effective = typeof data.effective === "string" ? data.effective : (data.enabled === true ? "on" : "off");
						const stateError = effective === "invalid" || effective === "unavailable"
							? commanderErrorOf(data.error ?? { code: effective, message: effective === "invalid" ? "指挥官模式状态文件损坏" : "指挥官模式状态存储不可用" })
							: null;
						const mode = (typeof data.mode === "string" && LEADER_MODE_IDS.includes(data.mode)) ? data.mode : ((effective === "on" && data.enabled === true) ? "commander" : "normal");
						const heroEnabled = data.heroEnabled === true || mode === "hero";
						const heroConfig = data.heroConfig ?? (data.config && typeof data.config === "object" && data.config.hero ? data.config.hero : null) ?? record.state.heroConfig ?? null;
						setState(record, {
							...record.state,
							phase: "ready",
							leader: true,
							mode,
							enabled: data.enabled === true,
							heroEnabled,
							effective,
							config: data.config ?? record.state.config ?? null,
							heroConfig,
							applied: data.applied ?? record.state.applied ?? null,
							updatedAt: data.updatedAt ?? record.state.updatedAt ?? null,
							saving: false,
							error: null,
							stateError,
							getError: null,
							announcement: record.state.phase === "ready" && record.state.leader && !stateError ? record.state.announcement : "",
							pendingMode: null,
							loaded: true,
						});
					} else {
						setState(record, { ...commanderEmptyStateOf("hidden"), loaded: true });
					}
					return;
				}
				const err = commanderErrorOf(result?.error);
				if (err.code === "not-leader") setState(record, { ...commanderEmptyStateOf("hidden"), loaded: true });
				else setState(record, { ...commanderEmptyStateOf("failed-hidden"), loaded: true, getError: err });
			};
			const refresh = (sessionId, runtime = undefined, options = {}) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid) return;
				const record = ensureRecord(sid);
				if (runtime) record.runtime = runtime;
				const force = options.force === true;
				if (record.savingRef) return;
				if (!force && isHiddenDoc()) return;
				const now = Date.now();
				const elapsed = now - record.lastAt;
				if (!force && record.lastAt > 0 && elapsed < COMMANDER_REFRESH_MIN_MS) {
					if (record.trailing === null) {
						record.trailing = setTimeout(() => {
							record.trailing = null;
							if (!record.savingRef && !isHiddenDoc()) refresh(sid, record.runtime, { force: true });
						}, Math.max(1, COMMANDER_REFRESH_MIN_MS - elapsed));
					}
					return;
				}
				if (record.inFlight) {
					record.stale = true;
					return;
				}
				clearTrailing(record);
				record.inFlight = true;
				record.lastAt = now;
				const requestEpoch = record.epoch;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				record.controller = controller;
				if (record.state.phase !== "ready" && record.state.phase !== "loading") patchState(record, { phase: "loading", getError: null });
				Promise.resolve(commanderStateRequestOf(record.runtime, sid, "GET", undefined, controller?.signal)).then((result) => {
					if (record.controller === controller) {
						record.controller = null;
						record.inFlight = false;
					}
					if (record.epoch !== requestEpoch || record.savingRef) return;
					applyGetResult(record, result);
					if (record.stale && !record.savingRef) {
						record.stale = false;
						refresh(sid, record.runtime, { force: true });
					}
				}).catch((error) => {
					if (record.controller === controller) {
						record.controller = null;
						record.inFlight = false;
					}
					if (record.epoch !== requestEpoch || record.savingRef) return;
					setState(record, { ...commanderEmptyStateOf("failed-hidden"), loaded: true, getError: commanderErrorOf(error) });
				});
			};
			const ensure = (sessionId, runtime = undefined) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid) return;
				const record = ensureRecord(sid);
				if (runtime) record.runtime = runtime;
				if (!record.state.loaded && !record.inFlight && !record.savingRef) refresh(sid, record.runtime);
			};
			const toggle = async (sessionId, enabled, runtime = undefined) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid) return { ok: false, error: { code: "invalid-session", message: "缺少 sessionId" } };
				const record = ensureRecord(sid);
				if (runtime) record.runtime = runtime;
				if (record.savingRef) return { ok: false, error: { code: "saving", message: "正在保存指挥官模式" } };
				if (!(record.state.phase === "ready" && record.state.leader === true) || record.state.stateError) return { ok: false, error: { code: "not-leader", message: "指挥官模式当前不可切换" } };
				const postEpoch = record.epoch + 1;
				record.epoch = postEpoch;
				record.savingRef = true;
				abortGet(record, false);
				patchState(record, { saving: true, error: null, announcement: "", pendingMode: "commander", lastRequestMode: "commander" });
				let result;
				try {
					result = await commanderStateRequestOf(record.runtime, sid, "POST", enabled === true);
				} catch (error) {
					result = { ok: false, error: { code: "network", message: String(error?.message ?? error) || "网络错误" } };
				}
				if (record.epoch !== postEpoch) return { ok: false, error: { code: "superseded", message: "请求已过期" } };
				record.epoch = postEpoch + 1;
				record.savingRef = false;
				if (!result?.ok) {
					const err = commanderErrorOf(result?.error);
					if (result?.status === 403 || result?.status === 404 || err.code === "not-leader") {
						setState(record, { ...commanderEmptyStateOf("hidden"), loaded: true });
					} else {
						patchState(record, { saving: false, error: err, announcement: "", pendingMode: null });
					}
					return result;
				}
				const data = result.payload ?? {};
				if (typeof data.enabled !== "boolean") {
					const err = { code: "invalid-response", message: "指挥官模式接口返回无效结果" };
					patchState(record, { saving: false, error: err, announcement: "" });
					return { ok: false, error: err };
				}
				const legacyMode = data.mode === "hero" || data.mode === "commander" ? data.mode : (data.enabled === true ? "commander" : "normal");
				setState(record, {
					...record.state,
					phase: "ready",
					leader: true,
					mode: legacyMode,
					enabled: data.enabled === true,
					heroEnabled: legacyMode === "hero",
					effective: typeof data.effective === "string" ? data.effective : (data.enabled === true ? "on" : "off"),
					config: data.config ?? record.state.config ?? null,
					heroConfig: data.heroConfig ?? record.state.heroConfig ?? null,
					applied: data.applied ?? record.state.applied ?? null,
					updatedAt: data.updatedAt ?? record.state.updatedAt ?? null,
					saving: false,
					pendingMode: null,
					lastRequestMode: "commander",
					error: null,
					stateError: null,
					getError: null,
					loaded: true,
					announcement: data.enabled === true ? "指挥官模式已开启" : "指挥官模式已关闭",
				});
				return result;
			};
			const setMode = async (sessionId, mode, runtime = undefined) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid) return { ok: false, error: { code: "invalid-session", message: "缺少 sessionId" } };
				if (!LEADER_MODE_IDS.includes(mode)) return { ok: false, error: { code: "invalid-mode", message: "mode 必须是 normal / commander / hero 之一" } };
				const record = ensureRecord(sid);
				if (runtime) record.runtime = runtime;
				if (record.savingRef) return { ok: false, error: { code: "saving", message: "正在保存 Leader 模式" } };
				if (!(record.state.phase === "ready" && record.state.leader === true)) return { ok: false, error: { code: "not-leader", message: "Leader 模式当前不可切换" } };
				if (record.state.stateError && mode !== "normal") return { ok: false, error: { code: "leader-mode-unavailable", message: "Leader 模式状态异常，仅可切回普通模式" } };
				const postEpoch = record.epoch + 1;
				record.epoch = postEpoch;
				record.savingRef = true;
				abortGet(record, false);
				patchState(record, { saving: true, error: null, announcement: "", pendingMode: mode, lastRequestMode: mode });
				let result;
				try {
					result = await leaderModeStateRequestOf(record.runtime, sid, "POST", mode);
				} catch (error) {
					result = { ok: false, error: { code: "network", message: String(error?.message ?? error) || "网络错误" } };
				}
				if (record.epoch !== postEpoch) return { ok: false, error: { code: "superseded", message: "请求已过期" } };
				record.epoch = postEpoch + 1;
				record.savingRef = false;
				if (!result?.ok) {
					const err = commanderErrorOf(result?.error);
					if (result?.status === 403 || result?.status === 404 || err.code === "not-leader") {
						setState(record, { ...commanderEmptyStateOf("hidden"), loaded: true });
					} else {
						patchState(record, { saving: false, error: err, announcement: "", pendingMode: null });
					}
					return result;
				}
				const data = result.payload ?? {};
				if (typeof data.mode !== "string" || !LEADER_MODE_IDS.includes(data.mode)) {
					const err = { code: "invalid-response", message: "Leader 模式接口返回无效结果" };
					patchState(record, { saving: false, error: err, announcement: "" });
					return { ok: false, error: err };
				}
				const commanderConfig = data.config && typeof data.config === "object" && data.config.commander && typeof data.config.commander === "object" ? data.config.commander : (data.config ?? record.state.config ?? null);
				const heroConfig = data.heroConfig ?? (data.config && typeof data.config === "object" && data.config.hero ? data.config.hero : null) ?? record.state.heroConfig ?? null;
				setState(record, {
					...record.state,
					phase: "ready",
					leader: true,
					mode: data.mode,
					enabled: data.enabled === true || data.mode === "commander",
					heroEnabled: data.heroEnabled === true || data.mode === "hero",
					effective: typeof data.effective === "string" ? data.effective : (data.mode === "normal" ? "off" : "on"),
					config: commanderConfig,
					heroConfig,
					applied: data.applied ?? record.state.applied ?? null,
					updatedAt: data.updatedAt ?? record.state.updatedAt ?? null,
					saving: false,
					pendingMode: null,
					lastRequestMode: data.mode,
					error: null,
					stateError: null,
					getError: null,
					loaded: true,
					announcement: data.mode === "hero" ? "英雄模式已开启" : (data.mode === "commander" ? "指挥官模式已开启" : "已切换为普通模式"),
				});
				return result;
			};
			const refreshActive = () => {
				for (const record of records.values()) if (record.activeCount > 0) refresh(record.sessionId, record.runtime);
			};
			const onFocus = () => {
				if (isHiddenDoc()) return;
				refreshActive();
			};
			const onVisibility = () => {
				if (isHiddenDoc()) {
					for (const record of records.values()) clearTrailing(record);
					return;
				}
				refreshActive();
			};
			const attachGlobal = () => {
				if (globalAttached) return;
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("focus", onFocus);
				if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", onVisibility);
				globalAttached = true;
			};
			const detachGlobalIfNone = () => {
				if (!globalAttached) return;
				let any = false;
				for (const record of records.values()) if (record.activeCount > 0) { any = true; break; }
				if (any) return;
				if (typeof window !== "undefined" && typeof window.removeEventListener === "function") window.removeEventListener("focus", onFocus);
				if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("visibilitychange", onVisibility);
				globalAttached = false;
			};
			const watch = (sessionId, listener, runtime = undefined) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid) return () => {};
				const record = ensureRecord(sid);
				if (runtime) record.runtime = runtime;
				if (typeof listener === "function") record.listeners.add(listener);
				record.activeCount += 1;
				attachGlobal();
				ensure(sid, record.runtime);
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					if (typeof listener === "function") record.listeners.delete(listener);
					record.activeCount = Math.max(0, record.activeCount - 1);
					if (record.activeCount === 0) abortGet(record, true);
					detachGlobalIfNone();
				};
			};
			const getState = (sessionId) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				const record = sid ? records.get(sid) : null;
				return record ? record.state : commanderEmptyStateOf("idle");
			};
			const setRuntime = (sessionId, runtime) => {
				const sid = typeof sessionId === "string" ? sessionId.trim() : "";
				if (!sid || !runtime) return;
				ensureRecord(sid).runtime = runtime;
			};
			const reset = () => {
				for (const record of records.values()) {
					clearTrailing(record);
					record.epoch += 1;
					if (record.controller) {
						try { record.controller.abort(); } catch {}
						record.controller = null;
						record.inFlight = false;
					}
					record.listeners.clear();
					record.activeCount = 0;
				}
				records.clear();
				detachGlobalIfNone();
			};
			return { refresh, ensure, toggle, setMode, watch, getState, setRuntime, reset, records };
		}

		const commanderStore = createCommanderStore();

		function useCommanderStateOf(sessionId = null, runtime = null, active = true) {
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			const [, setTick] = React.useState(0);
			const runtimeRef = React.useRef(runtime);
			runtimeRef.current = runtime;
			React.useEffect(() => {
				if (!sid || active !== true) return undefined;
				const listener = () => setTick((value) => value + 1);
				return commanderStore.watch(sid, listener, runtimeRef.current);
			}, [sid, active]);
			React.useEffect(() => {
				if (!sid || active !== true) return;
				commanderStore.setRuntime(sid, runtimeRef.current);
			}, [sid, active, runtime]);
			return active === true && sid ? commanderStore.getState(sid) : commanderEmptyStateOf("idle");
		}

		function commanderWhitelistTextOf(config) {
			const list = Array.isArray(config?.toolWhitelist) ? config.toolWhitelist.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
			return list.length ? list.join("、") : COMMANDER_WHITELIST_FALLBACK;
		}

		function CommanderModePanel({ sessionId = null, runtime = null }) {
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			const state = useCommanderStateOf(sid, runtime, Boolean(sid));
			if (!sid || state.phase === "hidden") return null;
			const mark = h("span", { "data-moss-commander-panel-mark": true, "aria-hidden": "true" });
			if (state.phase === "failed-hidden") {
				const err = state.getError || { code: "commander-unavailable", message: "指挥官模式接口不可用" };
				return h("section", { "data-moss-commander-panel": true, "data-moss-commander-panel-status": "unavailable", "aria-labelledby": "moss-team-commander-title" },
					h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", minWidth: 0 }, "data-moss-commander-panel-head": true },
						mark,
						h("h3", { id: "moss-team-commander-title", "data-moss-commander-panel-title": true }, "指挥官模式"),
						h("span", { "data-moss-commander-panel-badge": true }, "不可用")
					),
					h("div", { "data-moss-commander-panel-desc": true }, "只保留 dmt_* 任务板工具与 tdb_recall 记忆召回；具体调研与执行交给成员。"),
					h("div", { "data-moss-commander-panel-meta": true },
						h("div", null, "当前状态：", h("strong", null, "不可用（后端未就绪或状态读取失败）")),
						h("div", null, `原因：${err.message || err.code}`)
					),
					h("div", { "data-moss-commander-panel-feedback": true, "data-moss-commander-feedback-kind": "error", role: "alert" }, `指挥官模式暂不可用：${err.message || err.code}；不影响团队模型设置，服务就绪后可重试。`),
					h("div", { "data-moss-commander-panel-actions": true },
						h("button", { type: "button", "data-moss-commander-retry": true, onClick: () => commanderStore.refresh(sid, runtime, { force: true }) }, "重试读取")
					)
				);
			}
			if (state.phase !== "ready") {
				return h("section", { "data-moss-commander-panel": true, "data-moss-commander-panel-status": "loading", "aria-labelledby": "moss-team-commander-title", "aria-busy": "true" },
					h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", minWidth: 0 }, "data-moss-commander-panel-head": true },
						mark,
						h("h3", { id: "moss-team-commander-title", "data-moss-commander-panel-title": true }, "指挥官模式"),
						h("span", { "data-moss-commander-panel-badge": true }, "读取中")
					),
					h("div", { "data-moss-commander-panel-desc": true }, "正在读取指挥官模式状态…")
				);
			}
			const busy = state.saving === true;
			const on = state.enabled === true;
			const err = state.error;
			const errText = err ? `指挥官模式切换失败：${err.message}（当前仍为${on ? "已开启" : "已关闭"}）` : "";
			if (state.stateError) {
				const reason = state.stateError.message || state.stateError.code;
				return h("section", { "data-moss-commander-panel": true, "data-moss-commander-panel-status": "unavailable", "aria-labelledby": "moss-team-commander-title" },
					h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", minWidth: 0 }, "data-moss-commander-panel-head": true },
						mark,
						h("h3", { id: "moss-team-commander-title", "data-moss-commander-panel-title": true }, "指挥官模式"),
						h("span", { "data-moss-commander-panel-badge": true }, "不可用")
					),
					h("div", { "data-moss-commander-panel-desc": true }, "只保留 dmt_* 任务板工具与 tdb_recall 记忆召回；具体调研与执行交给成员。"),
					h("div", { "data-moss-commander-panel-meta": true },
						h("div", null, "当前状态：", h("strong", null, "不可用（状态异常）")),
						h("div", null, `原因：${reason}`)
					),
					h("div", { "data-moss-commander-panel-feedback": true, "data-moss-commander-feedback-kind": "error", role: "alert" }, `指挥官模式当前不可用：${reason}；修复状态后点击重试，不会使用普通模式冒充已开启。`),
					h("div", { "data-moss-commander-panel-actions": true },
						h("button", { type: "button", "data-moss-commander-retry": true, onClick: () => commanderStore.refresh(sid, runtime, { force: true }) }, "重试读取")
					)
				);
			}
			const whitelistText = commanderWhitelistTextOf(state.config);
			const statusText = busy ? "正在保存指挥官模式…" : (err ? errText : (state.announcement || ""));
			const switchTitle = busy ? "正在保存指挥官模式…" : (err ? errText : (on ? "点击关闭指挥官模式" : "点击开启指挥官模式"));
			return h("section", { "data-moss-commander-panel": true, "data-moss-commander-panel-status": "ready", "data-moss-commander-enabled": on ? "true" : "false", "aria-labelledby": "moss-team-commander-title" },
				h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px", minWidth: 0 }, "data-moss-commander-panel-head": true },
					mark,
					h("h3", { id: "moss-team-commander-title", "data-moss-commander-panel-title": true }, "指挥官模式"),
					h("span", { "data-moss-commander-panel-badge": true, "data-moss-commander-panel-badge-on": on ? "true" : "false" }, on ? "已开启" : "已关闭")
				),
				h("div", { "data-moss-commander-panel-desc": true }, "开启后只保留 dmt_* 任务板工具与 tdb_recall 记忆召回；指挥官专注分派、验收、评论与收口，具体调研与执行交给成员。"),
				h("div", { "data-moss-commander-panel-meta": true },
					h("div", null, "当前白名单：", h("strong", null, whitelistText)),
					h("div", null, "生效状态：", h("strong", null, on ? "已开启" : "已关闭"))
				),
				h("div", { "data-moss-commander-panel-row": true },
					h("div", { "data-moss-commander-switch-label": true },
						h("span", null, "启用指挥官模式"),
						h("span", { "data-moss-commander-switch-sub": true }, on ? "当前仅白名单工具可用；关闭恢复普通 leader 工具策略" : "当前为普通 leader 工具策略；开启后收窄到独立白名单")
					),
					h("button", {
						type: "button",
						role: "switch",
						"aria-checked": on ? "true" : "false",
						"aria-label": "指挥官模式",
						"aria-busy": busy ? "true" : undefined,
						disabled: busy,
						title: switchTitle,
						"data-moss-commander-switch": true,
						"data-moss-commander-switch-on": on ? "true" : "false",
						onClick: () => { if (!busy) commanderStore.toggle(sid, !on, runtime); }
					}, h("span", { "data-moss-commander-switch-knob": true, "aria-hidden": "true" }))
				),
				statusText || err ? h("div", { "data-moss-commander-panel-feedback": true, "data-moss-commander-feedback-kind": err && !busy ? "error" : "status", role: err && !busy ? "alert" : "status", "aria-live": "polite" }, statusText) : null
			);
		}

		function LeaderModePanel({ sessionId = null, runtime = null }) {
			const sid = typeof sessionId === "string" ? sessionId.trim() : "";
			const state = useCommanderStateOf(sid, runtime, Boolean(sid));
			if (!sid || state.phase === "hidden") return null;
			const mark = h("span", { "data-moss-leader-mode-panel-mark": true, "aria-hidden": "true" });
			const unavailable = (err, hint) => h("section", { "data-moss-leader-mode-panel": true, "data-moss-leader-mode-panel-status": "unavailable", "data-moss-commander-panel": true, "data-moss-commander-panel-status": "unavailable", "data-moss-commander-enabled": "false", "aria-labelledby": "moss-team-leader-mode-title" },
				h("div", { "data-moss-leader-mode-panel-head": true }, mark, h("h3", { id: "moss-team-leader-mode-title", "data-moss-leader-mode-panel-title": true }, "Leader 模式"), h("span", { "data-moss-leader-mode-panel-badge": true }, "不可用")),
				h("div", { "data-moss-leader-mode-panel-desc": true }, "当前不能切换 Leader 模式；不会用普通模式冒充已开启。"),
				h("div", { "data-moss-leader-mode-panel-feedback": true, "data-moss-leader-mode-feedback-kind": "error", "data-moss-commander-panel-feedback": true, "data-moss-commander-feedback-kind": "error", role: "alert" }, `${hint}${err?.message || err?.code || "未知错误"}`),
				h("div", null, h("button", { type: "button", "data-moss-leader-mode-retry": true, "data-moss-commander-retry": true, onClick: () => commanderStore.refresh(sid, runtime, { force: true }) }, "重试读取"))
			);
			if (state.phase === "failed-hidden") {
				const err = state.getError || { code: "leader-mode-unavailable", message: "Leader 模式接口不可用" };
				return unavailable(err, "Leader 模式暂不可用：");
			}
			if (state.phase !== "ready") {
				return h("section", { "data-moss-leader-mode-panel": true, "data-moss-leader-mode-panel-status": "loading", "data-moss-commander-panel": true, "data-moss-commander-panel-status": "loading", "data-moss-commander-enabled": "false", "aria-busy": "true", "aria-labelledby": "moss-team-leader-mode-title" },
					h("div", { "data-moss-leader-mode-panel-head": true }, mark, h("h3", { id: "moss-team-leader-mode-title", "data-moss-leader-mode-panel-title": true }, "Leader 模式"), h("span", { "data-moss-leader-mode-panel-badge": true }, "读取中")),
					h("div", { "data-moss-leader-mode-panel-desc": true }, "正在读取 Leader 模式状态…")
				);
			}
			if (state.stateError) return unavailable(state.stateError, "Leader 模式当前不可用：");
			const mode = leaderModeOf(state);
			const busy = state.saving === true;
			const err = state.error;
			const labels = { normal: "普通模式", commander: "指挥官模式", hero: "英雄模式" };
			const options = [
				{ id: "normal", label: "普通", desc: "自行决定亲自或与成员协作" },
				{ id: "commander", label: "指挥官", desc: "只做指挥，白名单工具" },
				{ id: "hero", label: "英雄", desc: "亲自处理所有事宜，记事本" },
			];
			const commanderOn = commanderStateIsOnOf(state);
			const effectiveOn = mode !== "normal";
			const pendingLabel = state.pendingMode === "hero" ? "英雄模式" : (state.pendingMode === "normal" ? "普通模式" : "指挥官模式");
			const statusText = busy ? `正在保存${pendingLabel}…` : (err ? (state.lastRequestMode === "commander" ? `指挥官模式切换失败：${err.message}（当前仍为${commanderOn ? "已开启" : "已关闭"}）` : `切换失败：${err.message}（当前仍为${labels[mode]}）`) : (state.announcement || ""));
			const whitelistText = commanderWhitelistTextOf(state.config);
			const blacklistText = heroBlacklistTextOf(state.heroConfig);
			return h("section", { "data-moss-leader-mode-panel": true, "data-moss-leader-mode-panel-status": "ready", "data-moss-leader-mode": mode, "data-moss-commander-panel": true, "data-moss-commander-panel-status": "ready", "data-moss-commander-enabled": commanderOn ? "true" : "false", "aria-labelledby": "moss-team-leader-mode-title" },
				h("div", { "data-moss-leader-mode-panel-head": true },
					mark,
					h("h3", { id: "moss-team-leader-mode-title", "data-moss-leader-mode-panel-title": true }, "Leader 模式"),
					h("span", { "data-moss-leader-mode-panel-badge": true, "data-moss-leader-mode-badge-on": mode === "normal" ? "false" : "true" }, labels[mode])
				),
				h("div", { "data-moss-leader-mode-panel-desc": true }, "普通模式由 leader 自行决定协作方式；指挥官模式只保留白名单工具与分派验收；英雄模式由 leader 负责所有事宜，任务板作为记事本，成员协作工具不可用。"),
				h("div", { "data-moss-leader-mode-options": true, role: "group", "aria-label": "Leader 模式" },
					options.map((item) => {
						const isCommander = item.id === "commander";
						const active = isCommander ? commanderOn : mode === item.id;
						const props = {
							key: item.id,
							type: "button",
							"data-moss-leader-mode-option": item.id,
							"data-mode": item.id,
							"aria-pressed": active ? "true" : "false",
							"aria-busy": busy ? "true" : undefined,
							disabled: busy,
							title: busy ? (isCommander ? "正在保存指挥官模式…" : `正在保存${pendingLabel}…`) : `切换到${item.label}模式`,
							onClick: () => {
								if (busy) return;
								if (isCommander) commanderStore.toggle(sid, !commanderOn, runtime);
								else if (mode !== item.id) commanderStore.setMode(sid, item.id, runtime);
							},
						};
						if (isCommander) {
							props.role = SWITCH_ROLE;
							props["aria-checked"] = commanderOn ? "true" : "false";
							props["aria-label"] = "指挥官模式";
							props["data-moss-commander-switch"] = true;
							props["data-moss-commander-switch-on"] = commanderOn ? "true" : "false";
						}
						return h("button", props, h("span", { "data-moss-leader-mode-option-label": true }, item.label), h("span", { "data-moss-leader-mode-option-desc": true }, item.desc));
					})
				),
				h("div", { "data-moss-leader-mode-panel-meta": true },
					h("div", null, "当前模式：", h("strong", null, labels[mode])),
					...(mode === "hero" ? [] : [h("div", { key: "whitelist" }, "当前白名单：", h("strong", null, whitelistText))]),
					h("div", null, "生效状态：", h("strong", null, effectiveOn ? "已开启" : "已关闭")),
					h("div", null, mode === "hero" ? "已禁用团队工具：" : "英雄黑名单：", h("strong", null, blacklistText))
				),
				statusText || err ? h("div", { "data-moss-leader-mode-panel-feedback": true, "data-moss-leader-mode-feedback-kind": err && !busy ? "error" : "status", "data-moss-commander-panel-feedback": true, "data-moss-commander-feedback-kind": err && !busy ? "error" : "status", role: err && !busy ? "alert" : "status", "aria-live": "polite" }, statusText) : null
			);
		}

		function TeamModelSettingsButton({ sessionId = null, runtime = null }) {
			const runtimeRef = React.useRef(runtime);
			runtimeRef.current = runtime;
			const sessions = runtime?.sessions ?? null;
			const modelDirectories = runtime?.modelDirectories ?? null;
			const remote = runtime?.remote ?? null;
			const snapshot = useTeamModelSnapshotOf(sessions?.list);
			const visible = teamModelSettingsVisibleOf({ sessionId, snapshot, sessions });
			const [openFor, setOpenFor] = React.useState(null);
			const triggerRef = React.useRef(null);
			const wasOpenRef = React.useRef(false);
			const lastOpenSessionRef = React.useRef(null);
			const open = visible && openFor !== null && openFor === sessionId;
			React.useEffect(() => {
				if (wasOpenRef.current && !open) {
					if (lastOpenSessionRef.current === sessionId) {
						try { triggerRef.current?.focus?.(); } catch {}
					}
				}
				wasOpenRef.current = open;
				if (open) lastOpenSessionRef.current = sessionId;
			}, [open, sessionId]);
			React.useEffect(() => {
				if (openFor !== null && (!visible || openFor !== sessionId)) setOpenFor(null);
			}, [visible, sessionId, openFor]);
			const commanderState = useCommanderStateOf(sessionId, runtime, visible);
			const lastCommanderSnapshotRef = React.useRef(snapshot);
			React.useEffect(() => {
				if (lastCommanderSnapshotRef.current === snapshot) return;
				lastCommanderSnapshotRef.current = snapshot;
				if (!visible || !sessionId) return;
				commanderStore.refresh(sessionId, runtimeRef.current);
			}, [snapshot, visible, sessionId]);
			if (!visible) return null;
			const commanderOn = commanderStateIsOnOf(commanderState);
			const heroOn = commanderStateIsHeroOf(commanderState);
			const dialogRuntime = {
				sessions,
				modelDirectories,
				remote,
				fetch: (...args) => {
					const { fetchImpl } = teamModelRuntimePartsOf(runtimeRef.current);
					if (typeof fetchImpl !== "function") return Promise.reject(Object.assign(new Error("网络请求不可用"), { code: "fetch-unavailable" }));
					return fetchImpl(...args);
				}
			};
			return h(
				React.Fragment,
				null,
				h("button", {
					ref: triggerRef,
					type: "button",
					...TEAM_MODEL_TRIGGER_ATTR,
					"aria-label": "团队模型设置",
					title: "团队模型设置",
					"aria-haspopup": "dialog",
					"aria-expanded": open ? "true" : "false",
					style: teamModelStyles.trigger,
					...(commanderOn ? { "data-moss-commander-on": "true" } : {}),
					...(heroOn ? { "data-moss-hero-on": "true" } : {}),
					onClick: () => { lastOpenSessionRef.current = sessionId; setOpenFor(sessionId); }
				}, h(MossGlyph, { size: 14, burn: true, ...(heroOn ? { hero: true } : {}) })),
				open ? h(TeamModelSettingsDialog, { sessionId, runtime: dialogRuntime, onClose: () => setOpenFor(null) }) : null
			);
		}

		function TeamModelSettingsDialog({ sessionId = null, runtime = null, onClose = null }) {
			const parts = teamModelRuntimePartsOf(runtime);
			const snapshot = useTeamModelSnapshotOf(parts.sessions?.list);
			const snapshotRef = React.useRef(snapshot);
			snapshotRef.current = snapshot;
			const [mode, setMode] = React.useState(TEAM_MODEL_MODES.ROLE);
			const [drafts, setDrafts] = React.useState({});
			const [initialized, setInitialized] = React.useState(false);
			const [catalogState, setCatalogState] = React.useState({ status: "loading", groups: [], error: null });
			const [directoryCurrent, setDirectoryCurrent] = React.useState(null);
			const [overrides, setOverrides] = React.useState({});
			const [results, setResults] = React.useState({});
			const [submitting, setSubmitting] = React.useState(false);
			const [progress, setProgress] = React.useState({ done: 0, total: 0 });
			const [reloadTick, setReloadTick] = React.useState(0);
			const [policyState, setPolicyState] = React.useState({ status: "loading", policy: null, error: null });
			const [policyReloadTick, setPolicyReloadTick] = React.useState(0);
			const [policySaveError, setPolicySaveError] = React.useState("");
			const [policyOutcome, setPolicyOutcome] = React.useState(null);
			const submittingRef = React.useRef(false);
			const dialogRef = React.useRef(null);
			const closeRef = React.useRef(null);

			React.useEffect(() => {
				try { closeRef.current?.focus?.(); } catch { /* ignore */ }
			}, []);

			React.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKey = (event) => {
					if (event?.key !== "Escape") return;
					const dialog = dialogRef.current;
					if (dialog && event.target && dialog.contains?.(event.target)) return;
					if (submittingRef.current) return;
					event.preventDefault?.();
					event.stopPropagation?.();
					onClose?.();
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [onClose]);

			React.useEffect(() => {
				if (typeof document === "undefined" || !document.body) return undefined;
				const body = document.body;
				const previousOverflow = body.style?.overflow ?? "";
				if (body.style) body.style.overflow = "hidden";
				return () => { if (body.style) body.style.overflow = previousOverflow; };
			}, []);

			React.useEffect(() => {
				let alive = true;
				let unsubscribe = null;
				setCatalogState({ status: "loading", groups: [], error: null });
				const load = async () => {
					let groups = [];
					let current = null;
					let loaded = false;
					let error = "";
					let directory = null;
					try {
						if (parts.modelDirectories && typeof parts.modelDirectories.directoryFor === "function") {
							directory = parts.modelDirectories.directoryFor(sessionId);
							const returned = await directory.load();
							const storeSnap = directory.store && typeof directory.store.getSnapshot === "function" ? directory.store.getSnapshot() : returned;
							if (!storeSnap) throw new Error("模型目录为空");
							groups = Array.isArray(storeSnap.groups) ? storeSnap.groups : [];
							current = teamModelSelectionOf(storeSnap.current);
							if (storeSnap.status === "error" && !groups.length) throw new Error(storeSnap.error || "模型目录加载失败");
							loaded = true;
							if (directory.store && typeof directory.store.subscribe === "function") {
								unsubscribe = directory.store.subscribe(() => {
									if (!alive) return;
									const next = directory.store.getSnapshot();
									if (!next) return;
									const nextGroups = Array.isArray(next.groups) ? next.groups : [];
									setDirectoryCurrent(teamModelSelectionOf(next.current));
									setCatalogState((prev) => {
										if (!nextGroups.length && next.status === "error") return { status: "error", groups: [], error: next.error || "模型目录加载失败" };
										return { status: "ready", groups: nextGroups.length ? nextGroups : prev.groups, error: null };
									});
								});
							}
						}
					} catch (primaryError) {
						error = String(primaryError?.message ?? primaryError);
					}
					if (!loaded) {
						try {
							if (!parts.remote?.models || typeof parts.remote.models.catalog !== "function") throw new Error(error || "模型目录服务不可用");
							const response = await parts.remote.models.catalog();
							if (!response || response.ok !== true) throw new Error(teamModelRemoteErrorTextOf(response?.error));
							groups = Array.isArray(response.value?.groups) ? response.value.groups : [];
							current = teamModelCurrentOf(snapshotRef.current, sessionId) ?? teamModelSelectionOf(response.value?.default);
							error = "";
							loaded = true;
						} catch (fallbackError) {
							error = String(fallbackError?.message ?? fallbackError) || error || "模型目录加载失败";
						}
					}
					if (!alive) {
						try { unsubscribe?.(); } catch { /* ignore */ }
						return;
					}
					if (loaded) {
						setDirectoryCurrent(current);
						setCatalogState({ status: "ready", groups, error: null });
					} else {
						setCatalogState({ status: "error", groups: [], error: error || "模型目录加载失败" });
					}
				};
				load();
				return () => {
					alive = false;
					try { unsubscribe?.(); } catch { /* ignore */ }
				};
			}, [sessionId, reloadTick]);

			React.useEffect(() => {
				let alive = true;
				setPolicyState({ status: "loading", policy: null, error: null });
				(async () => {
					const result = await teamModelPolicyRequestOf(parts, sessionId, "GET");
					if (!alive) return;
					if (result.ok) setPolicyState({ status: "ready", policy: result.policy ?? null, error: null });
					else setPolicyState({ status: "error", policy: null, error: result.error?.message || "读取模型策略失败" });
				})();
				return () => { alive = false; };
			}, [sessionId, policyReloadTick]);

			const members = teamModelMembersOf({ rootId: sessionId, snapshot });
			const catalog = teamModelCatalogOf(catalogState.groups);
			const currentMap = teamModelCurrentMapOf({ rootId: sessionId, members, snapshot, directoryCurrent, overrides });
			const defaultDrafts = teamModelDraftMapOf({ rootId: sessionId, members, currentMap });
			const draftsView = initialized ? { ...defaultDrafts, ...drafts } : defaultDrafts;
			const switchableMembers = members.filter((member) => member.switchable);
			const unsupportedMembers = members.filter((member) => !member.switchable);
			const unified = teamModelUnifiedMemberSelectionOf({ members, drafts: draftsView });
			const plan = catalogState.status === "ready" && initialized
				? teamModelChangePlanOf({ rootId: sessionId, mode, members, drafts: draftsView, currentMap, catalog })
				: [];
			const catalogReady = catalogState.status === "ready";
			const catalogEmpty = catalogReady && catalog.options.length === 0;
			const resultEntries = Object.entries(results);
			const successCount = resultEntries.filter(([, result]) => result?.status === "success").length;
			const failureEntries = resultEntries.filter(([, result]) => result?.status === "failure");
			const failureCount = failureEntries.length;
			const leaderCurrent = currentMap[sessionId] ?? null;
			const leaderDraft = teamModelSelectionOf(draftsView[sessionId]);
			const policyLoaded = policyState.status === "ready";
			const savedPolicy = policyLoaded ? policyState.policy : null;
			const hasSwitchableMembers = switchableMembers.length > 0;
			const desiredRolePolicy = mode === TEAM_MODEL_MODES.ROLE && hasSwitchableMembers && unified.status === "uniform"
				? teamModelRolePolicyOf({ leader: leaderDraft, member: unified.selection, catalog })
				: null;
			const rolePolicyReady = mode !== TEAM_MODEL_MODES.ROLE || !hasSwitchableMembers || Boolean(desiredRolePolicy);
			const policyChange = policyLoaded
				? (mode === TEAM_MODEL_MODES.ROLE ? (hasSwitchableMembers ? !teamModelPolicyEqualsOf(savedPolicy, desiredRolePolicy) : false) : savedPolicy !== null)
				: false;
			const applyEnabled = !submitting && catalogReady && initialized && !catalogEmpty && policyLoaded && rolePolicyReady && (plan.length > 0 || policyChange);
			const policyOutcomeVisible = Boolean(policyOutcome && policyOutcome.mode === mode);

			React.useEffect(() => {
				if (initialized || catalogState.status !== "ready") return;
				const baseCurrentMap = teamModelCurrentMapOf({ rootId: sessionId, members, snapshot: snapshotRef.current, directoryCurrent, overrides });
				setDrafts(teamModelDraftMapOf({ rootId: sessionId, members, currentMap: baseCurrentMap }));
				setInitialized(true);
			}, [initialized, catalogState.status, sessionId, members, directoryCurrent, overrides]);

			const targetNameOf = (targetId) => {
				if (targetId === sessionId) return "Leader";
				const member = members.find((item) => item.sessionId === targetId);
				return member ? member.displayName : targetId;
			};

			const retryCatalog = () => {
				if (submittingRef.current) return;
				setInitialized(false);
				setDrafts({});
				setOverrides({});
				setResults({});
				setPolicySaveError("");
				setPolicyOutcome(null);
				setReloadTick((value) => value + 1);
			};

			const retryPolicy = () => {
				if (submittingRef.current) return;
				setPolicyState({ status: "loading", policy: null, error: null });
				setPolicyReloadTick((value) => value + 1);
			};

			const clearResultFor = (ids) => {
				setResults((prev) => {
					if (!ids.some((id) => Object.prototype.hasOwnProperty.call(prev, id))) return prev;
					const next = { ...prev };
					for (const id of ids) delete next[id];
					return next;
				});
			};

			const setTargetChoice = (targetId, choice) => {
				if (submittingRef.current) return;
				const selection = teamModelSelectionOf(choice);
				if (!selection) return;
				setDrafts((prev) => ({ ...prev, [targetId]: selection }));
				clearResultFor([targetId]);
			};

			const setUnifiedChoice = (choice) => {
				if (submittingRef.current) return;
				const selection = teamModelSelectionOf(choice);
				if (!selection) return;
				setDrafts((prev) => {
					const next = { ...prev };
					for (const member of switchableMembers) next[member.sessionId] = selection;
					return next;
				});
				clearResultFor(switchableMembers.map((member) => member.sessionId));
			};

			const requestClose = () => {
				if (submittingRef.current) return;
				onClose?.();
			};

			const onDialogKeyDown = (event) => {
				if (event?.key === "Escape") {
					event.preventDefault?.();
					event.stopPropagation?.();
					requestClose();
					return;
				}
				if (event?.key !== "Tab") return;
				const root = dialogRef.current;
				if (!root || typeof root.querySelectorAll !== "function") return;
				const focusables = Array.from(root.querySelectorAll("button:not([disabled]), select:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex='-1'])"))
					.filter((element) => element?.getAttribute?.("aria-hidden") !== "true");
				if (!focusables.length) {
					event.preventDefault?.();
					return;
				}
				const active = typeof document !== "undefined" ? document.activeElement : null;
				const index = focusables.indexOf(active);
				if (event.shiftKey) {
					if (index <= 0) {
						event.preventDefault?.();
						try { focusables[focusables.length - 1]?.focus?.(); } catch { /* ignore */ }
					}
				} else if (index < 0 || index === focusables.length - 1) {
					event.preventDefault?.();
					try { focusables[0]?.focus?.(); } catch { /* ignore */ }
				}
			};

			const runApply = async () => {
				if (submittingRef.current) return;
				if (!catalogReady || policyState.status !== "ready" || !rolePolicyReady) return;
				const currentPlan = teamModelChangePlanOf({ rootId: sessionId, mode, members, drafts: draftsView, currentMap, catalog });
				const currentMode = mode;
				const needPolicyChange = currentMode === TEAM_MODEL_MODES.ROLE
					? (hasSwitchableMembers ? !teamModelPolicyEqualsOf(policyState.policy, desiredRolePolicy) : false)
					: policyState.policy !== null;
				if (!currentPlan.length && !needPolicyChange) return;
				submittingRef.current = true;
				setSubmitting(true);
				setPolicySaveError("");
				setProgress({ phase: needPolicyChange ? "policy" : "models", done: 0, total: currentPlan.length });
				try {
					if (needPolicyChange) {
						const policyPayload = currentMode === TEAM_MODEL_MODES.ROLE ? desiredRolePolicy : null;
						const saved = await teamModelPolicyRequestOf(parts, sessionId, "POST", policyPayload);
						if (!saved.ok) {
							setPolicySaveError(saved.error?.message || "保存模型策略失败");
							setPolicyOutcome(null);
							return;
						}
						if (currentMode === TEAM_MODEL_MODES.ROLE) {
							setPolicyState({ status: "ready", policy: teamModelPolicyOf(saved.policy) ?? policyPayload, error: null });
						} else {
							setPolicyState({ status: "ready", policy: null, error: null });
						}
						setPolicyOutcome({ kind: currentMode === TEAM_MODEL_MODES.ROLE ? "saved" : "cleared", mode: currentMode });
					}
					if (!currentPlan.length) return;
					setProgress({ phase: "models", done: 0, total: currentPlan.length });
					for (let index = 0; index < currentPlan.length; index += 1) {
						const target = currentPlan[index];
						let outcome;
						try {
							let response;
							if (target.role === "leader") {
								if (!parts.remote?.session || typeof parts.remote.session.selectModel !== "function") throw new Error("会话模型接口不可用");
								response = await parts.remote.session.selectModel({ sessionId: target.sessionId, ...target.selection });
							} else {
								if (!parts.remote?.subagents || typeof parts.remote.subagents.selectModelByUser !== "function") throw new Error("子代理模型接口不可用");
								response = await parts.remote.subagents.selectModelByUser({ childSessionId: target.sessionId, ...target.selection });
							}
							if (response && response.ok === true) {
								const receipt = teamModelSelectionOf(response.value?.selected) ?? target.selection;
								outcome = { status: "success", selection: receipt };
							} else {
								outcome = { status: "failure", message: teamModelRemoteErrorTextOf(response?.ok === false ? response.error : response) };
							}
						} catch (error) {
							outcome = { status: "failure", message: String(error?.message ?? error) || "未知错误" };
						}
						setResults((prev) => ({ ...prev, [target.targetId]: outcome }));
						if (outcome.status === "success") {
							const selected = outcome.selection;
							setOverrides((prev) => ({ ...prev, [target.targetId]: selected }));
							setDrafts((prev) => ({ ...prev, [target.targetId]: selected }));
						}
						setProgress({ phase: "models", done: index + 1, total: currentPlan.length });
					}
				} finally {
					submittingRef.current = false;
					setSubmitting(false);
				}
			};

			const unavailableOptionsOf = (...selections) => {
				const map = new Map();
				for (const raw of selections) {
					const selection = teamModelSelectionOf(raw);
					if (!selection) continue;
					const key = teamModelRouteKeyOf(selection);
					if (!key || catalog.byKey.has(key) || map.has(key)) continue;
					map.set(key, { key, label: `${teamModelRouteTextOf(selection)}（不可用）` });
				}
				return [...map.values()];
			};

			const renderSelect = ({ key, value, choices, onChange, disabled, ariaLabel, placeholder, unavailableOptions = [] }) => h(
				"select",
				{
					"data-moss-team-model-select": key,
					value: value ?? "",
					disabled: Boolean(disabled || submitting || policyState.status !== "ready"),
					"aria-label": ariaLabel,
					style: teamModelStyles.select,
					onChange: (event) => { if (submittingRef.current) return; const choice = teamModelChoiceOfKey(event?.target?.value); if (choice) onChange(choice); }
				},
				placeholder ? h("option", { key: "__placeholder", value: "", disabled: true }, placeholder) : null,
				...unavailableOptions.map((option) => h("option", { key: option.key, value: option.key }, option.label)),
				...catalog.groups.map((group) => h("optgroup", { key: group.id, label: group.name }, group.models.map((model) => h("option", { key: model.key, value: model.key }, model.modelName))))
			);

			const renderTargetRow = ({ key, name, statusText, hint, depth = 1, current, draft, onChange, disabled = false, dataAttrs = {}, caption = null }) => {
				const currentKey = teamModelRouteKeyOf(current);
				const currentUnavailable = Boolean(current && currentKey && !catalog.byKey.has(currentKey));
				const unavailableOptions = unavailableOptionsOf(current, draft);
				return h("div", { key, "data-moss-team-model-row": key, ...dataAttrs, style: { ...teamModelStyles.row, marginLeft: depth > 1 ? `${(depth - 1) * 16}px` : 0 } },
					h("div", { style: teamModelStyles.rowMain },
						h("div", { style: depth > 1 ? teamModelStyles.rowNameNested : teamModelStyles.rowName }, name),
						h("div", { style: teamModelStyles.hint }, current ? `当前：${teamModelRouteTextOf(current)}${currentUnavailable ? "（不可用）" : ""}` : "当前：未读取"),
						currentUnavailable ? h("div", { style: teamModelStyles.unavailable, "data-moss-team-model-unavailable": true }, `当前路由 ${teamModelRouteTextOf(current)} 不在可用目录中（不可用），不会自动替换`) : null,
						caption ? h("div", { style: teamModelStyles.caption }, caption) : null,
						hint ? h("div", { style: teamModelStyles.caption }, hint) : null,
						statusText ? h("div", { style: teamModelStyles.caption }, statusText) : null
					),
					renderSelect({
						key,
						value: draft ? teamModelRouteKeyOf(draft) : "",
						onChange,
						disabled: disabled || !catalogReady || catalogEmpty || policyState.status !== "ready",
						ariaLabel: `${name} 模型`,
						placeholder: draft ? null : "请选择模型（当前未知）",
						unavailableOptions
					})
				);
			};

			const renderUnsupported = () => {
				if (!unsupportedMembers.length) return null;
				return h("div", { style: teamModelStyles.section, "data-moss-team-model-unsupported": true },
					h("div", { style: teamModelStyles.sectionTitle }, `不可切换成员（${unsupportedMembers.length}）`),
					h("div", { style: teamModelStyles.unsupportedBox },
						unsupportedMembers.map((member) => h("div", { key: member.sessionId, "data-moss-team-model-unsupported-member": member.sessionId, style: { ...teamModelStyles.unsupportedItem, marginLeft: member.depth > 1 ? `${(member.depth - 1) * 16}px` : 0 } },
							h("span", { style: { fontWeight: 600, color: color.primary } }, member.displayName),
							h("span", null, `不可切换（${teamModelMemberModeTextOf(member.mode)}）— 不会调用模型接口，不计入成功数`)
						))
					)
				);
			};

			const modeTabs = h("div", { role: "tablist", "aria-label": "团队模型设置方式", style: teamModelStyles.modeTabs },
				h("button", { type: "button", role: "tab", id: "moss-team-model-tab-role", "data-moss-team-model-mode": "role", "aria-selected": mode === "role" ? "true" : "false", "aria-controls": TEAM_MODEL_PANEL_ID, tabIndex: mode === "role" ? 0 : -1, disabled: submitting, style: mode === "role" ? teamModelStyles.modeTabActive : teamModelStyles.modeTab, onClick: () => { if (!submittingRef.current) setMode("role"); }, onKeyDown: (event) => { if (event?.key === "ArrowRight" && !submittingRef.current) setMode("member"); if (event?.key === "ArrowLeft" && !submittingRef.current) setMode("role"); } }, "按角色"),
				h("button", { type: "button", role: "tab", id: "moss-team-model-tab-member", "data-moss-team-model-mode": "member", "aria-selected": mode === "member" ? "true" : "false", "aria-controls": TEAM_MODEL_PANEL_ID, tabIndex: mode === "member" ? 0 : -1, disabled: submitting, style: mode === "member" ? teamModelStyles.modeTabActive : teamModelStyles.modeTab, onClick: () => { if (!submittingRef.current) setMode("member"); }, onKeyDown: (event) => { if (event?.key === "ArrowLeft" && !submittingRef.current) setMode("role"); if (event?.key === "ArrowRight" && !submittingRef.current) setMode("member"); } }, "逐成员")
			);

			const leaderRow = renderTargetRow({
				key: sessionId,
				name: "Leader",
				caption: "主会话（根）",
				current: leaderCurrent,
				draft: leaderDraft,
				onChange: (choice) => setTargetChoice(sessionId, choice),
				dataAttrs: { "data-moss-team-model-leader": true },
				disabled: !catalogReady || !initialized
			});

			const rolePanel = mode === TEAM_MODEL_MODES.ROLE
				? h("div", { style: teamModelStyles.section, "data-moss-team-model-role-panel": true },
					h("div", { style: teamModelStyles.noticeLine, "data-moss-team-model-role-copy": true }, "按角色：成员模型保存为角色默认；新建成员也会使用该成员模型。"),
					h("div", { style: teamModelStyles.sectionTitle }, "Leader"),
					leaderRow,
					h("div", { style: teamModelStyles.sectionTitle }, `所有成员（${switchableMembers.length} 人）`),
					mode === TEAM_MODEL_MODES.ROLE && hasSwitchableMembers && !rolePolicyReady
						? h("div", { style: teamModelStyles.noticeLine, "data-moss-team-model-policy-incomplete": true }, unified.status === "mixed" ? "当前成员模型不一致（混合）；请先选择统一成员模型，才能保存角色默认策略并应用。" : "请先为 Leader 与所有成员选择可用的统一模型，才能保存角色默认策略并应用。")
						: null,
					switchableMembers.length === 0
						? h("div", { style: teamModelStyles.row, "data-moss-team-model-role-members": true, "data-moss-team-model-no-members": true },
							h("div", { style: teamModelStyles.rowMain },
								h("div", { style: teamModelStyles.hint }, "当前团队没有可切换成员；成员统一选择已禁用。"),
								unsupportedMembers.length ? h("div", { style: teamModelStyles.caption }, `另有 ${unsupportedMembers.length} 名不可切换成员，见下方说明。`) : null
							),
							renderSelect({ key: "role-members", value: "", onChange: () => {}, disabled: true, ariaLabel: "所有成员统一模型（暂无成员）", placeholder: "暂无成员" })
						)
						: h("div", { style: teamModelStyles.row, "data-moss-team-model-role-members": true },
							h("div", { style: teamModelStyles.rowMain },
								h("div", { style: teamModelStyles.rowName }, unified.status === "uniform" ? `统一模型：${teamModelRouteTextOf(unified.selection)}` : "当前成员模型不一致（混合）"),
								unified.status === "mixed"
									? h("div", { style: teamModelStyles.noticeLine, "data-moss-team-model-mixed": true }, "当前成员模型不一致（混合），选择一个模型将统一应用到所有可切换成员。")
									: h("div", { style: teamModelStyles.hint }, catalog.byKey.has(unified.uniformKey) ? "所有可切换成员当前离线/当前统一在该路由；仅对实际发生变化的成员提交。" : "当前统一路由不在可用目录中（不可用），不会自动替换；请选择新的统一模型。"),
								unsupportedMembers.length ? h("div", { style: teamModelStyles.caption }, `统一选择仅作用于 ${switchableMembers.length} 名可切换成员；${unsupportedMembers.length} 名不可切换成员不会被调用。`) : null
							),
							renderSelect({
								key: "role-members",
								value: unified.status === "uniform" ? teamModelRouteKeyOf(unified.selection) : "",
								onChange: setUnifiedChoice,
								disabled: submitting || policyState.status !== "ready",
								ariaLabel: `所有成员统一模型（${switchableMembers.length} 人）`,
								placeholder: unified.status === "mixed" ? "当前成员模型不一致（混合）— 请选择统一模型" : "请选择统一模型",
								unavailableOptions: unavailableOptionsOf(unified.selection)
							})
						),
					renderUnsupported()
				)
				: h("div", { style: teamModelStyles.section, "data-moss-team-model-member-panel": true },
					h("div", { style: teamModelStyles.noticeLine, "data-moss-team-model-member-copy": true }, "逐成员：不设置角色默认；新建成员按 DSH 原生继承规则跟随创建者当前模型。"),
					h("div", { style: teamModelStyles.sectionTitle }, "Leader"),
					leaderRow,
					h("div", { style: teamModelStyles.sectionTitle }, `逐成员（${switchableMembers.length} 名可切换）`),
					switchableMembers.length === 0 ? h("div", { style: teamModelStyles.hint, "data-moss-team-model-no-members": true }, "当前团队没有可切换的成员。") : null,
					...switchableMembers.map((member) => renderTargetRow({
						key: member.sessionId,
						name: member.displayName,
						depth: member.depth,
						current: currentMap[member.sessionId] ?? null,
						draft: teamModelSelectionOf(draftsView[member.sessionId]),
						onChange: (choice) => setTargetChoice(member.sessionId, choice),
						dataAttrs: { "data-moss-team-model-member-id": member.sessionId, "data-moss-team-model-depth": String(member.depth), "data-moss-team-model-member-mode": member.mode },
						caption: member.pathNames.length > 1 ? member.path : null,
						hint: member.running ? "运行中" : "空闲",
						statusText: member.running ? "运行中：切换在下一模型请求生效，当前步骤不打断。" : "空闲：离线成员也按官方接口持久更新。",
						disabled: !catalogReady || !initialized
					})),
					renderUnsupported()
				);

			const policyOutcomeLine = policyOutcomeVisible
				? (policyOutcome.kind === "saved"
					? `策略已保存，新成员将遵循；当前成员已更新 ${successCount}，失败 ${failureCount}`
					: `已清除角色默认策略，新成员按 DSH 原生继承；当前成员已更新 ${successCount}，失败 ${failureCount}`)
				: null;
			const resultBox = resultEntries.length || policyOutcomeVisible
				? h("div", { style: teamModelStyles.resultBox, "data-moss-team-model-summary": true, role: "status", "aria-live": "polite" },
					h("div", { style: teamModelStyles.resultSuccess }, `已更新 ${successCount}，失败 ${failureCount}`),
					policyOutcomeLine ? h("div", { style: teamModelStyles.resultSuccess, "data-moss-team-model-policy-result": policyOutcome.kind }, policyOutcomeLine) : null,
					...failureEntries.map(([targetId, result]) => h("div", { key: targetId, style: teamModelStyles.resultFailure, "data-moss-team-model-failure": targetId }, `${targetNameOf(targetId)}：${result.message || "更新失败"}`)),
					...resultEntries.filter(([, result]) => result?.status === "success").map(([targetId]) => h("div", { key: `ok-${targetId}`, style: teamModelStyles.hint, "data-moss-team-model-success": targetId }, `${targetNameOf(targetId)}：已更新（下一模型请求生效）`))
				)
				: null;
			const policySaveErrorBox = policySaveError
				? h("div", { style: teamModelStyles.resultBox, "data-moss-team-model-policy-save-error": true, role: "alert" },
					h("div", { style: teamModelStyles.resultFailure }, `策略保存失败：${policySaveError}；已中止，未更新任何模型。`)
				)
				: null;
			const policyBox = h("div", { style: { ...teamModelStyles.notice, padding: "8px 12px" }, "data-moss-team-model-policy": true, "data-moss-team-model-policy-status": policyState.status === "ready" ? (savedPolicy ? "role" : "none") : policyState.status },
				policyState.status === "loading"
					? h("div", { style: teamModelStyles.hint, "data-moss-team-model-policy-loading": true, role: "status" }, "正在读取角色模型策略…")
					: policyState.status === "error"
						? h("div", { style: { ...teamModelStyles.noticeLine, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }, role: "alert" },
							h("span", { "data-moss-team-model-policy-error": true }, `模型策略读取失败：${policyState.error || "未知错误"}；为避免误改模式，应用已禁用。`),
							h("button", { type: "button", "data-moss-team-model-policy-retry": true, disabled: submitting, style: { ...teamModelStyles.secondaryButton, padding: "3px 10px" }, onClick: retryPolicy }, "重试")
						)
						: savedPolicy
							? h("div", { style: teamModelStyles.hint, "data-moss-team-model-policy-summary": true }, `当前已生效角色策略：Leader ${teamModelRouteTextOf(savedPolicy.leader)} · 成员 ${teamModelRouteTextOf(savedPolicy.member)}；新建成员将使用成员模型。`)
							: h("div", { style: teamModelStyles.hint, "data-moss-team-model-policy-summary": true }, "当前无角色模型默认：新建成员按 DSH 原生继承规则跟随创建者当前模型。")
			);

			const bodyContent = catalogState.status === "loading"
				? h("div", { style: teamModelStyles.hint, "data-moss-team-model-loading": true, role: "status" }, "正在读取模型目录与团队名单…")
				: catalogState.status === "error"
					? h("div", { style: teamModelStyles.section, "data-moss-team-model-error": true, role: "alert" },
						h("div", { style: teamModelStyles.noticeLine }, `模型目录加载失败：${catalogState.error || "未知错误"}`),
						h("div", null, h("button", { type: "button", "data-moss-team-model-retry": true, disabled: submitting, style: teamModelStyles.secondaryButton, onClick: retryCatalog }, "重试"))
					)
					: catalogEmpty
						? h("div", { style: teamModelStyles.section, "data-moss-team-model-empty": true, role: "status" },
							h("div", { style: teamModelStyles.hint }, "暂无可用模型：模型目录为空，请检查模型配置后重试。"),
							h("div", null, h("button", { type: "button", "data-moss-team-model-retry": true, disabled: submitting, style: teamModelStyles.secondaryButton, onClick: retryCatalog }, "重试"))
						)
						: modeTabs;

			const modeNoticeText = mode === TEAM_MODEL_MODES.ROLE
				? "按角色：保存 Leader 与成员的角色模型默认；当前成员按所选模型逐个更新，新建成员将使用成员模型。"
				: "逐成员：不设置角色默认；只更新当前选中的 Leader/成员，新建成员按 DSH 原生继承规则跟随创建者当前模型。逐成员应用会清除已有角色默认策略。";
			const progressText = progress.phase === "policy"
				? (mode === TEAM_MODEL_MODES.ROLE ? `正在保存角色模型策略（随后更新 0 / ${progress.total} 个目标）…` : `正在清除角色模型策略（随后更新 0 / ${progress.total} 个目标）…`)
				: `正在应用 ${progress.done} / ${progress.total}…（按顺序逐个提交，每项只调用一次）`;
			const applyLabel = submitting
				? (progress.phase === "policy" ? (mode === TEAM_MODEL_MODES.ROLE ? "正在保存策略…" : "正在清除策略…") : `正在应用（${progress.done}/${progress.total}）…`)
				: (plan.length ? `应用更改（${plan.length} 项）` : (policyChange ? (mode === TEAM_MODEL_MODES.ROLE ? "保存角色策略" : "清除角色策略") : "应用更改"));
			const dialogBody = h("div", { style: teamModelStyles.body, "data-moss-team-model-body": true },
				h(LeaderModePanel, { sessionId, runtime }),
				h("section", { "data-moss-team-model-section": "model", "aria-labelledby": "moss-team-model-section-title" },
					h("div", { "data-moss-team-model-section-head": true },
						h("h3", { id: "moss-team-model-section-title", "data-moss-team-model-section-title": true }, "模型配置"),
						h("span", { "data-moss-team-model-section-hint": true }, "按角色或逐成员调整当前团队模型")
					),
					h("div", { style: teamModelStyles.notice, "data-moss-team-model-notice": true },
						h("div", { style: teamModelStyles.noticeStrong }, "下一模型请求生效，正在生成的当前步骤不打断。"),
						h("div", { "data-moss-team-model-mode-notice": mode }, modeNoticeText),
						h("div", null, "Leader 切换沿用官方行为（可能更新新会话默认）。不修改历史消息、不停止/重启正在运行成员、不回滚已完成请求。")
					),
					policyBox,
					bodyContent,
					catalogReady && !catalogEmpty ? h("div", { role: "tabpanel", id: TEAM_MODEL_PANEL_ID, "aria-labelledby": mode === "role" ? "moss-team-model-tab-role" : "moss-team-model-tab-member", style: teamModelStyles.section }, rolePanel) : null,
					policySaveErrorBox,
					resultBox,
					submitting ? h("div", { style: teamModelStyles.progress, "data-moss-team-model-progress": true, role: "status", "aria-live": "polite" }, progressText) : null
				)
			);

			const dialog = h("div", {
				ref: dialogRef,
				role: "dialog",
				"aria-modal": "true",
				"aria-labelledby": TEAM_MODEL_TITLE_ID,
				"data-moss-team-model-dialog": true,
				style: teamModelStyles.dialog,
				onKeyDown: onDialogKeyDown,
				onClick: (event) => event.stopPropagation?.()
			},
				h("div", { style: teamModelStyles.header },
					h(MossGlyph, { size: 20 }),
					h("h2", { id: TEAM_MODEL_TITLE_ID, style: teamModelStyles.title }, "团队模型设置"),
					h("button", { ref: closeRef, type: "button", "data-moss-team-model-close": true, "aria-label": "关闭团队模型设置", title: "关闭（Esc）", disabled: submitting, style: teamModelStyles.close, onClick: requestClose }, attachmentViewerIconOf("close"))
				),
				dialogBody,
				h("div", { style: teamModelStyles.footer },
					h("div", { style: teamModelStyles.footerHint }, "推理档位按所选模型的默认档位（目录未提供默认档位时按模型默认）。仅在点击应用后逐个提交，不保证跨会话原子性。"),
					h("button", { type: "button", "data-moss-team-model-cancel": true, disabled: submitting, style: teamModelStyles.secondaryButton, onClick: requestClose }, "取消"),
					h("button", { type: "button", "data-moss-team-model-apply": true, disabled: !applyEnabled, style: { ...teamModelStyles.primaryButton, ...(!applyEnabled ? { opacity: 0.5, cursor: "not-allowed" } : {}) }, onClick: () => { runApply(); } }, applyLabel)
				)
			);
			const overlay = h("div", {
				key: "moss-team-model-overlay",
				"data-moss-team-model-overlay": true,
				style: teamModelStyles.overlay,
				onClick: (event) => { if (event?.target === event?.currentTarget) requestClose(); }
			}, dialog);
			return createPortal && typeof document !== "undefined" && document.body ? createPortal(overlay, document.body) : overlay;
		}

		const RESET_GATE_TEXT = Object.freeze({
			state: "读不到这个会话的工作区，无法重置",
			preset: "读不到会话预设（会话日志与会话头都没有 agentPreset），重置会静默降级，已禁用"
		});
		const RESET_REASON_LABELS = Object.freeze({ roster: "名册成员", lineage: "血缘关联", "roster+lineage": "名册与血缘关联" });
		const RESET_MEMBER_FALLBACK = "其他关联";
		const MOSS_RESET_CSS = "[data-moss-reset-dialog] [data-moss-reset-title]:focus-visible,[data-moss-reset-dialog] button:focus-visible{outline:2px solid var(--dsw-alias-label-secondary,#61666b);outline-offset:2px}[data-moss-reset-dialog] [data-moss-reset-title]:focus{border-color:var(--dsw-alias-label-secondary,#61666b)!important}@media (pointer: coarse){[data-moss-reset-dialog] button{min-height:36px}}@media (prefers-reduced-motion: reduce){[data-moss-reset-dialog] *{animation:none!important;transition:none!important}}";
		function resetShortIdOf(sessionId) {
			const full = String(sessionId ?? "").trim();
			if (!full) return "未知 id";
			const body = full.startsWith("session-") && full.length > "session-".length ? full.slice("session-".length) : full;
			return body.length > 8 ? body.slice(0, 8) : body;
		}
		function resetMemberOf(row) {
			const sessionId = String((row && row.sessionId) ?? "");
			const rawName = row && typeof row.name === "string" && row.name.trim() ? row.name.trim() : null;
			const rawTitle = row && typeof row.title === "string" && row.title.trim() ? row.title.trim() : null;
			const rawReason = String((row && row.reason) ?? "");
			return {
				sessionId,
				shortId: resetShortIdOf(sessionId),
				title: rawTitle,
				displayTitle: rawTitle ?? "未命名会话",
				name: rawName,
				displayName: rawName ?? "未命名成员",
				rawReason,
				reason: RESET_REASON_LABELS[rawReason] ?? RESET_MEMBER_FALLBACK
			};
		}
		const resetStyles = {
			overlay: { ...styles.modalOverlay, padding: "0px", background: "rgba(0, 0, 0, 0.46)" },
			panel: { boxSizing: "border-box", width: "min(520px, calc(100% - 24px))", maxHeight: "calc(100% - 24px)", overflow: "hidden", background: color.bg, color: color.primary, border: `1px solid ${color.border}`, borderRadius: "12px", boxShadow: "0 18px 48px rgba(0,0,0,.24), 0 2px 8px rgba(0,0,0,.10)", display: "flex", flexDirection: "column" },
			header: { flex: "none", display: "flex", alignItems: "flex-start", gap: "12px", padding: "18px 20px 14px", borderBottom: "1px solid color-mix(in srgb, currentColor 9%, transparent)" },
			headerText: { flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: "4px" },
			title: { margin: 0, fontSize: FONT_SIZE.l18, fontWeight: 700, lineHeight: LINE_HEIGHT.title26, color: color.primary, overflowWrap: "anywhere" },
			target: { fontSize: FONT_SIZE.xs13, lineHeight: LINE_HEIGHT.label17, color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-word" },
			close: { ...buttonBase, flex: "none", width: "28px", height: "28px", padding: 0, border: `1px solid ${color.border}`, borderRadius: "8px", background: "transparent", color: color.secondary, fontSize: FONT_SIZE.l18, lineHeight: LINE_HEIGHT.tight, cursor: "pointer" },
			body: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", padding: "16px 20px 18px", display: "flex", flexDirection: "column", gap: "14px" },
			field: { display: "flex", flexDirection: "column", gap: "6px" },
			label: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.caption16, fontWeight: 600, color: color.secondary },
			input: { ...styles.modalInput, height: "36px", borderRadius: "8px", padding: "0 10px", background: "transparent", border: `1px solid ${color.edge}` },
			help: { fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, color: color.secondary, overflowWrap: "anywhere" },
			running: { display: "flex", alignItems: "flex-start", gap: "8px", padding: "8px 10px", borderRadius: "8px", borderLeft: `3px solid ${color.warning}`, background: "color-mix(in srgb, currentColor 4%, transparent)", color: color.secondary, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17 },
			notice: { padding: "10px 12px", borderRadius: "8px", border: `1px solid ${color.border}`, background: "color-mix(in srgb, currentColor 4%, transparent)", color: color.secondary, fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, overflowWrap: "anywhere" },
			sectionTitle: { fontSize: FONT_SIZE.xxs12, fontWeight: 600, lineHeight: LINE_HEIGHT.caption16, color: color.secondary },
			steps: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "10px" },
			step: { display: "flex", alignItems: "flex-start", gap: "10px" },
			stepIndex: { flex: "none", width: "20px", height: "20px", borderRadius: "999px", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: FONT_SIZE.xs11, fontWeight: 600, lineHeight: LINE_HEIGHT.tight, color: color.primary, background: "color-mix(in srgb, currentColor 8%, transparent)", border: `1px solid ${color.border}` },
			stepText: { flex: "1 1 auto", minWidth: 0, display: "flex", flexDirection: "column", gap: "2px" },
			stepMain: { fontSize: FONT_SIZE.xs13, fontWeight: 600, lineHeight: LINE_HEIGHT.base18, color: color.primary, overflowWrap: "anywhere" },
			stepSub: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-word" },
			code: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, padding: "1px 5px", borderRadius: "4px", background: "color-mix(in srgb, currentColor 7%, transparent)", color: color.primary, overflowWrap: "anywhere", wordBreak: "break-all" },
			membersWrap: { display: "flex", flexDirection: "column", gap: "6px" },
			membersHead: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" },
			membersHint: { fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, color: color.secondary },
			membersList: { maxHeight: "168px", overflowY: "auto", overscrollBehavior: "contain", display: "flex", flexDirection: "column", border: `1px solid ${color.border}`, borderRadius: "10px", background: "color-mix(in srgb, currentColor 2.5%, transparent)" },
			member: { padding: "8px 10px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 },
			memberTitle: { fontSize: FONT_SIZE.xs13, fontWeight: 500, lineHeight: LINE_HEIGHT.base18, color: color.primary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
			memberMeta: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.secondary, minWidth: 0 },
			dot: { color: color.caption },
			skeletonWrap: { display: "flex", flexDirection: "column", gap: "10px", padding: "2px 0" },
			skeleton: { height: "12px", borderRadius: "6px", background: "color-mix(in srgb, currentColor 7%, transparent)" },
			success: { display: "flex", flexDirection: "column", gap: "8px", padding: "12px 14px", borderRadius: "10px", border: "1px solid color-mix(in srgb, #22c55e 35%, transparent)", background: "color-mix(in srgb, #22c55e 8%, transparent)" },
			successTitle: { fontSize: FONT_SIZE.s14, fontWeight: 700, lineHeight: LINE_HEIGHT.body20, color: color.primary },
			successText: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-word" },
			warning: { display: "flex", flexDirection: "column", gap: "10px", padding: "12px 14px", borderRadius: "10px", border: `1px solid ${color.warning}`, background: "color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f59e0b) 10%, transparent)" },
			warningGroup: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 },
			warningTitle: { fontSize: FONT_SIZE.xs13, fontWeight: 700, lineHeight: LINE_HEIGHT.base18, color: color.primary, overflowWrap: "anywhere" },
			warningText: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.primary, overflowWrap: "anywhere", wordBreak: "break-word" },
			warningSubtle: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-word" },
			errorBox: { display: "flex", flexDirection: "column", gap: "6px", padding: "12px 14px", borderRadius: "10px", border: `1px solid color-mix(in srgb, ${color.danger} 45%, transparent)`, background: `color-mix(in srgb, ${color.danger} 8%, transparent)` },
			errorTitle: { fontSize: FONT_SIZE.xs13, fontWeight: 700, lineHeight: LINE_HEIGHT.base18, color: color.primary, overflowWrap: "anywhere" },
			errorText: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.primary, overflowWrap: "anywhere", wordBreak: "break-word", whiteSpace: "pre-wrap" },
			errorHint: { fontSize: FONT_SIZE.xxs12, lineHeight: LINE_HEIGHT.label17, color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-word" },
			errorCode: { alignSelf: "flex-start", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, padding: "1px 6px", borderRadius: "4px", background: "color-mix(in srgb, currentColor 8%, transparent)", color: color.secondary, overflowWrap: "anywhere", wordBreak: "break-all" },
			footer: { flex: "none", display: "flex", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px", padding: "12px 20px", borderTop: "1px solid color-mix(in srgb, currentColor 9%, transparent)", background: "color-mix(in srgb, currentColor 2%, transparent)" },
			footerNote: { marginRight: "auto", fontSize: FONT_SIZE.xs11, lineHeight: LINE_HEIGHT.caption16, color: color.secondary, overflowWrap: "anywhere" },
			neutralButton: { ...buttonBase, height: "32px", borderRadius: "8px", border: `1px solid ${color.border}`, background: color.soft, color: color.primary, fontWeight: 500 },
			primaryButton: { ...buttonBase, height: "32px", borderRadius: "8px", border: `1px solid ${color.primary}`, background: color.primary, color: color.bg, fontWeight: 600 },
			dangerButton: { ...buttonBase, height: "32px", borderRadius: "8px", border: `1px solid ${color.danger}`, background: color.danger, color: "var(--dsw-alias-bg-base)", fontWeight: 600 },
			disabled: { opacity: 0.55, cursor: "not-allowed" }
		};

		/** 能不能点，只看两件：**没归档** + **磁盘会话头给出了 agentPreset**。
		 *  m0.63.390：不再要求「这个会话当前是打开的」—— 坏会话恰恰打不开，而重置就是为它准备的；
		 *  也不再要求「有标题」—— 标题由这一行显示的字符串随请求带给路由，缺了后端兜底成 `重置-<时间戳>`。 */
		function resetGateOf(state) {
			if (state === undefined) return { pending: true, hidden: false, canReset: false, reason: "正在读取这一行的状态…" };
			if (state === null || state.ok !== true) {
				const code = state && state.error && state.error.code ? String(state.error.code) : "unreadable";
				if (code === "legacy-capability-missing") return { pending: false, hidden: false, canReset: false, reason: state.error.message || "当前重构后端尚未提供旧会话重置能力，此操作已禁用" };
				return { pending: false, hidden: false, canReset: false, reason: code === "invalid-workspace" ? RESET_GATE_TEXT.state : `读不到这一行的状态（${code}）` };
			}
			if (state.archived === true) return { pending: false, hidden: true, canReset: false, reason: "归档行不能重置" };
			if (state.hasPreset !== true) return { pending: false, hidden: false, canReset: false, reason: typeof state.reason === "string" && state.reason ? state.reason : RESET_GATE_TEXT.preset };
			return { pending: false, hidden: false, canReset: true, reason: null };
		}

		function resetPlanTextOf(plan) {
			const title = plan && plan.target && typeof plan.target.title === "string" ? plan.target.title : null;
			const preset = plan && plan.target && typeof plan.target.agentPreset === "string" ? plan.target.agentPreset : null;
			const planned = plan && Array.isArray(plan.planned) ? plan.planned : [];
			const members = planned.map(resetMemberOf);
			const lines = [
				"旧会话将被归档：从默认列表隐藏，不再运行；之后可在归档中恢复。",
				`将新建同名会话：标题「${title ?? "（读不到标题）"}」，沿用预设 ${preset ?? "（读不到预设）"}，并发送首条消息「接手这个任务面板」`,
				members.length === 0 ? "没有需要删除的成员会话" : `将删除 ${members.length} 个成员会话（不可撤销），成员需要重新 spawn`
			];
			return { title, preset, members, lines };
		}

		function resetErrorTextOf(result) {
			const code = String((result && result.error && result.error.code) ?? "");
			const message = String((result && result.error && result.error.message) ?? "");
			const base = { code, message, retry: false, openNew: false, refresh: false };
			if (code === "board-unavailable" || code === "invalid-workspace") return { ...base, text: "读不到任务板，已中止", hint: "这一行所属的工作区不可读：换一行，或先修好这个工作区。", refresh: true };
			if (code === "leader-only" || code === "target-not-self") return { ...base, text: "这一行不是本板 leader", hint: "状态探测可能已过期：关掉菜单重开一次。", refresh: true };
			if (code === "confirm-required") return { ...base, text: "内部错误：执行路径没带上确认令牌", hint: "这是界面缺陷，不是你的操作问题；没有发生任何改动。" };
			if (code === "manifest-failed") return { ...base, text: "清单写不进去，已中止", hint: "一个会话都没动、也没建新会话。修好 .moss-team/state 的写权限后可重试。", retry: true };
			if (code === "preset-missing") return { ...base, text: "读不到会话预设，已中止", hint: "不会静默降级成 standard（那样新会话拿不到任务板工具）。" };
			if (code === "create-failed" || code === "create-empty") return { ...base, text: "新会话建不出来", hint: "旧会话未归档、成员会话一个都没删。可以重试。", retry: true };
			if (code === "rename-failed" || code === "prompt-failed") {
				const leftover = result && typeof result.newSessionId === "string" && result.newSessionId ? result.newSessionId : null;
				const text = code === "rename-failed" ? "标题没改成，这次重置没生效" : "首条消息没投递出去，这次重置没生效";
				if (leftover) return { ...base, openNew: true, text, hint: `旧会话未归档、成员会话没删；新建的空会话（${leftover}）也没删掉，需要手工清理。` };
				return { ...base, retry: true, text, hint: "旧会话未归档、成员会话没删；新建的空会话已回滚删除，没有留下半成品。" };
			}
			if (code === "archive-failed" || code === "archive-unavailable") return { ...base, text: "旧会话没能归档", hint: message || "旧会话仍在，可稍后手动归档。", retry: false };
			return { ...base, text: code ? `重置失败（${code}）` : "重置失败", hint: message || "没有发生任何改动。", retry: true };
		}

		function resetArchiveFailureOf(result) {
			if (!result || result.ok !== true) return null;
			const archived = result.archivedOld;
			if (!(archived && typeof archived === "object")) return { code: "archive-unverified", message: "响应未确认旧会话已归档", unverified: true };
			if (archived.ok !== true) return { code: String(archived.code ?? "archive-failed"), message: String(archived.message ?? "旧会话归档失败"), unverified: archived.ok === undefined || archived.ok === null };
			const steps = Array.isArray(result.steps) ? result.steps : [];
			const step = steps.find((item) => item && item.name === "archive-old");
			if (step && step.ok !== true) return { code: String(step.code ?? archived.code ?? "archive-failed"), message: String(step.message ?? archived.message ?? "旧会话归档失败") };
			return null;
		}
		function resetResultScrollTopOf({ scrollTop = 0, bodyTop = 0, bodyBottom = 0, targetTop = 0, targetBottom = 0, margin = 8 } = {}) {
			const next = Math.max(0, Number(scrollTop) + Number(targetTop) - Number(bodyTop) - margin);
			const top = Number(bodyTop) + margin;
			const bottom = Number(bodyBottom) - margin;
			if (Number(targetTop) >= top && Number(targetBottom) <= bottom) return Math.max(0, Number(scrollTop));
			return Number.isFinite(next) ? Math.round(next * 100) / 100 : 0;
		}
		function resetPartialOf(result) {
			if (!result || result.ok !== true) return null;
			const archive = resetArchiveFailureOf(result);
			const failed = (Array.isArray(result.failed) ? result.failed : []).map((row) => {
				const sessionId = String((row && row.sessionId) ?? "");
				return { sessionId, shortId: resetShortIdOf(sessionId), code: String((row && row.code) ?? "delete-failed"), message: String((row && row.message) ?? "删除失败") };
			});
			if (!archive && failed.length === 0) return null;
			return { archive, failed, count: failed.length };
		}
		function resetPartialTextOf(result) {
			const partial = resetPartialOf(result);
			if (!partial) return null;
			const parts = [];
			if (partial.archive) parts.push(`旧会话未能归档（${partial.archive.code}）：${partial.archive.message}；新会话已创建并保留，可稍后手动归档旧会话。`);
			if (partial.failed.length > 0) parts.push(`有 ${partial.failed.length} 个成员会话删不掉：${partial.failed.map((row) => `${row.sessionId || "未知 id"}（${row.code}：${row.message}）`).join("、")}；可用 session-cleanup 手工搬走。`);
			return parts.join(" ");
		}

		/** 成功之后停留多久再自动关（m0.63.410）：够读一眼完成结果与新会话 id。 */
		const RESET_AUTOCLOSE_MS = 900;

		/** 成功后要不要自动关：必须同时满足整体 ok、failed 为空数组、archivedOld.ok===true 的正向归档成功证据、
		 *  steps 内每一步 ok===true；缺字段/null/空对象/归档未确认或任何失败都不自动关。 */
		function shouldAutoCloseReset(data) {
			if (!data || data.ok !== true) return false;
			if (!Array.isArray(data.failed) || data.failed.length > 0) return false;
			const archived = data.archivedOld;
			if (!(archived && typeof archived === "object" && archived.ok === true)) return false;
			if (resetArchiveFailureOf(data) !== null) return false;
			const steps = Array.isArray(data.steps) ? data.steps : [];
			return steps.every((step) => step && step.ok === true);
		}

		let resetRequest = null;
		const resetRequestListeners = new Set();
		function resetRequestSnapshot() {
			return resetRequest;
		}
		function subscribeResetRequest(listener) {
			resetRequestListeners.add(listener);
			return () => { resetRequestListeners.delete(listener); };
		}
		function requestSessionReset(next) {
			resetRequest = next;
			for (const listener of [...resetRequestListeners]) listener();
		}
		function dismissSessionReset() {
			if (resetRequest === null) return;
			resetRequest = null;
			for (const listener of [...resetRequestListeners]) listener();
		}

		// m0.63.387：菜单项的图标、间距、禁用灰化全部走宿主那一套（ui-workspace 自己的 5 项就这么画）：
		// `MenuItemButton` 渲染 `.item`（flex + gap 6px + min-height 34px）与 `.itemIcon`（14×14、色取 --dsw-alias-menu-icon），
		// 禁用态由宿主 CSS `._item_*:disabled{opacity:.4}` 统一压暗 —— 图标与文字一起变灰，不会一个亮一个灰。
		// primitives 是平台 seed，取不到时整条菜单项退回自渲染（不影响其余面板）。
		const RESET_ICON_SIZE = 14;
		const ResetMenuIcon = uiPrimitives && typeof uiPrimitives.IconRefreshOutlineRegular === "function" ? uiPrimitives.IconRefreshOutlineRegular : null;
		const RESET_ITEM_STYLE = Object.freeze({ ...styles.menuItem, display: "flex", alignItems: "center", gap: "6px" });
		const RESET_MENU_DISABLED_STYLE = Object.freeze({ ...RESET_ITEM_STYLE, color: color.caption, cursor: "default", opacity: 0.6 });
		const RESET_ITEM_WRAP_STYLE = Object.freeze({ position: "relative" });
		const RESET_ICON_SLOT_STYLE = Object.freeze({ display: "inline-flex", flex: "none", width: "14px", height: "14px", alignItems: "center", justifyContent: "center" });
		const RESET_ITEM_LABEL_STYLE = Object.freeze({ flex: "1", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });

		/** primitives 不可用时的图标：图形与宿主 `IconRefreshOutlineRegular` 逐字相同（16 viewBox、1 像素描边、currentColor），
		 *  这样「降级」只关乎来源，不关乎长相 —— 不另造一套视觉。 */
		const RESET_FALLBACK_ICON_PATHS = Object.freeze([
			"M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1",
			"M14.4999 1.5V5.1H10.8999"
		]);
		function resetMenuFallbackIcon() {
			return h(
				"svg",
				{ ...ICON_A11Y, viewBox: "0 0 16 16", width: RESET_ICON_SIZE, height: RESET_ICON_SIZE, fill: "none", stroke: "currentColor", strokeWidth: 1, "data-moss-session-reset-icon": true },
				...RESET_FALLBACK_ICON_PATHS.map((d, index) => h("path", { key: `p${index}`, d, stroke: "currentColor" }))
			);
		}

		/** 会话行「重置会话」菜单项（m0.63.382）。
		 *  宿主给的三只读取器（菜单开合 / 归档集合 / 运行态）可能缺席，缺席的那只**不能调用**；
		 *  而同一组件的 hook 数又必须逐次恒定（m0.63.400 React #310）。
		 *  于是把「哪几只在场」在**首次渲染**锁进 state：组件生命周期内这个集合不再变，
		 *  每次渲染调用的 hook 序列因此逐字相同；换宿主（集合变了）由调用方的 key 触发重挂载，而不是就地换 hook 数。 */
		function SessionResetMenuItem(props) {
			const sessionId = props.sessionId;
			const [state, setState] = React.useState(undefined);
			const [readers] = React.useState(() => ({
				menu: typeof props.useMenuOpenState === "function" ? props.useMenuOpenState : null,
				workspaces: typeof props.useWorkspaces === "function" ? props.useWorkspaces : null,
				status: typeof props.useSessionStatus === "function" ? props.useSessionStatus : null,
				sessions: typeof props.useSessions === "function" ? props.useSessions : null
			}));
			const menuState = readers.menu ? readers.menu() : null;
			const setMenuOpen = menuState && typeof menuState[1] === "function" ? menuState[1] : null;
			const archivedByList = readers.workspaces
				? readers.workspaces((state) => (state && Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : []).includes(sessionId))
				: false;
			const running = readers.status
				? readers.status((state) => Boolean(state && typeof state.get === "function" && (state.get(sessionId) || {}).running))
				: false;
			const presetAllowed = !readers.sessions || readers.sessions((sessionState) => presetOfSessionState(sessionState, sessionId)) === "moss-team";
			React.useEffect(() => {
				if (archivedByList || !presetAllowed) return undefined;
				let alive = true;
				fetch(`${RESET_STATE_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, { credentials: "same-origin", cache: "no-store" })
					.then((response) => response.json().catch(() => null))
					.then((data) => { if (alive) setState(data ?? { ok: false, error: { code: "unreadable" } }); })
					.catch((error) => { if (alive) setState({ ok: false, error: { code: "unreachable", message: String((error && error.message) || error) } }); });
				return () => { alive = false; };
			}, [sessionId, archivedByList, presetAllowed]);
			const gate = resetGateOf(state);
			if (archivedByList || gate.hidden || !presetAllowed) return null;
			const title = gate.canReset ? "归档旧会话、新建同名会话，并删除该 Team 的全部成员会话" : gate.reason;
			const select = () => {
				if (!gate.canReset) return;
				if (setMenuOpen) setMenuOpen(false);
				// 标题就取这一行显示的字符串（会话名不落盘，坏会话也读不到投影）：
				// 随请求带给路由，确认框里可改，后端拿它给新会话命名。
				requestSessionReset({
					sessionId,
					displayTitle: props.displayTitle ?? null,
					running: running === true,
					agentPreset: state && typeof state.agentPreset === "string" ? state.agentPreset : null
				});
			};
			const attrs = {
				"data-moss-session-reset": sessionId,
				"data-moss-session-reset-state": gate.canReset ? "ready" : gate.pending ? "pending" : "disabled"
			};
			const icon = ResetMenuIcon ? h(ResetMenuIcon, { size: RESET_ICON_SIZE }) : resetMenuFallbackIcon();
			const MenuButton = uiPrimitives && typeof uiPrimitives.MenuItemButton === "function" ? uiPrimitives.MenuItemButton : null;
			if (MenuButton) {
				// title 走包裹层：MenuItemButton 只透传 disabled，不透传 title。
				return h("div", { ...attrs, title, style: RESET_ITEM_WRAP_STYLE }, h(MenuButton, { icon, disabled: !gate.canReset, onSelect: select }, "重置会话"));
			}
			return h(
				"button",
				{
					type: "button",
					role: "menuitem",
					disabled: !gate.canReset,
					title,
					...attrs,
					style: gate.canReset ? RESET_ITEM_STYLE : RESET_MENU_DISABLED_STYLE,
					onClick: select
				},
				h("span", { style: RESET_ICON_SLOT_STYLE, "aria-hidden": "true", "data-moss-session-reset-icon-slot": true }, icon),
				h("span", { style: RESET_ITEM_LABEL_STYLE }, "重置会话")
			);
		}

		function resetActionOf(ctx) {
			const sessions = (() => { try { return ctx && typeof ctx.get === "function" ? ctx.get("sessions") : null; } catch { return null; } })();
			const workspace = (() => { try { return ctx && typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null; } catch { return null; } })();
			return { sessions, workspace };
		}

		/** 重置成功后的收尾：**自动切到新会话**。宿主入口（uiWorkspace.openSession）优先 —— 它同时把左侧选中态、
		 *  中栏对话、右侧栏都切过去；没有这个入口就试其它会话导航 API，再退到用链接导航；
		 *  都不成时只提示，对话框里的「打开新会话」按钮仍然可用（不让人因为一次导航失败就找不到新会话）。 */
		function openSessionChannelOf({ workspace, sessions, sessionId }) {
			const attempts = [
				["uiWorkspace.openSession", workspace, "openSession"],
				["uiWorkspace.open", workspace, "open"],
				["uiWorkspace.selectSession", workspace, "selectSession"],
				["sessions.open", sessions, "open"],
				["sessions.select", sessions, "select"],
				["sessions.activate", sessions, "activate"]
			];
			for (const [channel, holder, name] of attempts) {
				if (!holder || typeof holder[name] !== "function") continue;
				try {
					holder[name](sessionId);
					return { ok: true, channel };
				} catch { /* 换下一个通道 */ }
			}
			return { ok: false, channel: null };
		}

		async function afterResetSuccess(ctx, data, setNotice) {
			const { sessions, workspace } = resetActionOf(ctx);
			const newSessionId = data && typeof data.newSessionId === "string" && data.newSessionId ? data.newSessionId : null;
			try { await sessions?.refresh?.(); } catch { /* 刷新失败不影响已建好的新会话 */ }
			if (!newSessionId) {
				if (setNotice) setNotice("新会话已创建，但响应里没带会话 id：请到左侧栏手动打开。");
				return { opened: false, channel: null };
			}
			const channel = openSessionChannelOf({ workspace, sessions, sessionId: newSessionId });
			if (channel.ok) return { opened: true, channel: channel.channel };
			if (setNotice) setNotice(`新会话已创建（id ${newSessionId}），正在尝试用链接打开…`);
			try {
				const origin = typeof window !== "undefined" && window.location && typeof window.location.assign === "function"
					? String(window.location.origin || "").replace(/\/+$/, "")
					: null;
				if (origin) {
					window.location.assign(`${origin}/?session=${encodeURIComponent(newSessionId)}`);
					return { opened: false, channel: "navigation" };
				}
			} catch { /* 落到按钮 */ }
			if (setNotice) setNotice(`新会话已创建（id ${newSessionId}），但当前宿主没有打开会话的入口：请到左侧栏打开，或点下面的「打开新会话」。`);
			return { opened: false, channel: null };
		}


		function ResetDialogBody({ request, ctx }) {
			const [preview, setPreview] = React.useState(undefined);
			const [result, setResult] = React.useState(null);
			const [failure, setFailure] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [notice, setNotice] = React.useState(null);
			const [titleDraft, setTitleDraft] = React.useState(String((request && request.displayTitle) || ""));
			const [openState, setOpenState] = React.useState(null);
			const titleInputRef = React.useRef(null);
			const submittingRef = React.useRef(false);
			const bodyRef = React.useRef(null);
			const resultRef = React.useRef(null);
			const sessionId = request.sessionId;
			React.useEffect(() => {
				let alive = true;
				const url = `${RESET_DRYRUN_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`;
				fetch(url, {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ sessionId, title: titleDraft })
				})
					.then((response) => response.json().catch(() => null))
					.then((data) => { if (alive) setPreview(data ?? { ok: false, error: { code: "unreadable" } }); })
					.catch((error) => { if (alive) setPreview({ ok: false, error: { code: "unreachable", message: String((error && error.message) || error) } }); });
				return () => { alive = false; };
			}, [sessionId]);
			React.useEffect(() => {
				const input = titleInputRef.current;
				if (input && typeof input.focus === "function") { try { input.focus(); } catch { /* 焦点交给调用方 */ } }
			}, [sessionId]);
			React.useEffect(() => {
				if (busy || typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				const onKeyDown = (event) => { if (event && event.key === "Escape") { event.stopPropagation?.(); dismissSessionReset(); } };
				window.addEventListener("keydown", onKeyDown);
				return () => { try { window.removeEventListener("keydown", onKeyDown); } catch { /* 卸载时宿主已清理 */ } };
			}, [busy]);
			React.useEffect(() => {
				if (!result && !failure) return;
				const body = bodyRef.current;
				const target = resultRef.current;
				if (!body || !target) return;
				try {
					const bodyRect = body.getBoundingClientRect?.();
					const targetRect = target.getBoundingClientRect?.();
					if (!bodyRect || !targetRect) return;
					const next = resetResultScrollTopOf({ scrollTop: body.scrollTop || 0, bodyTop: bodyRect.top, bodyBottom: bodyRect.bottom, targetTop: targetRect.top, targetBottom: targetRect.bottom, margin: 8 });
					if (Math.abs(next - (body.scrollTop || 0)) > 0.5) body.scrollTop = next;
				} catch { /* 滚动是增强；即使宿主实现受限，结果块仍在 DOM 中 */ }
			}, [result, failure]);

			const close = () => { dismissSessionReset(); };

			const submit = async () => {
				if (busy || submittingRef.current) return;
				submittingRef.current = true;
				setBusy(true);
				setFailure(null);
				try {
					const url = `${RESET_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`;
					const response = await fetch(url, {
						method: "POST",
						credentials: "same-origin",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ sessionId, confirm: RESET_CONFIRM, title: titleDraft })
					});
					const data = await response.json().catch(() => null);
					if (!data) {
						setFailure({ ok: false, error: { code: `http-${response ? response.status : 0}`, message: `HTTP ${response ? response.status : 0}` } });
						return;
					}
					setResult(data);
					if (data.ok === true) {
						setOpenState(await afterResetSuccess(ctx, data, setNotice));
						if (shouldAutoCloseReset(data)) {
							setTimeout(() => { if (resetRequestSnapshot() === request) close(); }, RESET_AUTOCLOSE_MS);
						}
					}
				} catch (error) {
					setFailure({ ok: false, error: { code: "unreachable", message: String((error && error.message) || error) } });
				} finally {
					submittingRef.current = false;
					setBusy(false);
				}
			};

			const openSessionOf = (id) => {
				const { workspace } = resetActionOf(ctx);
				if (!workspace || typeof workspace.openSession !== "function" || !id) {
					setNotice(`没有可用的会话导航通道；新会话 id：${id || "未知"}`);
					return;
				}
				try { workspace.openSession(id); close(); } catch (error) { setNotice(String((error && error.message) || error)); }
			};

			const plan = preview && preview.ok === true
				? resetPlanTextOf({ ...preview, target: { ...(preview.target ?? {}), title: titleDraft.trim() || (preview.target?.title ?? null) } })
				: null;
			const previewError = preview !== undefined && (!preview || preview.ok !== true) ? resetErrorTextOf(preview) : null;
			const previewLoading = preview === undefined;
			const done = Boolean(result && result.ok === true);
			const archiveFailure = done ? resetArchiveFailureOf(result) : null;
			const partial = done ? resetPartialOf(result) : null;
			const autoClose = done && shouldAutoCloseReset(result);
			const failureText = failure ? resetErrorTextOf(failure) : result && result.ok !== true ? resetErrorTextOf(result) : null;
			const canSubmit = preview !== undefined && plan !== null && !done && !busy;
			const canRetry = Boolean(failureText && failureText.retry && plan !== null && preview && preview.ok === true && !busy);
			const targetName = titleDraft.trim() || request.displayTitle || plan?.title || sessionId;
			const confirmLabel = request.running ? "停止并重置" : "重置会话";
			const newSessionId = result && typeof result.newSessionId === "string" && result.newSessionId ? result.newSessionId : null;
			const deletedCount = result && Array.isArray(result.deleted) ? result.deleted.length : 0;
			const openNote = openState && openState.opened === true ? "已切到新会话。" : openState && openState.channel === "navigation" ? "正在用链接打开新会话…" : "没切过去时点下面的「打开新会话」。";

			const buttons = [];
			if (done) {
				if (!autoClose) {
					buttons.push(h("button", { key: "open-new", type: "button", style: resetStyles.primaryButton, "data-moss-reset-open-new": true, onClick: () => openSessionOf(result.newSessionId) }, "打开新会话"));
					buttons.push(h("button", { key: "close", type: "button", style: resetStyles.neutralButton, onClick: close }, "关闭"));
				}
			} else if (failureText) {
				if (canRetry) buttons.push(h("button", { key: "retry", type: "button", style: resetStyles.dangerButton, "data-moss-reset-retry": true, disabled: busy, onClick: submit }, busy ? "正在重置…" : "重试"));
				if (failureText.openNew && newSessionId) buttons.push(h("button", { key: "open-new", type: "button", style: resetStyles.primaryButton, "data-moss-reset-open-new": true, onClick: () => openSessionOf(result.newSessionId) }, "打开新会话"));
				buttons.push(h("button", { key: "close", type: "button", style: canRetry || failureText.openNew ? resetStyles.neutralButton : resetStyles.primaryButton, onClick: close, disabled: busy }, "关闭"));
			} else {
				buttons.push(h("button", { key: "cancel", type: "button", style: { ...resetStyles.neutralButton, ...(busy ? resetStyles.disabled : {}) }, onClick: close, disabled: busy }, "取消"));
				buttons.push(h("button", { key: "confirm", type: "button", style: { ...resetStyles.dangerButton, ...(!canSubmit ? resetStyles.disabled : {}) }, disabled: !canSubmit, "data-moss-reset-confirm": true, "aria-busy": busy ? "true" : undefined, onClick: submit }, busy ? "正在重置…" : confirmLabel));
			}

			return h(
				"div",
				{
					role: "dialog",
					"aria-modal": "true",
					"aria-labelledby": "moss-reset-dialog-title",
					"aria-busy": busy ? "true" : undefined,
					"data-moss-reset-dialog": sessionId,
					style: resetStyles.overlay,
					onClick: (event) => { if (event.target === event.currentTarget && !busy) close(); },
					onKeyDown: (event) => { if (event.key === "Escape" && !busy) { event.stopPropagation?.(); close(); } }
				},
				h(
					"div",
					{ style: resetStyles.panel },
					h(
						"div",
						{ style: resetStyles.header },
						h(
							"div",
							{ style: resetStyles.headerText },
							h("h3", { id: "moss-reset-dialog-title", style: resetStyles.title }, "重置会话"),
							h("div", { style: resetStyles.target, "data-moss-reset-target": true, title: targetName }, `被重置的会话：${targetName}`)
						),
						h("button", {
							type: "button",
							style: { ...resetStyles.close, ...(busy ? resetStyles.disabled : {}) },
							"data-moss-reset-close": true,
							"aria-label": "关闭重置会话",
							title: "关闭（Esc）",
							disabled: busy,
							onClick: close
						}, "×")
					),
					h(
						"div",
						{ ref: bodyRef, style: resetStyles.body, "data-moss-reset-body": true },
						h(
							"div",
							{ style: resetStyles.field },
							h("label", { htmlFor: "moss-reset-new-title", style: resetStyles.label }, "新会话标题"),
							h("input", {
								ref: titleInputRef,
								id: "moss-reset-new-title",
								type: "text",
								value: titleDraft,
								"data-moss-reset-title": true,
								placeholder: "留空则用 重置-<时间戳>",
								"aria-describedby": "moss-reset-title-help",
								autoComplete: "off",
								style: resetStyles.input,
								disabled: busy || done,
								onChange: (event) => setTitleDraft(event.target.value)
							}),
							h("div", { id: "moss-reset-title-help", style: resetStyles.help }, "新会话会沿用这个名字；留空则用「重置-<时间戳>」。修改只同步下方清单标题，不会重新预演。")
						),
						request.running ? h("div", { style: resetStyles.running, "data-moss-reset-running": true }, "当前回合会先被停止，被停止的工作不会自动继续。") : null,
						previewLoading
							? h(
								"div",
								{ style: resetStyles.skeletonWrap, "data-moss-reset-preview-loading": true, "aria-busy": "true" },
								h("div", { style: resetStyles.sectionTitle }, "正在预演，计算会影响到的会话…"),
								h("div", { "aria-hidden": "true", style: { ...resetStyles.skeleton, width: "58%" } }),
								h("div", { "aria-hidden": "true", style: { ...resetStyles.skeleton, width: "86%" } }),
								h("div", { "aria-hidden": "true", style: { ...resetStyles.skeleton, width: "72%" } })
							)
							: plan !== null
								? h(
									"div",
									{ style: { display: "flex", flexDirection: "column", gap: "14px" }, "data-moss-reset-plan": true },
									h("div", { style: resetStyles.sectionTitle }, "会发生什么"),
									h(
										"ol",
										{ style: resetStyles.steps },
										h(
											"li",
											{ style: resetStyles.step, "data-moss-reset-step": "archive" },
											h("span", { style: resetStyles.stepIndex, "aria-hidden": "true" }, "1"),
											h(
												"div",
												{ style: resetStyles.stepText },
												h("div", { style: resetStyles.stepMain }, "旧会话将归档"),
												h("div", { style: resetStyles.stepSub }, `「${plan.title ?? "（读不到标题）"}」会从默认列表隐藏，不再运行；之后可在归档中找到并恢复。`)
											)
										),
										h(
											"li",
											{ style: resetStyles.step, "data-moss-reset-step": "create" },
											h("span", { style: resetStyles.stepIndex, "aria-hidden": "true" }, "2"),
											h(
												"div",
												{ style: resetStyles.stepText },
												h("div", { style: resetStyles.stepMain }, "新建同名会话并发送首条消息"),
												h("div", { style: resetStyles.stepSub }, `标题「${plan.title ?? "（读不到标题）"}」，沿用预设 ${plan.preset ?? "（读不到预设）"}；创建后自动发送首条消息「接手这个任务面板」。`)
											)
										),
										h(
											"li",
											{ style: resetStyles.step, "data-moss-reset-step": "members" },
											h("span", { style: resetStyles.stepIndex, "aria-hidden": "true" }, "3"),
											h(
												"div",
												{ style: resetStyles.stepText },
												h("div", { style: resetStyles.stepMain }, plan.members.length === 0 ? "没有需要删除的成员会话" : `将删除 ${plan.members.length} 个成员会话`),
												h("div", { style: resetStyles.stepSub }, plan.members.length === 0 ? "这个团队当前没有需要清理的成员会话。" : "删除不可撤销，之后需要重新 spawn 成员；团队名册会清零。")
											)
										)
									),
									plan.members.length > 0
										? h(
											"div",
											{ style: resetStyles.membersWrap },
											h(
												"div",
												{ style: resetStyles.membersHead },
												h("div", { style: resetStyles.sectionTitle }, `将删除的成员会话（${plan.members.length}）`),
												h("div", { style: resetStyles.membersHint }, "不可撤销 · 成员需重新 spawn")
											),
											h(
												"div",
												{ style: resetStyles.membersList, role: "list", "aria-label": `将删除的成员会话（${plan.members.length}）`, "data-moss-reset-members": true },
												plan.members.map((row, index) => h(
													"div",
													{
														key: row.sessionId || `member-${index}`,
														role: "listitem",
														"data-moss-reset-member": row.sessionId,
														title: row.sessionId || undefined,
														style: { ...resetStyles.member, ...(index > 0 ? { borderTop: "1px solid color-mix(in srgb, currentColor 8%, transparent)" } : {}) }
													},
													h("div", { style: resetStyles.memberTitle, title: row.displayTitle }, row.displayTitle),
													h(
														"div",
														{ style: resetStyles.memberMeta },
														h("span", { title: row.displayName }, row.displayName),
														h("span", { style: resetStyles.dot, "aria-hidden": "true" }, "·"),
														h("span", { style: resetStyles.code, title: row.sessionId }, row.shortId),
														h("span", { style: resetStyles.dot, "aria-hidden": "true" }, "·"),
														h("span", null, row.reason)
													)
												))
											)
										)
										: null
								)
								: h(
									"div",
									{ style: resetStyles.errorBox, role: "alert", "data-moss-reset-preview-error": true },
									h("div", { style: resetStyles.errorTitle }, "无法预演重置结果"),
									previewError ? h("div", { style: resetStyles.errorText }, previewError.text) : null,
									previewError ? h("div", { style: resetStyles.errorHint }, previewError.hint) : null,
									previewError && previewError.code ? h("div", { style: resetStyles.errorCode, "data-moss-preview-error-code": true }, `错误码：${previewError.code}`) : null
								),
						(done || partial || failureText || notice) ? h(
							"div",
							{ ref: resultRef, "data-moss-reset-result": true, style: { display: "flex", flexDirection: "column", gap: "10px" } },
						done
							? h(
								"div",
								{ style: resetStyles.success, role: "status", "data-moss-reset-done": true, "data-moss-reset-autoclose": autoClose ? "true" : "false" },
								h("div", { style: resetStyles.successTitle }, archiveFailure ? "新会话已创建" : "旧会话已归档，新会话已创建"),
								h("div", { style: resetStyles.successText }, "新会话 ID：", h("span", { style: resetStyles.code, "data-moss-reset-new-id": newSessionId || "" }, newSessionId || "（未知）")),
								h("div", { style: resetStyles.successText }, archiveFailure ? `成员会话：已删除 ${deletedCount} 个；旧会话仍保留，处理见下方提示。` : `旧会话已归档；已删除 ${deletedCount} 个成员会话。成员会话的删除不可撤销，成员需要重新 spawn。`),
								h("div", { style: resetStyles.successText }, openNote + (autoClose ? "（对话框即将自动关闭）" : ""))
							)
							: null,
						partial
							? h(
								"div",
								{ style: resetStyles.warning, "data-moss-reset-partial": true },
								partial.archive
									? h(
										"div",
										{ style: resetStyles.warningGroup, "data-moss-reset-archive-failed": true },
										h("div", { style: resetStyles.warningTitle }, "旧会话未能归档"),
										h("div", { style: resetStyles.warningText }, partial.archive.message + (partial.archive.code ? `（错误码：${partial.archive.code}）` : "")),
										h("div", { style: resetStyles.warningSubtle }, `新会话 ${newSessionId || "（未知）"} 已创建并保留；旧会话仍在，可稍后手动归档旧会话。本次不会自动关闭。`)
									)
									: null,
								partial.failed.length > 0
									? h(
										"div",
										{ style: resetStyles.warningGroup, "data-moss-reset-members-failed": true },
										h("div", { style: resetStyles.warningTitle }, `有 ${partial.failed.length} 个成员会话未能删除`),
										partial.failed.map((row, index) => {
											const known = plan ? plan.members.find((member) => member.sessionId === row.sessionId) : null;
											return h(
												"div",
												{ key: row.sessionId || `failed-${index}`, style: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }, "data-moss-reset-failed-member": row.sessionId },
												h("div", { style: resetStyles.warningText }, known ? known.displayTitle : (row.sessionId || "未知成员会话")),
												h("div", { style: resetStyles.warningSubtle }, `${known ? `${known.displayName} · ` : ""}${row.sessionId || "未知 id"} · ${row.code}：${row.message}`)
											);
										}),
										h("div", { style: resetStyles.warningSubtle }, "成员会话的删除不可撤销；可关闭对话框后使用 session-cleanup 手工清理。")
									)
									: null
							)
							: null,
						failureText
							? h(
								"div",
								{ style: resetStyles.errorBox, role: "alert", "data-moss-reset-error": true, "data-moss-reset-error-code": failureText.code },
								h("div", { style: resetStyles.errorTitle }, failureText.text),
								h("div", { style: resetStyles.errorText }, failureText.hint),
								failureText.code ? h("div", { style: resetStyles.errorCode, "data-moss-reset-error-code-chip": true }, `错误码：${failureText.code}`) : null
							)
							: null,
						notice ? h("div", { style: resetStyles.notice, "data-moss-reset-notice": true }, notice) : null
						) : null
					),
					buttons.length > 0 ? h("div", { style: resetStyles.footer, "data-moss-reset-footer": true }, ...buttons) : null
				)
			);
		}
		function SessionResetDialog({ ctx }) {
			const request = React.useSyncExternalStore(subscribeResetRequest, resetRequestSnapshot, resetRequestSnapshot);
			if (!request) return null;
			return h(ResetDialogBody, { request, ctx });
		}

		const inject = ["slots", "sidebarRight", "sidebarRightTabs", "sessions"];

		const MOSS_DISCUSSION_CSS = `
[data-moss-discussion-entry]{--moss-coop-bg:rgba(124,58,237,.06);--moss-coop-fg:#5B21B6;--moss-coop-border:rgba(124,58,237,.28);--moss-coop-shadow:0 1px 2px rgba(91,33,182,.08);--moss-coop-focus:#7C3AED;position:relative;isolation:isolate;box-sizing:border-box}
[data-moss-discussion-entry]:hover{--moss-coop-bg:rgba(124,58,237,.10);--moss-coop-fg:#4C1D95;--moss-coop-border:rgba(124,58,237,.40);--moss-coop-shadow:0 1px 3px rgba(124,58,237,.14)}
[data-moss-discussion-entry][data-moss-discussion-pending="true"]{--moss-coop-bg:rgba(124,58,237,.12);--moss-coop-fg:#5B21B6;--moss-coop-border:rgba(124,58,237,.46);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.56),0 1px 2px rgba(91,33,182,.12)}
[data-moss-discussion-entry][data-moss-discussion-mode="ready"][data-moss-discussion-pending="true"]{font-weight:600}
[data-moss-discussion-entry]:disabled{opacity:.56;cursor:default!important;box-shadow:none}
[data-moss-discussion-entry][data-moss-discussion-mode="loading"]{cursor:default}
[data-moss-discussion-entry]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
[data-moss-discussion-badge]{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0;margin-left:6px;border:0!important;border-radius:0;background:transparent!important;box-shadow:none!important;color:#6D28D9;font-size:12px;line-height:18px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:.01em;flex:0 0 auto;box-sizing:border-box;text-shadow:none;animation:moss-discussion-badge-breathe 2.8s ease-in-out infinite}
@keyframes moss-discussion-badge-breathe{0%,100%{opacity:.74;text-shadow:0 0 0 rgba(124,58,237,0)}50%{opacity:1;text-shadow:0 0 7px rgba(124,58,237,.38)}}
body[data-ds-dark-theme] [data-moss-discussion-entry]{--moss-coop-bg:rgba(167,139,250,.10);--moss-coop-fg:#DDD6FE;--moss-coop-border:rgba(167,139,250,.32);--moss-coop-shadow:0 1px 2px rgba(0,0,0,.24);--moss-coop-focus:#A78BFA}
body[data-ds-dark-theme] [data-moss-discussion-entry]:hover{--moss-coop-bg:rgba(167,139,250,.16);--moss-coop-fg:#EDE9FE;--moss-coop-border:rgba(196,181,253,.48)}
body[data-ds-dark-theme] [data-moss-discussion-entry][data-moss-discussion-pending="true"]{--moss-coop-bg:rgba(167,139,250,.18);--moss-coop-fg:#EDE9FE;--moss-coop-border:rgba(196,181,253,.52);--moss-coop-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 1px 2px rgba(0,0,0,.28)}
body[data-ds-dark-theme] [data-moss-discussion-entry]:focus-visible{outline-color:#A78BFA}
body[data-ds-dark-theme] [data-moss-discussion-badge]{background:transparent!important;color:#C4B5FD;animation-name:moss-discussion-badge-breathe-dark}
@keyframes moss-discussion-badge-breathe-dark{0%,100%{opacity:.74;text-shadow:0 0 0 rgba(196,181,253,0)}50%{opacity:1;text-shadow:0 0 8px rgba(196,181,253,.42)}}
@media (max-width: 767px), (pointer: coarse){
[data-moss-discussion-entry]{box-sizing:border-box;height:24px!important;min-height:24px!important;padding:0 9px!important;border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;border-radius:6px!important;background:var(--dsw-alias-bg-layer-1,#f7f8fa)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;box-shadow:none!important;font-size:12px!important;line-height:1!important;font-weight:500!important;gap:4px!important;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease!important}
[data-moss-discussion-entry]:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 5%,transparent)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;box-shadow:none!important}
[data-moss-discussion-entry]:active{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 10%,transparent)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;box-shadow:none!important}
[data-moss-discussion-entry][data-moss-discussion-pending="true"],[data-moss-discussion-entry][data-moss-discussion-mode="ready"][data-moss-discussion-pending="true"]{background:var(--dsw-alias-bg-layer-1,#f7f8fa)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;box-shadow:none!important;font-weight:500!important}
[data-moss-discussion-entry][data-moss-discussion-pending="true"]:hover,[data-moss-discussion-entry][data-moss-discussion-mode="ready"][data-moss-discussion-pending="true"]:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 5%,transparent)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;box-shadow:none!important}
[data-moss-discussion-entry]:disabled,[data-moss-discussion-entry]:disabled:hover{background:var(--dsw-alias-bg-layer-1,#f7f8fa)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;border-color:var(--dsw-alias-border-l1,#e2e8f0)!important;box-shadow:none!important;font-weight:500!important}
[data-moss-discussion-entry] [data-moss-discussion-entry-label]{display:inline-block;white-space:nowrap;line-height:1}
[data-moss-discussion-entry] [data-moss-discussion-badge]{box-sizing:border-box!important;display:inline-flex!important;align-items:center!important;justify-content:center!important;min-width:16px!important;height:16px!important;padding:0!important;margin-left:4px!important;border:0!important;border-radius:0!important;font-size:11px!important;line-height:16px!important;font-weight:700!important;font-variant-numeric:tabular-nums!important;background:transparent!important;color:#6D28D9!important;box-shadow:none!important;flex:0 0 auto!important;overflow:hidden!important;text-align:center!important}
body[data-ds-dark-theme] [data-moss-discussion-entry] [data-moss-discussion-badge]{background:transparent!important;color:#C4B5FD!important}
[data-moss-cooperative-toggle]{height:24px!important;padding:0 9px!important;font-size:12px!important;line-height:1!important}
[data-moss-controls]{gap:6px!important}
[data-moss-controls] button{height:24px!important;min-height:24px!important;padding:0 8px!important;font-size:12px!important;line-height:1!important}
[data-moss-events-filter-wrap]{height:24px!important}
[data-moss-events-filter-main]{font-size:12px!important;line-height:1!important;padding:0 4px 0 8px!important}
[data-moss-events-filter-caret]{flex-basis:30px!important;width:30px!important;min-width:30px!important;font-size:12px!important;line-height:1!important}
}
[data-moss-discussion-toast]{display:flex;align-items:flex-start;gap:8px;margin:0 0 8px;padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;line-height:18px;box-shadow:0 1px 3px rgba(0,0,0,.06);overflow-wrap:anywhere}
[data-moss-discussion-toast][data-moss-discussion-toast-kind="error"]{border-color:var(--dsw-alias-state-error-primary,#dc2626);color:var(--dsw-alias-state-error-primary,#dc2626)}
[data-moss-discussion-toast][data-moss-discussion-toast-kind="success"]{border-color:rgba(124,58,237,.34);background:rgba(124,58,237,.06);color:#5B21B6}
body[data-ds-dark-theme] [data-moss-discussion-toast][data-moss-discussion-toast-kind="success"]{background:rgba(167,139,250,.12);color:#DDD6FE;border-color:rgba(167,139,250,.36)}
[data-moss-discussion-toast-text]{flex:1 1 auto;min-width:0}
[data-moss-discussion-toast-close]{flex:0 0 auto;border:none;background:transparent;color:inherit;cursor:pointer;border-radius:5px;padding:0 4px;line-height:18px;font-size:13px;opacity:.75}
[data-moss-discussion-toast-close]:hover{opacity:1;background:rgba(127,127,127,.12)}
[data-moss-discussion-toast-close]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px}
[data-moss-discussion-overlay]{position:absolute;inset:8px;z-index:10030;display:flex;align-items:stretch;justify-content:stretch;padding:0;background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.24),0 2px 8px rgba(0,0,0,.12);box-sizing:border-box;min-height:0;min-width:0;overflow:hidden}
[data-moss-discussion-dialog]{flex:1 1 auto;width:100%;max-height:100%;height:100%;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);overflow:hidden;box-sizing:border-box;outline:none;font-family:inherit}
[data-moss-discussion-header]{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 18px;border-bottom:1px solid color-mix(in srgb,currentColor 9%,transparent);min-width:0}
[data-moss-discussion-heading]{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
[data-moss-discussion-heading] svg{flex:0 0 auto}
[data-moss-discussion-title]{margin:0;font-size:16px;line-height:24px;font-weight:600;letter-spacing:.01em}
[data-moss-discussion-mode-label]{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:11px;line-height:20px;font-weight:600;color:#5B21B6;background:rgba(124,58,237,.10);border:1px solid rgba(124,58,237,.28);box-sizing:border-box}
body[data-ds-dark-theme] [data-moss-discussion-mode-label]{color:#DDD6FE;background:rgba(167,139,250,.14);border-color:rgba(167,139,250,.34)}
[data-moss-discussion-close]{flex:0 0 auto;width:44px;height:44px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font-size:16px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;padding:0}
[data-moss-discussion-close]:hover{background:rgba(127,127,127,.12);color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-discussion-close]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-discussion-close]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-body]{flex:1 1 auto;min-height:0;min-width:0;display:flex;flex-direction:column;gap:12px;padding:14px 18px 16px;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;box-sizing:border-box}
[data-moss-discussion-scope]{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-scope-label]{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:5px;background:color-mix(in srgb,currentColor 8%,transparent);font-weight:600;flex:0 0 auto}
[data-moss-discussion-scope-root]{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600;overflow-wrap:anywhere}
[data-moss-discussion-scope-title]{min-width:0;overflow-wrap:anywhere}
[data-moss-discussion-scope-count],[data-moss-discussion-scope-truncated]{flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#81858c)}
[data-moss-discussion-scope-truncated]{color:var(--dsw-alias-state-warn-primary,#b45309)}
[data-moss-discussion-progress]{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0}
[data-moss-discussion-progress-text]{font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e);font-variant-numeric:tabular-nums}
[data-moss-discussion-progress-detail]{font-size:11.5px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
[data-moss-discussion-intro]{margin:0;font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary,#61666b);white-space:pre-wrap;overflow-wrap:anywhere}
[data-moss-discussion-readonly]{padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:color-mix(in srgb,currentColor 3%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-expired]{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 38%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 8%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary,#b45309)}
[data-moss-discussion-expired-actions]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
[data-moss-discussion-reorganize],[data-moss-discussion-reorganize-cancel],[data-moss-discussion-reorganize-confirm-button],[data-moss-discussion-retry],[data-moss-discussion-refresh]{min-height:30px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;box-sizing:border-box;flex:0 0 auto}
[data-moss-discussion-reorganize]:hover,[data-moss-discussion-reorganize-cancel]:hover,[data-moss-discussion-reorganize-confirm-button]:hover,[data-moss-discussion-retry]:hover,[data-moss-discussion-refresh]:hover{background:color-mix(in srgb,currentColor 8%,var(--dsw-alias-bg-layer-2,#fff))}
[data-moss-discussion-reorganize]:focus-visible,[data-moss-discussion-reorganize-cancel]:focus-visible,[data-moss-discussion-reorganize-confirm-button]:focus-visible,[data-moss-discussion-retry]:focus-visible,[data-moss-discussion-refresh]:focus-visible,[data-moss-discussion-footer-close]:focus-visible,[data-moss-discussion-submit-all]:focus-visible,[data-moss-discussion-action]:focus-visible,[data-moss-discussion-notify-retry]:focus-visible,[data-moss-discussion-reorganize] :focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-discussion-reorganize]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-reorganize-cancel]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-reorganize-confirm-button]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-retry]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-refresh]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-footer-close]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-submit-all]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-action]:focus-visible,body[data-ds-dark-theme] [data-moss-discussion-notify-retry]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-reorganize-confirm]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 34%,transparent);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;line-height:18px}
[data-moss-discussion-reorganize-confirm] > span{flex:1 1 180px;min-width:0}
[data-moss-discussion-reorganize-error],[data-moss-discussion-reorganize-status],[data-moss-discussion-conflict]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
[data-moss-discussion-reorganize-error]{border:1px solid var(--dsw-alias-state-error-primary,#dc2626);color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent)}
[data-moss-discussion-reorganize-status]{border:1px solid rgba(124,58,237,.32);color:#5B21B6;background:rgba(124,58,237,.06)}
body[data-ds-dark-theme] [data-moss-discussion-reorganize-status]{color:#DDD6FE;background:rgba(167,139,250,.12)}
[data-moss-discussion-stale-request]{padding:8px 10px;border-radius:8px;border:1px solid rgba(124,58,237,.28);background:rgba(124,58,237,.05);color:var(--dsw-alias-label-secondary,#61666b);font-size:12px;line-height:18px}
[data-moss-discussion-conflict]{position:sticky;top:0;z-index:3;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 42%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 10%,var(--dsw-alias-bg-layer-2,#fff));color:var(--dsw-alias-state-warn-primary,#b45309);box-shadow:0 2px 8px rgba(0,0,0,.08)}
body[data-ds-dark-theme] [data-moss-discussion-conflict]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 14%,var(--dsw-alias-bg-layer-2,#1f1f22))}
[data-moss-discussion-conflict-text]{flex:1 1 220px;min-width:0}
[data-moss-discussion-error]{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:12px;border-radius:9px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 6%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px;line-height:18px;overflow-wrap:anywhere}
[data-moss-discussion-error-title]{font-size:13px;line-height:20px;font-weight:600}
[data-moss-discussion-error-message]{color:var(--dsw-alias-state-error-primary,#dc2626);opacity:.9}
[data-moss-discussion-empty],[data-moss-discussion-no-leader]{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;padding:26px 14px;text-align:center;border-radius:10px;border:1px dashed var(--dsw-alias-border-l1,#e2e8f0);color:var(--dsw-alias-label-secondary,#61666b);font-size:12.5px;line-height:19px;overflow-wrap:anywhere}
[data-moss-discussion-empty-title]{font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-discussion-empty-hint]{max-width:420px;color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-items]{display:flex;flex-direction:column;gap:10px;min-width:0}
[data-moss-discussion-item]{display:flex;flex-direction:column;gap:9px;min-width:0;padding:12px;border-radius:10px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 11%,transparent);background:var(--dsw-alias-bg-base,#fff);box-sizing:border-box}
body[data-ds-dark-theme] [data-moss-discussion-item]{background:color-mix(in srgb,var(--dsw-alias-bg-base,#111) 70%,transparent)}
[data-moss-discussion-item][data-moss-discussion-item-state="resolved"]{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 36%,transparent)}
[data-moss-discussion-item][data-moss-discussion-item-state="removed"]{opacity:.62}
		[data-moss-discussion-item-head]{display:flex;align-items:flex-start;gap:8px;flex-wrap:nowrap;min-width:0}
[data-moss-discussion-item-toggle]{flex:0 0 auto;min-height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font-family:inherit;font-size:11px;line-height:16px;font-weight:500;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color 140ms ease,color 140ms ease,border-color 140ms ease}
[data-moss-discussion-item-toggle]:hover{background:color-mix(in srgb,currentColor 8%,transparent);color:var(--dsw-alias-label-primary,#1a1a2e)}
[data-moss-discussion-item-toggle]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-discussion-item-toggle]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-item-toggle]:disabled{opacity:.55;cursor:default}
[data-moss-discussion-item-order]{flex:0 0 auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:20px;color:#7C3AED;font-weight:600}
body[data-ds-dark-theme] [data-moss-discussion-item-order]{color:#A78BFA}
		[data-moss-discussion-item-title]{flex:1 1 0;min-width:0;margin:0;font-size:14px;line-height:20px;font-weight:600;overflow-wrap:anywhere}
[data-moss-discussion-item-state-label]{flex:0 0 auto;display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:999px;font-size:11px;line-height:20px;font-weight:500;background:color-mix(in srgb,currentColor 8%,transparent);color:var(--dsw-alias-label-secondary,#61666b);box-sizing:border-box}
[data-moss-discussion-item-state="answered"] [data-moss-discussion-item-state-label]{color:#5B21B6;background:rgba(124,58,237,.10)}
body[data-ds-dark-theme] [data-moss-discussion-item-state="answered"] [data-moss-discussion-item-state-label]{color:#DDD6FE;background:rgba(167,139,250,.16)}
[data-moss-discussion-item-state="excluded"] [data-moss-discussion-item-state-label]{color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-item-state="shelved"] [data-moss-discussion-item-state-label]{color:var(--dsw-alias-state-warn-primary,#b45309);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#b45309) 10%,transparent)}
[data-moss-discussion-item-state="resolved"] [data-moss-discussion-item-state-label]{color:var(--dsw-alias-state-success-primary,#16a34a);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 10%,transparent)}
[data-moss-discussion-context]{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-secondary,#61666b);white-space:pre-wrap;overflow-wrap:anywhere}
[data-moss-discussion-source-refs]{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0;font-size:11px;line-height:17px}
[data-moss-discussion-source-label]{flex:0 0 auto;color:var(--dsw-alias-label-tertiary,#81858c);font-weight:500}
[data-moss-discussion-source-ref]{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,currentColor 6%,transparent);color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere;max-width:100%}
[data-moss-discussion-choices]{display:flex;flex-direction:column;gap:5px;min-width:0}
[data-moss-discussion-choices][data-moss-discussion-choices-disabled="true"]{opacity:.58}
[data-moss-discussion-option]{display:flex;align-items:flex-start;gap:8px;min-width:0;padding:7px 8px;border-radius:8px;border:1px solid transparent;cursor:pointer;box-sizing:border-box}
[data-moss-discussion-option]:hover{background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 4%,transparent)}
[data-moss-discussion-option] input{margin:2px 0 0;flex:0 0 auto;width:15px;height:15px;accent-color:#7C3AED}
[data-moss-discussion-option]:has(input:focus-visible){outline:2px solid #7C3AED;outline-offset:1px}
body[data-ds-dark-theme] [data-moss-discussion-option]:has(input:focus-visible){outline-color:#A78BFA}
[data-moss-discussion-option-body]{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}
[data-moss-discussion-option-label]{font-size:13px;line-height:19px;font-weight:500;overflow-wrap:anywhere}
[data-moss-discussion-option-decision-tag]{align-self:flex-start;display:inline-flex;align-items:center;height:17px;padding:0 5px;border-radius:4px;font-size:10px;line-height:17px;font-weight:600;background:color-mix(in srgb,currentColor 8%,transparent)}
[data-moss-discussion-option-decision="accept"] [data-moss-discussion-option-decision-tag]{color:var(--dsw-alias-state-success-primary,#16a34a);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 10%,transparent)}
[data-moss-discussion-option-decision="reject"] [data-moss-discussion-option-decision-tag]{color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 9%,transparent)}
[data-moss-discussion-option-decision="neutral"] [data-moss-discussion-option-decision-tag]{color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-option-desc]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
[data-moss-discussion-note]{display:block;width:100%;min-width:0;box-sizing:border-box;padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:13px;line-height:19px;resize:vertical;min-height:34px;outline:none}
[data-moss-discussion-note]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px;border-color:transparent}
body[data-ds-dark-theme] [data-moss-discussion-note]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-note]::placeholder{color:var(--dsw-alias-label-tertiary,#81858c);opacity:.9}
[data-moss-discussion-actions]{--moss-action-accent:#7C3AED;--moss-action-ink:#5B21B6;position:relative;isolation:isolate;overflow:hidden;display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid color-mix(in srgb,var(--moss-action-accent) 24%,transparent);background:linear-gradient(135deg,color-mix(in srgb,var(--moss-action-accent) 11%,transparent),transparent 55%,color-mix(in srgb,var(--moss-action-accent) 6%,transparent));transition:background 180ms ease,border-color 180ms ease,box-shadow 180ms ease}
[data-moss-discussion-actions]::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(120% 150% at 100% 0,color-mix(in srgb,var(--moss-action-accent) 20%,transparent),transparent 58%),repeating-linear-gradient(135deg,color-mix(in srgb,var(--moss-action-accent) 7%,transparent) 0 1px,transparent 1px 8px);opacity:.9}
		[data-moss-discussion-actions][data-moss-discussion-action-selected="exclude"]{--moss-action-accent:#C2566B;--moss-action-ink:#9F2D45}
		[data-moss-discussion-actions][data-moss-discussion-action-selected="shelve"]{--moss-action-accent:#B7791F;--moss-action-ink:#8A5A00}
		[data-moss-discussion-actions][data-moss-discussion-action-selected="explain"]{--moss-action-accent:#6D28D9;--moss-action-ink:#5B21B6}
		[data-moss-discussion-actions][data-moss-discussion-action-selected="other"]{--moss-action-accent:#7C3AED;--moss-action-ink:#5B21B6}
		body[data-ds-dark-theme] [data-moss-discussion-actions]{--moss-action-accent:#A78BFA;--moss-action-ink:#DDD6FE}
		body[data-ds-dark-theme] [data-moss-discussion-actions][data-moss-discussion-action-selected="exclude"]{--moss-action-accent:#F0A3B0;--moss-action-ink:#F8CDD4}
		body[data-ds-dark-theme] [data-moss-discussion-actions][data-moss-discussion-action-selected="shelve"]{--moss-action-accent:#F2C879;--moss-action-ink:#F6DCA8}
		body[data-ds-dark-theme] [data-moss-discussion-actions][data-moss-discussion-action-selected="explain"]{--moss-action-accent:#C4B5FD;--moss-action-ink:#EDE9FE}
		body[data-ds-dark-theme] [data-moss-discussion-actions][data-moss-discussion-action-selected="other"]{--moss-action-accent:#A78BFA;--moss-action-ink:#DDD6FE}
[data-moss-discussion-action]{position:relative;min-height:30px;padding:0 12px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;box-sizing:border-box;transition:background 140ms ease,border-color 140ms ease,color 140ms ease,box-shadow 140ms ease}
[data-moss-discussion-action]:hover{background:color-mix(in srgb,currentColor 8%,var(--dsw-alias-bg-layer-2,#fff))}
[data-moss-discussion-action][aria-pressed="true"]{background:color-mix(in srgb,var(--moss-action-accent) 15%,var(--dsw-alias-bg-layer-2,#fff));border-color:color-mix(in srgb,var(--moss-action-accent) 48%,transparent);color:var(--moss-action-ink);font-weight:600;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--moss-action-accent) 22%,transparent),0 1px 4px color-mix(in srgb,var(--moss-action-accent) 16%,transparent)}
[data-moss-discussion-action-hint]{flex:1 1 180px;min-width:0;margin-left:auto;text-align:right;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere;white-space:normal;transition:color 160ms ease}
[data-moss-discussion-actions]:not([data-moss-discussion-action-selected="none"]) [data-moss-discussion-action-hint]{color:var(--moss-action-ink);font-weight:500}
[data-moss-discussion-note-wrap]{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap;min-width:0}
[data-moss-discussion-note-wrap] > label{display:flex;flex-direction:column;gap:4px;flex:1 1 200px;min-width:0}
[data-moss-discussion-note-wrap] > [data-moss-discussion-item-toggle]{margin-left:auto}
[data-moss-discussion-note-label]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-discussion-item-error]{padding:7px 9px;border-radius:7px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px;line-height:18px;overflow-wrap:anywhere}
[data-moss-discussion-notify]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;padding:8px 9px;border-radius:7px;font-size:12px;line-height:18px;overflow-wrap:anywhere}
[data-moss-discussion-notify][data-moss-discussion-notify-status="failed"]{border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
[data-moss-discussion-notify][data-moss-discussion-notify-status="delivered"],[data-moss-discussion-notify][data-moss-discussion-notify-status="degraded"]{border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 36%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 8%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a)}
[data-moss-discussion-notify][data-moss-discussion-notify-status="pending"]{border:1px solid rgba(124,58,237,.30);background:rgba(124,58,237,.06);color:#5B21B6}
body[data-ds-dark-theme] [data-moss-discussion-notify][data-moss-discussion-notify-status="pending"]{background:rgba(167,139,250,.12);color:#DDD6FE;border-color:rgba(167,139,250,.32)}
[data-moss-discussion-notify-text]{flex:1 1 180px;min-width:0}
[data-moss-discussion-notify-retry]{flex:0 0 auto;min-height:30px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:12px;line-height:18px;cursor:pointer;box-sizing:border-box}
[data-moss-discussion-notify-retry]:hover{background:color-mix(in srgb,currentColor 8%,var(--dsw-alias-bg-layer-2,#fff))}
[data-moss-discussion-notify-retry]:disabled{opacity:.55;cursor:default}
[data-moss-discussion-item-foot]{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;min-width:0}
[data-moss-discussion-item-hint]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c);flex:1 1 auto;min-width:0}
[data-moss-discussion-item-notice]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-state-success-primary,#16a34a);flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
[data-moss-discussion-submit-all]{flex:0 0 auto;min-height:32px;padding:0 14px;border-radius:8px;border:none;background:linear-gradient(135deg,#7C3AED,#6D28D9);color:#fff;font-family:inherit;font-size:12.5px;line-height:18px;font-weight:600;cursor:pointer;box-sizing:border-box;box-shadow:0 1px 2px rgba(76,29,149,.22)}
[data-moss-discussion-submit-all]:hover{background:linear-gradient(135deg,#6D28D9,#5B21B6)}
[data-moss-discussion-submit-all]:disabled{opacity:.55;cursor:default;box-shadow:none}
body[data-ds-dark-theme] [data-moss-discussion-submit-all]{background:linear-gradient(135deg,#A78BFA,#8B5CF6);color:#1a1a2e}
[data-moss-discussion-footer]{flex:0 0 auto;display:flex;align-items:center;gap:10px;padding:10px 18px calc(10px + env(safe-area-inset-bottom,0px));border-top:1px solid color-mix(in srgb,currentColor 9%,transparent);min-width:0}
[data-moss-discussion-footer-hint]{flex:1 1 auto;min-width:0;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c);overflow-wrap:anywhere}
[data-moss-discussion-footer-close]{flex:0 0 auto;min-height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:12.5px;line-height:18px;cursor:pointer;box-sizing:border-box}
[data-moss-discussion-footer-close]:hover{background:color-mix(in srgb,currentColor 8%,var(--dsw-alias-bg-layer-2,#fff))}

[data-moss-discussion-saved]{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;padding:7px 9px;border-radius:7px;border:1px solid rgba(124,58,237,.22);background:rgba(124,58,237,.05);color:#5B21B6;font-size:12px;line-height:18px;overflow-wrap:anywhere}
body[data-ds-dark-theme] [data-moss-discussion-saved]{background:rgba(167,139,250,.10);color:#DDD6FE;border-color:rgba(167,139,250,.28)}
[data-moss-discussion-saved-disposition]{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:999px;background:color-mix(in srgb,currentColor 10%,transparent);font-size:11px;line-height:18px;font-weight:500;flex:0 0 auto}
[data-moss-discussion-collapsed-summary]{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;min-width:0;padding:7px 9px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 9%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 3%,transparent);font-size:12px;line-height:18px;overflow-wrap:anywhere;animation:moss-discussion-collapse-in 160ms ease-out}
[data-moss-discussion-collapsed-label]{flex:0 0 auto;font-size:11px;line-height:17px;font-weight:600;color:#6D28D9}
body[data-ds-dark-theme] [data-moss-discussion-collapsed-label]{color:#C4B5FD}
[data-moss-discussion-collapsed-text]{min-width:0;overflow-wrap:anywhere}
[data-moss-discussion-collapsed-note]{display:flex;align-items:flex-start;justify-content:flex-end;gap:8px;flex-wrap:wrap;min-width:0}
[data-moss-discussion-collapsed-note-summary]{display:flex;align-items:baseline;gap:4px;flex:1 1 180px;min-width:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
[data-moss-discussion-collapsed-note-label]{flex:0 0 auto;font-size:11px;line-height:17px;font-weight:600;color:#6D28D9}
body[data-ds-dark-theme] [data-moss-discussion-collapsed-note-label]{color:#C4B5FD}
[data-moss-discussion-collapsed-note-text]{min-width:0;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;white-space:pre-wrap}
[data-moss-discussion-note-edit]{flex:0 0 auto;min-height:24px;padding:0 8px;border-radius:6px;border:1px solid rgba(124,58,237,.32);background:rgba(124,58,237,.06);color:#5B21B6;font-family:inherit;font-size:11px;line-height:16px;font-weight:600;white-space:nowrap;cursor:pointer;box-sizing:border-box;transition:background-color 140ms ease,color 140ms ease,border-color 140ms ease}
[data-moss-discussion-note-edit]:hover:not(:disabled){background:rgba(124,58,237,.12);color:#4C1D95}
[data-moss-discussion-note-edit]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}
body[data-ds-dark-theme] [data-moss-discussion-note-edit]{color:#DDD6FE;border-color:rgba(167,139,250,.36);background:rgba(167,139,250,.12)}
body[data-ds-dark-theme] [data-moss-discussion-note-edit]:hover:not(:disabled){background:rgba(167,139,250,.20);color:#F5F3FF}
body[data-ds-dark-theme] [data-moss-discussion-note-edit]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-note-edit]:disabled{opacity:.55;cursor:default}
[data-moss-discussion-collapsed-note-editing="true"]{flex-direction:column;align-items:stretch;width:100%}
[data-moss-discussion-collapsed-note-wrap]{display:flex;flex-direction:column;gap:4px;min-width:0}
[data-moss-discussion-collapsed-note-input]{display:block;width:100%;min-width:0;box-sizing:border-box;min-height:52px;resize:vertical;padding:6px 8px;border-radius:7px;border:1px solid rgba(124,58,237,.32);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-family:inherit;font-size:12px;line-height:18px}
[data-moss-discussion-collapsed-note-input]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px}
body[data-ds-dark-theme] [data-moss-discussion-collapsed-note-input]{border-color:rgba(167,139,250,.36)}
body[data-ds-dark-theme] [data-moss-discussion-collapsed-note-input]:focus-visible{outline-color:#A78BFA}
[data-moss-discussion-collapsed-note-input]:disabled{opacity:.55}
[data-moss-discussion-collapsed-note-error]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-state-error-primary,#dc2626)}
[data-moss-discussion-collapsed-note-actions]{display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap}
[data-moss-discussion-collapsed-note-save],[data-moss-discussion-collapsed-note-cancel]{flex:0 0 auto;min-height:24px;padding:0 10px;border-radius:6px;font-family:inherit;font-size:11px;line-height:16px;font-weight:600;cursor:pointer;box-sizing:border-box}
[data-moss-discussion-collapsed-note-save]{border:1px solid rgba(124,58,237,.5);background:rgba(124,58,237,.16);color:#5B21B6}
[data-moss-discussion-collapsed-note-cancel]{border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:transparent;color:inherit}
body[data-ds-dark-theme] [data-moss-discussion-collapsed-note-save]{color:#DDD6FE}
[data-moss-discussion-collapsed-note-save]:disabled,[data-moss-discussion-collapsed-note-cancel]:disabled{opacity:.55;cursor:default}
@keyframes moss-discussion-collapse-in{from{opacity:0;transform:translateY(-2px)}to{opacity:1;transform:translateY(0)}}
[data-moss-discussion-item-dirty]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#81858c);flex:1 1 auto;min-width:0}
[data-moss-discussion-item][data-moss-discussion-dirty="true"] [data-moss-discussion-item-dirty]{color:#7C3AED;font-weight:500}
body[data-ds-dark-theme] [data-moss-discussion-item][data-moss-discussion-dirty="true"] [data-moss-discussion-item-dirty]{color:#A78BFA}
[data-moss-discussion-draft-status]{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,#61666b);flex:0 0 auto;white-space:nowrap}
[data-moss-discussion-draft-status][data-moss-discussion-invalid-count]:not([data-moss-discussion-invalid-count="0"]){color:var(--dsw-alias-state-error-primary,#dc2626)}
[data-moss-discussion-submitted]{padding:8px 10px;border-radius:8px;border:1px solid rgba(124,58,237,.32);background:rgba(124,58,237,.07);color:#5B21B6;font-size:12px;line-height:18px;overflow-wrap:anywhere}
body[data-ds-dark-theme] [data-moss-discussion-submitted]{background:rgba(167,139,250,.12);color:#DDD6FE;border-color:rgba(167,139,250,.32)}
[data-moss-discussion-submit-error]{padding:8px 10px;border-radius:8px;border:1px solid var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 7%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px;line-height:18px;overflow-wrap:anywhere}
@media (max-width: 520px){
[data-moss-discussion-overlay]{inset:4px}
[data-moss-discussion-dialog]{border-radius:10px}
[data-moss-discussion-header]{padding:11px 12px}
[data-moss-discussion-title]{font-size:15px;line-height:22px}
[data-moss-discussion-body]{padding:11px 12px 12px;gap:10px}
[data-moss-discussion-item]{padding:10px;border-radius:9px}
[data-moss-discussion-item-title]{font-size:13.5px;line-height:19px}
[data-moss-discussion-footer]{padding:9px 12px calc(9px + env(safe-area-inset-bottom,0px));flex-wrap:wrap;gap:8px}
[data-moss-discussion-footer-hint]{flex:1 1 100%}
[data-moss-discussion-draft-status]{flex:1 1 100%;white-space:normal}
[data-moss-discussion-footer-close]{margin-left:auto}
[data-moss-discussion-option]{padding:6px 6px}
[data-moss-discussion-actions]{padding:8px}
[data-moss-discussion-action-hint]{flex:1 1 100%;margin-left:0;text-align:left}
[data-moss-discussion-item-toggle]{min-height:30px}
[data-moss-discussion-submit-all],[data-moss-discussion-action],[data-moss-discussion-footer-close],[data-moss-discussion-reorganize],[data-moss-discussion-reorganize-cancel],[data-moss-discussion-reorganize-confirm-button],[data-moss-discussion-retry],[data-moss-discussion-refresh],[data-moss-discussion-notify-retry]{min-height:32px}
[data-moss-discussion-reorganize-confirm]{align-items:flex-start}
}
@media (max-width: 359px){
[data-moss-discussion-dialog]{border-radius:8px}
[data-moss-discussion-overlay]{inset:3px}
[data-moss-discussion-header]{padding:10px 10px}
[data-moss-discussion-body]{padding:10px 10px 11px;gap:9px}
[data-moss-discussion-item]{padding:9px;gap:8px}
[data-moss-discussion-option-label]{font-size:12.5px;line-height:18px}
}
@media (prefers-reduced-motion: reduce){
[data-moss-discussion-entry],[data-moss-discussion-badge],[data-moss-discussion-submit-all],[data-moss-discussion-action],[data-moss-discussion-option],[data-moss-discussion-actions],[data-moss-discussion-action-hint],[data-moss-discussion-item-toggle],[data-moss-discussion-collapsed-summary]{transition:none!important;animation:none!important}
}
@media (forced-colors: active){
[data-moss-discussion-dialog],[data-moss-discussion-item],[data-moss-discussion-option]{border-color:CanvasText}
[data-moss-discussion-entry],[data-moss-discussion-submit-all],[data-moss-discussion-action]{forced-color-adjust:auto}
[data-moss-discussion-actions]{border-color:CanvasText;background:Canvas}
[data-moss-discussion-actions]::before{display:none}
[data-moss-discussion-action-hint],[data-moss-discussion-item-toggle]{color:CanvasText}
}
@media (max-width: 520px){
[data-moss-discussion-note-edit]{min-height:30px}
}
@media (prefers-reduced-motion: reduce){
[data-moss-discussion-note-edit]{transition:none!important;animation:none!important}
}
@media (forced-colors: active){
[data-moss-discussion-note-edit],body[data-ds-dark-theme] [data-moss-discussion-note-edit]{forced-color-adjust:auto;color:CanvasText;border-color:ButtonText}
}
`;

		const MOSS_SETTINGS_CSS = "[data-moss-settings-overlay]{inset:8px!important;border-radius:12px!important;border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;box-shadow:0 12px 32px rgba(0,0,0,.24),0 2px 8px rgba(0,0,0,.12)!important;overflow:hidden!important}\nbody[data-ds-dark-theme] [data-moss-settings-overlay]{border-color:rgba(255,255,255,.10);box-shadow:0 16px 40px rgba(0,0,0,.48),0 2px 8px rgba(0,0,0,.30)!important}\n[data-moss-settings-shell]{background:var(--dsw-alias-bg-layer-2,#fff)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important}\n[data-moss-settings-header]{padding:14px 18px!important;gap:10px!important;align-items:center!important;border-bottom:1px solid color-mix(in srgb,currentColor 9%,transparent)!important;background:var(--dsw-alias-bg-layer-2,#fff)!important}\n[data-moss-settings-title]{margin:0!important;font-size:16px!important;line-height:24px!important;font-weight:600!important;letter-spacing:.01em!important}\n[data-moss-settings-subtitle]{font-size:12px!important;line-height:18px!important;color:var(--dsw-alias-label-secondary,#61666b)!important}\n[data-moss-settings-close]{width:32px!important;height:32px!important;min-width:32px!important;padding:0!important;border:0!important;border-radius:8px!important;background:transparent!important;color:var(--dsw-alias-label-secondary,#61666b)!important;display:inline-flex!important;align-items:center!important;justify-content:center!important}\n[data-moss-settings-close]:hover:not(:disabled){background:color-mix(in srgb,currentColor 10%,transparent)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important}\n[data-moss-settings-close]:focus-visible{outline:2px solid #7C3AED!important;outline-offset:2px!important}\nbody[data-ds-dark-theme] [data-moss-settings-close]:focus-visible{outline-color:#A78BFA!important}\n[data-moss-settings-body]{padding:14px 18px 16px!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;overscroll-behavior:contain!important}\n[data-moss-settings-body] > div{max-width:960px!important;margin:0 auto!important;width:100%!important}\n[data-moss-config-root]{gap:14px!important;max-width:960px!important;font-size:13px!important}\n[data-moss-config-root] [data-moss-config-restart-note]{border:1px solid rgba(124,58,237,.22)!important;border-radius:9px!important;background:rgba(124,58,237,.05)!important;color:var(--dsw-alias-label-secondary,#61666b)!important;padding:8px 11px!important;font-size:12px!important;line-height:18px!important}\nbody[data-ds-dark-theme] [data-moss-config-root] [data-moss-config-restart-note]{border-color:rgba(167,139,250,.24)!important;background:rgba(167,139,250,.08)!important}\n[data-moss-config-group]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important;padding:14px!important;gap:10px!important;background:var(--dsw-alias-bg-base,#fff)!important;box-shadow:0 1px 2px rgba(0,0,0,.03)!important;min-width:0}\nbody[data-ds-dark-theme] [data-moss-config-group]{background:color-mix(in srgb,var(--dsw-alias-bg-base,#111) 70%,transparent)!important}\n[data-moss-config-group] > h3{font-size:14px!important;line-height:20px!important;font-weight:600!important;letter-spacing:.01em!important;margin:0!important;padding:0 0 8px!important;border-bottom:1px solid color-mix(in srgb,currentColor 8%,transparent)!important}[data-moss-config-group]{display:block!important}\n[data-moss-config-group] > summary{display:flex!important;align-items:center!important;gap:8px!important;cursor:pointer!important;list-style:none!important;outline:none!important;padding:0!important;margin:0!important}\n[data-moss-config-group] > summary::-webkit-details-marker{display:none!important}\n[data-moss-config-group] > summary::after{content:\"▾\";margin-left:auto;color:var(--dsw-alias-label-tertiary,#81858c);font-size:12px;line-height:1;transition:transform 140ms ease}\n[data-moss-config-group][open] > summary::after{transform:rotate(180deg)}\n[data-moss-config-group] > summary:focus-visible{outline:2px solid #7C3AED!important;outline-offset:3px;border-radius:6px}\nbody[data-ds-dark-theme] [data-moss-config-group] > summary:focus-visible{outline-color:#A78BFA!important}\n[data-moss-config-group][open] > summary{margin-bottom:10px!important}\n[data-moss-config-group] > summary > h3{border-bottom:0!important;padding:0!important;margin:0!important}\n[data-moss-config-group][open] > summary > h3{border-bottom:1px solid color-mix(in srgb,currentColor 8%,transparent)!important;padding-bottom:8px!important}\n[data-moss-config-group=\"cooperativeMode\"]{border-color:rgba(124,58,237,.28)!important;background:linear-gradient(180deg,rgba(124,58,237,.055),rgba(124,58,237,.015)),var(--dsw-alias-bg-base,#fff)!important}\nbody[data-ds-dark-theme] [data-moss-config-group=\"cooperativeMode\"]{border-color:rgba(167,139,250,.30)!important;background:linear-gradient(180deg,rgba(167,139,250,.10),rgba(139,92,246,.03)),color-mix(in srgb,var(--dsw-alias-bg-base,#111) 70%,transparent)!important}\n[data-moss-config-grid]{gap:12px 16px!important}\n[data-moss-config-item]{min-width:0!important;gap:5px!important}\n[data-moss-config-item] > [data-moss-config-state]{border-radius:999px!important;padding:0 7px!important;font-size:11px!important;line-height:17px!important}\n[data-moss-config-info]{opacity:.62;margin-left:2px!important}\n[data-moss-config-restore]{min-height:auto!important;padding:0 2px!important;border:0!important;background:transparent!important;color:#6D28D9!important;font-size:11px!important;text-decoration:none!important;font-weight:500!important}\n[data-moss-config-restore]:hover:not(:disabled){background:transparent!important;text-decoration:underline!important}\nbody[data-ds-dark-theme] [data-moss-config-restore]{color:#C4B5FD!important}\n[data-moss-config] input:not([type=\"checkbox\"]):not([type=\"radio\"]),[data-moss-config] select,[data-moss-config] textarea{box-sizing:border-box!important;border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;border-radius:7px!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;font-family:inherit!important;font-size:12.5px!important;line-height:18px!important;padding:6px 9px!important;min-height:30px!important;transition:border-color 140ms ease,box-shadow 140ms ease!important}\n[data-moss-config] textarea{min-height:72px!important;resize:vertical!important;line-height:19px!important}\n[data-moss-config] input:not([type=\"checkbox\"]):not([type=\"radio\"]):focus,[data-moss-config] select:focus,[data-moss-config] textarea:focus{outline:none!important;border-color:#7C3AED!important;box-shadow:0 0 0 3px rgba(124,58,237,.16)!important}\nbody[data-ds-dark-theme] [data-moss-config] input:not([type=\"checkbox\"]):not([type=\"radio\"]):focus,body[data-ds-dark-theme] [data-moss-config] select:focus,body[data-ds-dark-theme] [data-moss-config] textarea:focus{border-color:#A78BFA!important;box-shadow:0 0 0 3px rgba(167,139,250,.20)!important}\n[data-moss-config] input[readonly],[data-moss-config-readonly]{background:color-mix(in srgb,currentColor 3%,transparent)!important;color:var(--dsw-alias-label-secondary,#61666b)!important;border-color:color-mix(in srgb,currentColor 12%,transparent)!important;cursor:text!important}\n[data-moss-config] input[type=\"checkbox\"],[data-moss-rule-toggle]{accent-color:#7C3AED!important;width:15px!important;height:15px!important;margin:2px 0 0!important;flex:0 0 auto!important}\n[data-moss-config] button{min-height:30px!important;padding:0 10px!important;border-radius:7px!important;border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;color:var(--dsw-alias-label-primary,#1a1a2e)!important;font-family:inherit!important;font-size:12px!important;line-height:18px!important;font-weight:500!important;cursor:pointer!important;box-sizing:border-box!important;transition:background-color 140ms ease,color 140ms ease,border-color 140ms ease!important}\n[data-moss-config] button:hover:not(:disabled){background:color-mix(in srgb,currentColor 6%,var(--dsw-alias-bg-layer-2,#fff))!important}\n[data-moss-config] button:focus-visible{outline:2px solid #7C3AED!important;outline-offset:2px!important}\nbody[data-ds-dark-theme] [data-moss-config] button:focus-visible{outline-color:#A78BFA!important}\n[data-moss-config] button:disabled{opacity:.5!important;cursor:default!important}\n[data-moss-config-save]{background:#7C3AED!important;border-color:#7C3AED!important;color:#fff!important;font-weight:600!important}\n[data-moss-config-save]:hover:not(:disabled){background:#6D28D9!important;border-color:#6D28D9!important;color:#fff!important}\n[data-moss-config-sync]{border-color:rgba(124,58,237,.32)!important;color:#6D28D9!important;background:rgba(124,58,237,.05)!important}\nbody[data-ds-dark-theme] [data-moss-config-sync]{border-color:rgba(167,139,250,.34)!important;color:#DDD6FE!important;background:rgba(167,139,250,.10)!important}\n[data-moss-settings-footer]{padding:12px 18px calc(12px + env(safe-area-inset-bottom,0px))!important;gap:8px!important;border-top:1px solid color-mix(in srgb,currentColor 9%,transparent)!important;background:var(--dsw-alias-bg-layer-2,#fff)!important}\n[data-moss-settings-footer] > button{min-height:30px!important;padding:0 11px!important;border-radius:7px!important;font-size:12px!important;line-height:18px!important;font-weight:500!important}\n[data-moss-settings-footer] > label{font-size:12px!important;color:var(--dsw-alias-label-secondary,#61666b)!important}\n[data-moss-config-dirty]{position:sticky!important;top:0!important;z-index:4!important;border:1px solid rgba(124,58,237,.30)!important;border-radius:9px!important;padding:8px 11px!important;background:rgba(124,58,237,.07)!important;color:#5B21B6!important;font-size:12px!important;line-height:18px!important;box-shadow:0 2px 8px rgba(0,0,0,.05)!important}\nbody[data-ds-dark-theme] [data-moss-config-dirty]{border-color:rgba(167,139,250,.34)!important;background:rgba(167,139,250,.12)!important;color:#DDD6FE!important}\n[data-moss-config-error-summary]{border:1px solid var(--dsw-alias-state-error-primary,#dc2626)!important;border-left-width:3px!important;border-radius:9px!important;padding:10px 12px!important;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 5%,transparent)!important}\n[data-moss-config-group] [data-moss-config-error], [data-moss-config-group] [role=\"alert\"], [data-moss-config-group] > div[style*=\"danger\"]{font-size:12px!important;line-height:18px!important}\n[data-moss-config-group] input[style*=\"44px\"], [data-moss-config-group] button[style*=\"44px\"]{min-height:30px!important}\n[data-moss-config] [data-moss-config-empty-group]{padding:14px!important;border:1px dashed color-mix(in srgb,currentColor 14%,transparent)!important;border-radius:9px!important;text-align:center!important;color:var(--dsw-alias-label-secondary,#61666b)!important;font-size:12px!important}\n[data-moss-threshold-prefixed]{display:flex!important;align-items:center!important;gap:4px!important;min-height:30px!important;padding:0 0 0 8px!important;border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;border-radius:7px!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;box-sizing:border-box!important;min-width:0!important}\n[data-moss-threshold-prefixed]:focus-within{border-color:#7C3AED!important;box-shadow:0 0 0 3px rgba(124,58,237,.16)!important}\nbody[data-ds-dark-theme] [data-moss-threshold-prefixed]:focus-within{border-color:#A78BFA!important;box-shadow:0 0 0 3px rgba(167,139,250,.20)!important}\n[data-moss-threshold-prefixed] > [data-moss-threshold-prefix]{font-size:11px!important;line-height:18px!important;font-weight:600!important;color:var(--dsw-alias-label-secondary,#61666b)!important;flex:0 0 auto!important;user-select:none!important;width:64px!important;min-width:64px!important}\n[data-moss-config] [data-moss-threshold-prefixed] input{border:0!important;box-shadow:none!important;background:transparent!important;border-radius:0!important;padding:6px 8px 6px 2px!important;min-height:28px!important;height:28px!important;flex:1 1 auto!important;min-width:0!important;width:100%!important}\n[data-moss-config] [data-moss-threshold-prefixed] input:focus{box-shadow:none!important;border:0!important}\n[data-moss-rule-list]{gap:10px!important}\n[data-moss-rule-item]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important;padding:12px!important;background:var(--dsw-alias-bg-layer-2,#fff)!important;gap:8px!important;box-shadow:0 1px 2px rgba(0,0,0,.03)!important}\nbody[data-ds-dark-theme] [data-moss-rule-item]{background:color-mix(in srgb,var(--dsw-alias-bg-base,#111) 70%,transparent)!important}\n[data-moss-rule-item] label{align-items:flex-start!important;gap:10px!important}\n[data-moss-rule-item] [data-moss-rule-meta]{font-size:11px!important;line-height:17px!important;color:var(--dsw-alias-label-tertiary,#81858c)!important;font-family:ui-monospace,SFMono-Regular,Menlo,monospace!important}\n[data-moss-rule-spec]{margin-top:4px!important;padding:8px 10px!important;border-radius:8px!important;background:color-mix(in srgb,currentColor 4%,transparent)!important;font-size:12px!important;line-height:18px!important}\n[data-moss-rule-action-list]{margin-left:0!important;padding-top:4px!important;padding-left:25px!important}\n[data-moss-rule-action-row]{font-size:12px!important;line-height:18px!important}\n[data-moss-rule-action-content]{font-weight:400!important;color:var(--dsw-alias-label-secondary,#61666b)!important;white-space:pre-wrap!important;overflow-wrap:anywhere!important}\n[data-moss-config] button[data-moss-rule-action-edit]{min-height:auto!important;height:auto!important;padding:0 3px!important;margin-left:4px!important;border:0!important;border-radius:4px!important;background:transparent!important;color:#6D28D9!important;font-family:inherit!important;font-size:12px!important;line-height:18px!important;font-weight:500!important;cursor:pointer!important;text-decoration:none!important;opacity:0;transition:opacity 120ms ease,background-color 120ms ease!important;vertical-align:baseline!important}\n[data-moss-rule-item]:hover [data-moss-rule-action-edit],[data-moss-rule-item]:focus-within [data-moss-rule-action-edit],[data-moss-rule-action-edit][aria-expanded=\"true\"],[data-moss-rule-action-edit]:focus-visible{opacity:1}\n[data-moss-config] button[data-moss-rule-action-edit]:hover:not(:disabled){background:rgba(124,58,237,.10)!important;color:#5B21B6!important;text-decoration:underline!important}\nbody[data-ds-dark-theme] [data-moss-config] button[data-moss-rule-action-edit]{color:#C4B5FD!important}\nbody[data-ds-dark-theme] [data-moss-config] button[data-moss-rule-action-edit]:hover:not(:disabled){background:rgba(167,139,250,.14)!important;color:#DDD6FE!important}\nbody[data-ds-dark-theme] [data-moss-rule-action-content]{color:var(--dsw-alias-label-secondary,#a8abb2)!important}\n@media (hover:none){[data-moss-rule-action-edit]{opacity:1}}\n[data-moss-rule-prompt]{margin-left:0!important;padding:10px!important;border-radius:8px!important;border:1px solid rgba(124,58,237,.24)!important;background:rgba(124,58,237,.04)!important;gap:7px!important}\nbody[data-ds-dark-theme] [data-moss-rule-prompt]{border-color:rgba(167,139,250,.26)!important;background:rgba(167,139,250,.07)!important}\n[data-moss-config-effective-details]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important;padding:10px 14px!important;background:transparent!important}\n[data-moss-config-effective-details] > summary{font-size:13px!important;font-weight:600!important;line-height:20px!important}\n[data-moss-config-effective]{gap:6px!important}\n[data-moss-config-effective] > div{padding:4px 0!important;border-bottom:1px dashed color-mix(in srgb,currentColor 8%,transparent)!important;font-size:12px!important;line-height:18px!important}\n[data-moss-config-effective] > div:last-child{border-bottom:0!important}\n[data-moss-config-sync-result]{border:1px solid color-mix(in srgb,currentColor 11%,transparent)!important;border-radius:10px!important;padding:12px!important;gap:6px!important}\n[data-moss-config-restart], [data-moss-config-sync-unavailable]{font-size:11.5px!important;line-height:17px!important;color:var(--dsw-alias-label-secondary,#61666b)!important}\n@media (max-width: 640px){[data-moss-settings-overlay]{inset:4px!important;border-radius:10px!important}[data-moss-settings-header]{padding:12px 14px!important}[data-moss-settings-body]{padding:12px 14px 14px!important}[data-moss-settings-footer]{padding:10px 14px calc(10px + env(safe-area-inset-bottom,0px))!important}[data-moss-config-grid]{grid-template-columns:minmax(0,1fr)!important}}\n@media (prefers-reduced-motion: reduce){[data-moss-settings-overlay] *{transition:none!important;animation:none!important}}\n@media (forced-colors: active){[data-moss-settings-overlay],[data-moss-config-group],[data-moss-rule-item]{border-color:CanvasText!important}}";

		const MOSS_H5_CSS = "[data-moss-row-suffix] [data-moss-row-executor]{font-size:11px!important;}@media (max-width:359px){[data-moss-row-suffix] [data-moss-row-executor]{font-size:10px!important;}}[data-moss-row-archived][data-moss-archived-font=\"10\"]{font-size:10px!important;}[data-moss-row-archived][data-moss-archived-font=\"11\"]{font-size:11px!important;}";

		const MOSS_GUIDE_ENTRY_CSS = ".moss-guide-entry{display:flex;gap:14px;align-items:center;box-sizing:border-box;width:380px;max-width:100%;min-height:56px;padding:14px 20px;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;background:var(--dsw-alias-bg-layer-1);border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsl-guide-entry-radius,var(--dsw-radius-xl,16px));cursor:pointer}@media (hover:hover){.moss-guide-entry:hover{background:var(--dsw-alias-interactive-bg-hover)}}.moss-guide-entry-icon{display:flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;color:var(--dsw-alias-label-secondary)}.moss-guide-entry-text{display:flex;flex:1;flex-direction:column;gap:3px;min-width:0}.moss-guide-entry-title{overflow:hidden;font-size:14px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}.moss-guide-entry-description{overflow:hidden;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.4;white-space:nowrap;text-overflow:ellipsis}[data-sidebar-right-guide]>div:has(>[data-moss-guide-hidden]){display:none}";

		const MOSS_MIGRATION_CSS = ".moss-migration-notice{position:absolute;top:0;left:0;right:0;bottom:auto;z-index:30;align-content:center;margin:0;box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;padding:12px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-panel,var(--dsw-radius-xl,16px));background:var(--dsw-specific-input-major,var(--dsw-alias-bg-layer-2));box-shadow:var(--dsw-elevation-soft,none);color:var(--dsw-alias-label-primary);text-align:left;overflow:auto}.moss-migration-notice .moss-migration-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;color:var(--dsw-alias-label-secondary)}.moss-migration-notice .moss-migration-copy{flex:1 1 260px;min-width:0;display:flex;flex-direction:column;gap:2px}.moss-migration-notice .moss-migration-title{color:var(--dsw-alias-label-primary);font-size:13px;line-height:19px;font-weight:500;overflow-wrap:anywhere}.moss-migration-notice .moss-migration-hint{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-weight:400;overflow-wrap:anywhere}.moss-migration-notice .moss-migration-actions{flex:none;display:inline-flex;align-items:center;gap:8px;margin-left:auto}.moss-migration-notice .moss-migration-primary{flex:none;height:28px;padding:0 12px;border:0;border-radius:999px;background:#7c3aed;color:#fff;font:inherit;font-size:12px;line-height:28px;font-weight:500;cursor:pointer;transition:background-color 120ms ease}@media (hover:hover){.moss-migration-notice .moss-migration-primary:hover:not(:disabled){background:#6d28d9}}.moss-migration-notice .moss-migration-primary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-label-secondary));outline-offset:2px}.moss-migration-notice .moss-migration-primary:disabled{opacity:.55;cursor:default}.moss-migration-notice .moss-migration-ghost{flex:none;height:28px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#d9d9d9);border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:28px;font-weight:400;cursor:pointer;transition:background-color 120ms ease,color 120ms ease}@media (hover:hover){.moss-migration-notice .moss-migration-ghost:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}}.moss-migration-notice .moss-migration-ghost:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-label-secondary));outline-offset:2px}.moss-migration-notice .moss-migration-ghost:disabled{opacity:.55;cursor:default}@media (prefers-reduced-motion: no-preference){.moss-migration-notice{animation:moss-migration-in 180ms ease-out}}@keyframes moss-migration-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:translateY(0)}}@media (max-width:560px){.moss-migration-notice{align-items:flex-start;padding:10px 12px}.moss-migration-notice .moss-migration-copy{flex:1 1 calc(100% - 28px)}.moss-migration-notice .moss-migration-actions{flex:1 1 100%;justify-content:flex-end;margin-left:0}}.moss-migration-notice.moss-claim-panel{position:static;top:auto;left:auto;right:auto;bottom:auto;z-index:auto;flex:none;margin:12px;align-content:normal;align-items:center;flex-wrap:nowrap;box-shadow:none}";

		/** 面板挂载期间让 html/body/根节点成为确定高度的 overflow:hidden 链；
		 *  只在页面里出现任务面板时生效，避免影响未打开面板的页面。 */
		function ensureLayoutStyles() {
			if (typeof document === "undefined" || !document.head) return;
			// 焦点环一律取 `--dsw-alias-label-secondary`：border 全系是 4%–16% 的透明黑/白，当环等于看不见（明 1.16 / 暗 1.16）。
			const css = "html:has([data-moss-tasks-root]),body:has([data-moss-tasks-root]),#root:has([data-moss-tasks-root]){height:100%;min-height:0;overflow:hidden}.moss-tree-toggle:hover{background:rgba(127,127,127,.14)}[data-moss-panel] button:focus:not(:focus-visible){outline:none!important}[data-moss-panel] button:focus-visible,[data-moss-panel] [role=menuitem]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:2px}[data-moss-panel] [data-moss-menu-trigger]{opacity:0;transition:opacity 120ms}[data-moss-panel] [data-moss-task-row]:hover [data-moss-menu-trigger],[data-moss-panel] [data-moss-menu-trigger]:focus-visible,[data-moss-panel] [data-moss-menu-trigger][data-moss-open=true]{opacity:1}"
				+ "@keyframes moss-drawer-in{from{opacity:0;transform:translate3d(14px,0,0)}to{opacity:1;transform:translate3d(0,0,0)}}"
				+ "[data-moss-panel] .moss-row-title{cursor:default}" + "[data-moss-panel] [data-moss-row-title-text][role=button]:hover{text-decoration:underline;text-underline-offset:2px}"
				// 只读字段（m0.75.10）：外观已不像输入框，但 readOnly 仍可 Tab 聚焦，焦点必须看得见（WCAG 2.4.7）。
				// 鼠标点进来（:not(:focus-visible)）不出环，键盘 Tab 才出。
				+ "[data-moss-config-readonly]:focus:not(:focus-visible){outline:none}"
				+ "[data-moss-config-readonly]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:1px}"
				+ "[data-moss-viewer-close]{border:none;background:transparent;border-radius:10px}"
				+ "[data-moss-viewer-close]:hover{background:rgba(127,127,127,.10)!important}"
				+ "[data-moss-viewer-close]:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:2px}"
				+ "[data-moss-team-model-trigger]{border:none;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px}"
				+ "[data-moss-team-model-trigger]:focus-visible,[data-moss-team-model-dialog] button:focus-visible,[data-moss-team-model-dialog] select:focus-visible{outline:2px solid var(--dsw-alias-label-secondary);outline-offset:2px}"
				+ "@media (prefers-reduced-motion: reduce){.moss-drawer-card{animation:none!important;transform:none!important}}"
				+ MOSS_TEAM_TRIGGER_HOVER_CSS
				+ MOSS_H5_CSS
				+ MOSS_LIST_TOOLBAR_CSS
				+ MOSS_COOPERATIVE_CSS
				+ MOSS_COOPERATIVE_FEEDBACK_CSS
				+ MOSS_ROW_TITLE_CSS
				+ MOSS_RESET_CSS
				+ MOSS_ATTACHMENT_TAGS_CSS
				+ MOSS_ATTACHMENT_MARKDOWN_CSS
				+ MOSS_EVENTS_FILTER_CSS
				+ MOSS_SESSION_ICON_CSS
				+ MOSS_TEAM_WORDMARK_CSS
				+ MOSS_DISCUSSION_CSS
				+ MOSS_COMMANDER_CSS
				+ MOSS_ACTIVITY_FILTER_CSS
				+ MOSS_GLYPH_CSS
				+ MAILBOX_MARK_CSS
				+ MOSS_GUIDE_ENTRY_CSS
				+ MOSS_SETTINGS_CSS
				+ MOSS_MIGRATION_CSS;
			const existing = typeof document.getElementById === "function" ? document.getElementById("moss-tasks-layout") : null;
			if (existing) {
				if (existing.textContent !== css) existing.textContent = css;
				return;
			}
			if (typeof document.createElement !== "function") return;
			const style = document.createElement("style");
			style.id = "moss-tasks-layout";
			style.textContent = css;
			document.head.appendChild(style);
		}

		const CONFIG_ENDPOINT = "/moss-team/config";
		const SETTINGS_SECTION_ID = "moss-team";
		const SETTINGS_SECTION_ORDER = 25;
		const SETTINGS_SECTION_LABEL = "MOSS 团队";

		/** 主视图当前会话 id（m35.1.3）：设置页拿不到会话 prop，只能问宿主 `sessions` 服务。
		 *  DSH 的会话行用 `retainedBy.mainView > 0` 标「正显示在主视图」（与 ui-workspace 的判据同源），
		 *  它就是用户眼里「当前这个面板」的会话。
		 *  取不到（无会话 / 服务不可用 / 全局面板）返回 null —— 调用方回退默认工作区，不编一个 id。 */
		function currentPanelSessionIdOf(ctx) {
			try {
				const sessions = ctx && typeof ctx.get === "function" ? ctx.get("sessions") : null;
				const snapshot = sessions && typeof sessions.list?.getSnapshot === "function" ? sessions.list.getSnapshot() : null;
				const rows = snapshot && snapshot.byId && typeof snapshot.byId === "object" ? Object.values(snapshot.byId) : [];
				const hit = rows.find((row) => (row?.retainedBy?.mainView ?? 0) > 0);
				const id = typeof hit?.id === "string" ? hit.id.trim() : "";
				return id ? id : null;
			} catch {
				return null;
			}
		}

		function configValueAt(source, dotted) {
			const value = String(dotted).split(".").reduce((cursor, key) => (cursor && typeof cursor === "object" ? cursor[key] : undefined), source);
			return value === undefined || value === null ? "" : value;
		}

		/** 草稿＝「当前生效值」：配置里没有的字段直接填上该字段的内建默认值，
		 *  `inherited` 记下「这条是从内建默认填进来的」，界面据此提示保存后即固定。
		 *  m0.75.18：`allowEmpty` 字段（巡检标题后缀）与约束正文、角色拦截文案也照样预填 ——
		 *  空串的语义（保存为 "" / 回落到内置）保留在**用户手动清空**那条路上，不再「一上来就显示空」。 */
		function configDraftOf(view) {
			const config = view?.config ?? {};
			const workflow = config.workflow ?? {};
			const inherited = {};
			const texts = {};
			for (const field of view?.editable?.texts ?? []) {
				const value = String(configValueAt(workflow, field.key) ?? "");
				if (value) { texts[field.key] = value; continue; }
				const fallback = typeof field.default === "string" ? field.default : "";
				texts[field.key] = fallback;
				if (fallback) inherited[`texts.${field.key}`] = true;
			}
			const numbers = {};
			for (const field of view?.editable?.numbers ?? []) {
				const value = configValueAt(workflow, field.key);
				if (value !== "") { numbers[field.key] = String(value); continue; }
				const fallback = typeof field.default === "number" ? field.default : null;
				numbers[field.key] = fallback === null ? "" : String(fallback);
				if (fallback !== null) inherited[`numbers.${field.key}`] = true;
			}
			const bools = {};
			for (const field of view?.editable?.bools ?? []) {
				const value = configValueAt(workflow, field.key);
				const fallback = typeof field.default === "boolean" ? field.default : field.key === "patrol.enabled";
				bools[field.key] = value === "" ? fallback : value === true;
				if (value === "") inherited[`bools.${field.key}`] = true;
			}
			const constraintTexts = {};
			for (const [role, list] of Object.entries(view?.checks ?? {})) {
				for (const entry of list) {
					const key = `${role}/${entry.id}`;
					const saved = typeof entry.message === "string" ? entry.message : "";
					// 基线优先 `baselineMessage`（去掉用户配置后的生效正文），其次内建正文。
					const fallback = typeof entry.baselineMessage === "string" ? entry.baselineMessage
						: typeof entry.defaultMessage === "string" ? entry.defaultMessage : "";
					constraintTexts[key] = { message: saved || fallback };
					if (!saved && fallback) inherited[`constraintTexts.${key}`] = true;
					if (!entry.title) entry.title = entry.id;
				}
			}
			const roleList = view?.roles ?? Object.keys(view?.checks ?? {});
			const blacklistDefault = typeof view?.editable?.toolBlacklistMessages?.default === "string" ? view.editable.toolBlacklistMessages.default : "";
			const toolBlacklistMessages = {};
			for (const [role, text] of Object.entries(workflow.toolBlacklistMessages ?? {})) toolBlacklistMessages[role] = String(text ?? "");
			for (const role of roleList) {
				if (String(toolBlacklistMessages[role] ?? "").trim()) continue;
				toolBlacklistMessages[role] = blacklistDefault;
				if (blacklistDefault) inherited[`toolBlacklistMessages.${role}`] = true;
			}
			return {
				// m35.1.3：工作区不是配置项，草稿里不再有它 —— 只剩团队目录（相对当前会话工作区）。
				// 空值＝「按工作区探测预选」，不是某个可以填死的默认值：填死会废掉探测，所以这里不留默认。
				teamDir: typeof config.teamDir === "string" ? config.teamDir : "",
				overwrite: false,
				inherited,
				texts,
				numbers,
				bools,
				constraintTexts,
				toolBlacklistMessages,
				attachmentTagLibrary: attachmentTagLibraryMetaOf(view).custom,
			};
		}

		/** 空值的三种口径（m0.63.442），各写各的，别混成一句「留空＝用内建默认」：
		 *  - `teamDir`：空＝按工作区探测预选目录，填死会废掉探测；
		 *  - `allowEmpty` 字段（巡检标题后缀、约束正文、角色拦截文案）：空串本身有语义，原样写进配置；
		 *  - 其余文案与阈值：表单里已填当前生效值，清空是非法状态（`configFieldErrorOf` 拦下并把内建默认值给回去）。 */
		const TEAM_DIR_EMPTY_PLACEHOLDER = "留空＝按工作区探测预选";
		const ALLOW_EMPTY_NOTE = "允许留空；留空会以空串写进配置";
		const OVERRIDE_EMPTY_NOTE = "留空＝不写覆盖值（按内置文案运行）";
		const INHERITED_NOTE = "当前按内建默认运行；保存时不写进配置，插件升级改内建默认时会跟随";
		const ENV_INHERITED_NOTE = "当前跟随环境配置；保存时不写进配置，改真源（profile.cordis.patch.yml）并 env-sync 后跟随";
		/** 字段的内建默认值转成展示文本：布尔给「开 / 关」，数值与文本原样，没有默认值给 null。 */
		function defaultTextOf(field) {
			const value = field?.default;
			if (typeof value === "boolean") return value ? "开" : "关";
			if (typeof value === "number") return String(value);
			if (typeof value === "string" && value.trim()) return value;
			return null;
		}
		/** 字段基线的称呼：`defaultSource === "env"` 的那份值是「环境配置」算出来的（装配链去掉用户配置后的生效值），
		 *  不是插件内建常量 —— 两者跟随的对象不同（env-sync / 插件升级），混着叫会让用户以为改插件版本就能变。 */
		function baselineLabelOf(field) {
			return field?.defaultSource === "env" ? "环境配置" : "内建默认";
		}
		/** ⓘ 的说明：含义 + 基线值（带来源称呼）。两样都没有就不画图标。 */
		function fieldDescriptionOf(field) {
			const parts = [];
			if (typeof field?.description === "string" && field.description.trim()) parts.push(field.description.trim());
			const fallback = defaultTextOf(field);
			if (fallback !== null) parts.push(`${baselineLabelOf(field)}：${fallback}`);
			return parts.length ? parts.join("｜") : null;
		}

		/** 就地校验：范围 / 超长 / 空值。空值只在 `allowEmpty` 字段上合法；
		 *  其余字段的空是非法状态（保存会把它固化成空，语义已经不存在），提示直接给「填回什么」。 */
		function configFieldErrorOf(field, raw) {
			const emptyMessage = () => (field.fallbackText ? `不能留空；该字段${baselineLabelOf(field)}是 ${field.fallbackText}，需要恢复请填回 ${field.fallbackText}` : "不能留空");
			if (field.kind === "number") {
				if (String(raw ?? "").trim() === "") return field.allowEmpty === true ? null : emptyMessage();
				const value = Number(raw);
				if (!Number.isInteger(value)) return "必须是整数";
				if (field.min !== undefined && value < field.min) return `不能小于 ${field.min}`;
				if (field.max !== undefined && value > field.max) return `不能大于 ${field.max}`;
				return null;
			}
			if (field.kind === "text") {
				const text = String(raw ?? "");
				if (!text.trim() && field.allowEmpty !== true) return emptyMessage();
				if ([...text].length > (field.max ?? 2000)) return `不能超过 ${field.max ?? 2000} 码点`;
				return null;
			}
			return null;
		}

		/** 「改了不等于生效」这一条常驻在设置页顶部，保存后再由 `configRestartHintOf` 复述一次；两处同一句，别各写一份。 */
		const CONFIG_RESTART_NOTE = "协同模式 TTL 与附件标签库保存后立即生效，无需重启 DSH。";

		/** 自适应高度文本框的上限（px）：超过后内部滚动，避免一个长文案字段把整页顶开。 */
		const CONFIG_TEXTAREA_MAX_HEIGHT = 220;
		/** 长文本字段用 textarea：值变化后按 scrollHeight 长高，封顶 CONFIG_TEXTAREA_MAX_HEIGHT。
		 *  独立组件是为了能调 hook —— 字段渲染函数写在父组件体内，直接 useRef 会破坏 hook 顺序。 */
		function ConfigTextarea({ textareaProps, extraStyle, onChange }) {
			const ref = React.useRef(null);
			const value = textareaProps.value;
			React.useEffect(() => {
				const el = ref.current;
				if (!el) return;
				el.style.height = "auto";
				el.style.height = `${Math.min(el.scrollHeight + 2, CONFIG_TEXTAREA_MAX_HEIGHT)}px`;
			}, [value]);
			return h("textarea", {
				...textareaProps,
				ref,
				rows: 2,
				style: {
					...styles.configInput,
					...(extraStyle ?? {}),
					lineHeight: LINE_HEIGHT.packed,
					resize: "vertical",
					overflowY: "auto",
					maxHeight: `${CONFIG_TEXTAREA_MAX_HEIGHT}px`,
				},
				onChange,
			});
		}

		/** 字段的 DOM id：键里有 `.` `/` 这类字符，直接当 id / 锚点会把选择器语法搅乱。 */
		function configFieldIdOf(key) {
			return `moss-config-field-${String(key ?? "").replace(/[^A-Za-z0-9_-]+/g, "-")}`;
		}

		/** 输入框的 DOM 属性：取值范围以 `min` / `max` / `step` 落到原生 `<input>` 上（`configFormGroupsOf` 已从服务端字段把它们带到 item）；
		 *  只读用 `readOnly` 而不是 `disabled` —— 值要可选、可复制，样式据此换成「只读外观」（`styles.configInputReadonly`）；
		 *  有错时挂 `aria-invalid` + `aria-describedby`，指向同一项的就地提示。 */
		function configInputPropsOf(item) {
			const props = { id: configFieldIdOf(item.key), "data-moss-config-field": item.key };
			if (item.kind === "bool") {
				// 复选框没有「只读」语义（readOnly 拦不住勾选），只读态只能置灰
				if (item.readonly === true) props.disabled = true;
				return { ...props, type: "checkbox", checked: item.value === true };
			}
			Object.assign(props, { type: item.kind === "number" ? "number" : "text", value: String(item.value ?? ""), placeholder: item.placeholder || undefined });
			if (item.readonly === true) {
				props.readOnly = true;
				props["data-moss-config-readonly"] = "true";
			}
			if (item.kind === "number") {
				if (item.min !== undefined && item.min !== null) props.min = item.min;
				if (item.max !== undefined && item.max !== null) props.max = item.max;
				props.step = item.step ?? 1;
			}
			if (item.error) {
				props["aria-invalid"] = "true";
				props["aria-describedby"] = `${configFieldIdOf(item.key)}-error`;
			}
			return props;
		}

		/** 校验失败时焦点落到第一个出错字段（表单顺序＝`errors` 的顺序）。 */
		function configFirstErrorKeyOf(form) {
			return form?.errors?.length ? form.errors[0].key : null;
		}

		/** 拿到焦点失败不算保存失败（元素可能已卸载 / 宿主禁了焦点），静默放过。 */
		function focusConfigField(key) {
			if (!key || typeof document === "undefined" || typeof document.getElementById !== "function") return false;
			const target = document.getElementById(configFieldIdOf(key));
			if (!target || typeof target.focus !== "function") return false;
			try { target.focus(); } catch { return false; }
			return true;
		}

		/** 从顶部错误摘要跳到出错的那一项（m0.75.4）：先滚到视野中央，再聚焦。
		 *  滚动用 `scrollIntoView({ block: "center" })` 且**能力可选** —— 测试桩与个别宿主没有它，
		 *  缺了只跳过滚动，不当失败：跳转的目的是「让人看见」，两项能力缺一项不该反过来打断操作。
		 *  聚焦复用 `focusConfigField`（同一句「宿主禁焦点就放过」），因此与「保存失败自动聚焦第一项」是同一条路。 */
		function jumpToConfigField(key) {
			if (!key || typeof document === "undefined" || typeof document.getElementById !== "function") return false;
			const target = document.getElementById(configFieldIdOf(key));
			if (!target) return false;
			if (typeof target.scrollIntoView === "function") {
				try { target.scrollIntoView({ block: "center", inline: "nearest" }); } catch { /* 滚动失败不影响聚焦 */ }
			}
			return focusConfigField(key);
		}

		/** 摘要里的一条（m0.75.4）：`<button>` 而不是在 `<div>` 上挂 onClick —— 键盘用户能 Tab 到、回车 / 空格能触发，
		 *  读屏也知道「这是个能按的东西」；可见文本原样用 `entry.message`（`configFormGroupsOf` 已拼好带标签前缀的整句），
		 *  所以单条错误时仍是一句完整的话，不会碎成「标签」「原因」两截。 */
		function configErrorJumpOf(entry) {
			const key = String(entry?.key ?? "");
			return h("button", {
				key,
				type: "button",
				"data-moss-config-error-item": key,
				"data-moss-config-error-jump": key,
				title: `跳到这一项：${key}`,
				style: styles.configErrorLink,
				onClick: () => jumpToConfigField(key),
			}, entry?.message ?? "");
		}

		/** 配置层的名字（m0.76.4）：生效值到底是谁写的 —— 用户在界面上改不动时，第一件事是问「为什么不生效」。 */
		const CONFIG_LAYER_TEXT = Object.freeze({ workspace: "本区", global: "全局", builtin: "内建默认" });
		function configLayerTextOf(layers) {
			const of = (key) => CONFIG_LAYER_TEXT[layers?.[key]] ?? CONFIG_LAYER_TEXT.builtin;
			return `目标 ${of("target")} · 父容器 ${of("parentId")} · 容器标题 ${of("containerTitle")}`;
		}

		/** `report_bug` 的落点读数（只读，m0.63.429）：设置页要能看见实际落到哪、为什么。
		 *  配了 `bugReport.target` 时落点不在本板：只显示「上报到 <target>（<目标板路径>）」与目标容器，
		 *  本板的 parentId / 容器标题那一套不再列（列了会让人以为还在本板里找容器）。 */
		function configBugReportItemsOf(bug) {
			if (!bug || typeof bug !== "object" || Array.isArray(bug)) return [];
			const targetName = typeof bug.target === "string" && bug.target ? bug.target : null;
			const allowRoot = bug.allowRootFallback === true;
			const sourceText = {
				config: "配置 parentId 命中",
				title: "按标题复用已有容器",
				root: allowRoot ? "根级新建（已开 allowRootFallback）" : "无可用落点（上报会被拒：bug-home-missing）",
				target: targetName ? `跨板：上报到 ${targetName}` : "跨板汇总",
				unknown: "无法核对",
			}[bug.source] ?? String(bug.source ?? "");
			const items = targetName
				? [
					{ key: "bugReport.target", label: "跨板汇总目标", kind: "text", readonly: true, value: `上报到 ${targetName}（${String(bug.targetBoardPath ?? bug.boardPath ?? "目标板路径未知")}）`, note: bug.containerId ? `目标容器：${bug.containerId}${bug.containerTitle ? `「${bug.containerTitle}」` : ""}` : "目标容器待核对" },
					{ key: "bugReport.targetParentId", label: "目标落点容器 id", kind: "text", readonly: true, value: String(bug.targetParentId ?? "（没配）") },
					{ key: "bugReport.source", label: "解析来源", kind: "text", readonly: true, value: sourceText, note: "跨板写入不建容器：目标容器必须已存在" },
				]
				: [
					{ key: "bugReport.parentId", label: bug.configured === true ? "父容器 id（配置值）" : "父容器 id（未配置）", kind: "text", readonly: true, value: String(bug.parentId ?? "（没配）") },
					{ key: "bugReport.containerTitle", label: "容器标题", kind: "text", readonly: true, value: String(bug.containerTitle ?? "") },
					{ key: "bugReport.source", label: "解析来源", kind: "text", readonly: true, value: sourceText, note: bug.containerId ? `当前容器：${bug.containerId}` : allowRoot ? "首次上报会在根级新建" : "没有可用落点：上报会被拒，不在根级新建" },
					{ key: "bugReport.allowRootFallback", label: "允许根级新建", kind: "text", readonly: true, value: allowRoot ? "是" : "否（默认）", note: "bugReport.allowRootFallback；关着时没有可用落点会以 bug-home-missing 拒绝，不在根级新建容器" },
				];
			// 生效值来自哪一层：本区（工作区 workflow 文件）> 全局（config.json 的 workflow）> 内建默认。
			items.push({
				key: "bugReport.layers",
				label: "生效来源",
				kind: "text",
				readonly: true,
				value: configLayerTextOf(bug.layers),
				note: "本区 > 全局 > 内建默认；本区把某一项写成空串＝显式清掉，不回落全局",
			});
			const issues = bug.issues;
			if (issues && issues.enabled === false) {
				items.push({
					key: "bugReport.issuesEnabled",
					label: "跨板上报",
					kind: "text",
					readonly: true,
					value: issues.vetoed ? "已关闭（全局否决：工作区写 enabled=true 也无效）" : `已关闭（${CONFIG_LAYER_TEXT[issues.enabledSource] ?? "内建默认"}配置）`,
					note: "issues.enabled=false 时 report_issue 与 report_bug 的跨板分支一律被拒",
				});
			}
			const problems = Array.isArray(bug.problems) ? bug.problems.filter(Boolean) : [];
			if (problems.length) items.push({ key: "bugReport.problems", label: "提示", kind: "text", readonly: true, value: problems.join("；") });
			return items;
		}

		/** 草稿里这一条是从内建默认填进来的：保存后即固定，升级不再跟随。 */
		function inheritedNoteOf(draft, key, source) {
			if (draft?.inherited?.[key] !== true) return null;
			return source === "env" ? ENV_INHERITED_NOTE : INHERITED_NOTE;
		}

		/** 约束正文 / 拦截文案的说明（m0.75.18）：预填之后「空」只可能来自用户手动清空，
		 *  所以三态分开说 —— 与内置默认一致给确认、改过不再提示、清空说明「不写覆盖值」。 */
		function constraintNoteOf(now, fallback) {
			const text = String(now ?? "").trim();
			if (!text) return OVERRIDE_EMPTY_NOTE;
			const base = String(fallback ?? "").trim();
			if (!base || text === base) return "当前与内置默认一致（改过才会以覆盖值写入配置）";
			return null;
		}

		/** 已保存的 teamDir 不能靠「清空」删掉：服务端只认非空字符串，patch 不带该键就等于不改。
		 *  这一档不拦保存，但要说清清空会落空，免得用户以为已经回到按工作区探测。 */
		function teamDirClearNoteOf(view, draft) {
			const saved = String(view?.config?.teamDir ?? "").trim();
			const now = String(draft?.teamDir ?? "").trim();
			return saved && !now ? `；已保存的目录不能靠清空删除（服务端只接受非空目录），保存后仍按此目录运行` : "";
		}

		/** 配置字段的三态（m0.75.3）：值从哪来、存没存。
		 *  三个基准 —— 草稿（表单里现在的值）、已保存（`configDraftOf(view)` 重算一份）、基线（配置清空后重算，见 `configBuiltinDraftOf`）；
		 *  判定顺序脏值优先：草稿 ≠ 已保存 → 未保存；否则草稿 = 基线 → 基线那一态；否则 → 已改。
		 *  基线那一态按字段的 `defaultSource` 分两种文案：`builtin`（插件内建常量，随插件升级变）与 `env`（装配链去掉用户配置后的
		 *  生效值，随真源 + env-sync 变）。两者跟随的对象不同，混着叫「内建默认」会让用户以为改插件版本就能变。
		 *  不只靠颜色区分：各有独立文案（内建默认 / 环境默认 / 已改 / 未保存）与 `data-moss-config-state` 锚点，色觉障碍下仍可分。
		 *  形态：描边 chip（透明底 + 色相既当字又当边），不铺浅底色 —— 浅底在暗色下是一块 15–17:1 的亮斑，
		 *  压暗到能「融入」就丢了徽标的边界，所以底色干脆不要，边界由 3:1 的描边承担。
		 *  字/边取「色相往 `label-primary` 混 70%」：同一行声明随主题变（明色往黑、暗色往白），
		 *  实测 白底 7.84–8.29 · 暗底 5.83–6.08（门槛 4.5），色相 211° / 205° / 175° / 28°，与待验收紫（271°）都不撞。 */
		const chipInk = (hue) => `color-mix(in srgb, ${hue} 70%, var(--dsw-alias-label-primary, #1a1a2e))`;
		const CONFIG_FIELD_STATES = Object.freeze({
			builtin: Object.freeze({ label: "内建默认", title: "与内建默认一致", tone: Object.freeze({ fg: chipInk("#5f6b79"), bg: "transparent" }) }),
			env: Object.freeze({ label: "环境默认", title: "与环境配置一致；保存时不写进配置，改真源并 env-sync 后跟随", tone: Object.freeze({ fg: chipInk("#1d6fa5"), bg: "transparent" }) }),
			edited: Object.freeze({ label: "已改", title: "值由你设定，与内建默认不同", tone: Object.freeze({ fg: chipInk("#0f766e"), bg: "transparent" }) }),
			dirty: Object.freeze({ label: "未保存", title: "改动尚未保存（与已保存的配置不同）", tone: Object.freeze({ fg: chipInk("#b45309"), bg: "transparent" }) }),
		});
		/** 草稿里某字段的原始值（「恢复默认」直接拿它回填；键与 `configDraftWith` 对齐）。 */
		function configRawDraftValueOf(draft, key) {
			const dotted = String(key ?? "");
			if (dotted === "teamDir") return String(draft?.teamDir ?? "");
			if (dotted.startsWith("constraintTexts.")) return String(draft?.constraintTexts?.[dotted.slice("constraintTexts.".length)]?.message ?? "");
			if (dotted.startsWith("toolBlacklistMessages.")) return String(draft?.toolBlacklistMessages?.[dotted.slice("toolBlacklistMessages.".length)] ?? "");
			if (dotted.startsWith("numbers.")) return String(draft?.numbers?.[dotted.slice("numbers.".length)] ?? "");
			if (dotted.startsWith("texts.")) return String(draft?.texts?.[dotted.slice("texts.".length)] ?? "");
			if (dotted.startsWith("bools.")) return draft?.bools?.[dotted.slice("bools.".length)] === true;
			if (dotted === "attachmentTagLibrary") return (Array.isArray(draft?.attachmentTagLibrary) ? draft.attachmentTagLibrary : []).join("\u001f");
			return "";
		}
		/** 跨 kind 的比较口径：布尔给 "true"/"false"，其余去首尾空白（载荷本来也 trim）。 */
		function configDraftValueOf(draft, key) {
			const value = configRawDraftValueOf(draft, key);
			return typeof value === "boolean" ? String(value) : String(value ?? "").trim();
		}
		/** 内建默认值的草稿：把已保存配置清空后重算一遍，约束正文回落到服务端给的内建正文、
		 *  角色拦截文案回落到空（＝按内置模板运行）。三态判定与保存体「只写差异」共用这一份基准。
		 *  服务端没给 `defaultMessage` 的约束（内建正文不可知）以当前生效文案为基准：宁可当「已在内建默认」，
		 *  也不把一条与现状相同的记录当成用户覆盖写回去。 */
		function configBuiltinDraftOf(view) {
			const base = configDraftOf({ ...view, config: {}, configRevision: 0 });
			const constraintTexts = {};
			for (const [role, list] of Object.entries(view?.checks ?? {})) {
				for (const entry of list ?? []) {
					// 基线优先用服务端算的「去掉用户配置后的生效正文」：工作流文件里声明的文案不是用户配置，
					// 只拿内建常量当基线会把它当成「已改」，一保存就固化进 config.json。
					const fallback = typeof entry.baselineMessage === "string" ? entry.baselineMessage : typeof entry.defaultMessage === "string" ? entry.defaultMessage : typeof entry.message === "string" ? entry.message : "";
					constraintTexts[`${role}/${entry.id}`] = { message: fallback };
				}
			}
			// 拦截文案的基线也得是默认值：预填之后草稿恒非空，基线若留空会被判成「已改」。
			const blacklistDefault = typeof view?.editable?.toolBlacklistMessages?.default === "string" ? view.editable.toolBlacklistMessages.default : "";
			const toolBlacklistMessages = {};
			for (const role of view?.roles ?? Object.keys(view?.checks ?? {})) toolBlacklistMessages[role] = blacklistDefault;
			return { ...base, inherited: {}, constraintTexts, toolBlacklistMessages };
		}
		function configStateOf(key, basis) {
			if (!basis?.draft || !basis?.saved || !basis?.builtin) return null;
			const now = configDraftValueOf(basis.draft, key);
			if (now !== configDraftValueOf(basis.saved, key)) return "dirty";
			return now === configDraftValueOf(basis.builtin, key) ? "builtin" : "edited";
		}
		/** 徽标读数（纯函数）：文案 / 说明 / 配色；只读项没有状态，返回 null。 */
		function configStateBadgeOf(item) {
			const meta = CONFIG_FIELD_STATES[item?.state];
			if (!meta) return null;
			const extra = item.state === "dirty" && item.canRestore === true ? `；可点「恢复默认」回到${baselineLabelOf(item)}` : "";
			return { state: item.state, label: meta.label, title: `${meta.title}${extra}`, tone: meta.tone };
		}
		/** 未保存改动（守卫与顶部提示共用这一条判据）：逐字段比草稿与载入时那份，只读项不算。 */
		function configDirtyOf(view, draft) {
			if (!view || !draft) return { dirty: false, keys: [], count: 0 };
			const saved = configDraftOf(view);
			const { groups } = configFormGroupsOf(view, draft);
			const keys = groups
				.flatMap((group) => group.items)
				.filter((item) => !item.readonly && configDraftValueOf(draft, item.key) !== configDraftValueOf(saved, item.key))
				.map((item) => item.key);
			return { dirty: keys.length > 0, keys, count: keys.length };
		}
		/** 离开守卫（m0.75.3）：拦两个时机 —— ① 带脏值点「重新读取」；② 页面卸载（`beforeunload`，由浏览器出确认框）。
		 *  不接管路由：设置分区之间的切换在宿主里，本插件够不着，也不该去改别人的路由。 */
		const CONFIG_LEAVE_MESSAGE = "有未保存的配置改动，确定离开？";
		/** 设置页自己管的那几段（m0.76.4）：保存时只允许它们被清成空段。
		 *  `issues` / `bugReport` 是用户手写进 `config.json` 的全局段，客户端不认识也不许碰。 */
		const CONFIG_MANAGED_SECTIONS = Object.freeze(["turnRules", "compaction", "archive", "patrol", "constraintTexts", "toolBlacklistMessages", "cooperativeMode", "attachmentTagLibrary"]);
		const CONFIG_MANAGED_SCALARS = Object.freeze(["taskConcurrent"]);
		const CONFIG_DISCARD_PROMPT = Object.freeze({ title: "放弃未保存的改动？", body: "这些改动还没写进配置文件，放弃后要重新改一遍。", abandon: "放弃改动", keep: "继续编辑" });
		function configDiscardRequestOf(dirty) {
			return dirty && dirty.count > 0 ? { ...CONFIG_DISCARD_PROMPT, keys: [...dirty.keys], count: dirty.count } : null;
		}

		function configFormGroupsOf(view, draft) {
			const numberFields = view?.editable?.numbers ?? [];
			const numberItemOf = (field) => ({ key: `numbers.${field.key}`, label: field.label, kind: "number", min: field.min, max: field.max, value: draft.numbers[field.key] ?? "", fallbackText: defaultTextOf(field), defaultSource: field.defaultSource, description: fieldDescriptionOf(field) });
			const plainNumbers = numberFields.filter((field) => field?.segment === undefined);
			const leaderNumbers = numberFields.filter((field) => field?.segment === "leader");
			const memberNumbers = numberFields.filter((field) => field?.segment === "member");
			const ttlField = plainNumbers.find((field) => field?.key === "cooperativeMode.ttlMinutes");
			const otherPlainNumbers = plainNumbers.filter((field) => field?.key !== "cooperativeMode.ttlMinutes");
			const ttlItem = ttlField ? { ...numberItemOf(ttlField), label: ttlField.label || "协同模式 TTL（分钟）", description: fieldDescriptionOf(ttlField) || "协同模式开启后无新用户消息自动关闭的时长（分钟）；默认 60，范围 1–1440；保存后立即生效，无需重启 DSH", note: "保存后立即生效，无需重启 DSH（默认 60 分钟，范围 1–1440 分钟）" } : null;
			const groups = [
				// m35.1.3：组里只剩「团队资产目录」。「工作区」整项删除 —— 面板按会话工作区隔离，
				// 全局配置里摆一个固定工作区是错位；teamDir 的落点按当前请求的工作区展开成完整路径展示。
				view?.capabilities?.teamDirEditor === false ? null : { id: "teamDir", title: "团队资产目录", items: [
					{ key: "teamDir", label: "目录（相对工作区）", kind: "text", value: draft.teamDir, readonly: false, allowEmpty: true, placeholder: TEAM_DIR_EMPTY_PLACEHOLDER, description: fieldDescriptionOf({ default: view?.defaults?.teamDirFallback ?? ".dsh-moss-team", description: `已有 ${"Copilots/.dsh-moss-team"} 的工作区会预选旧目录。只影响提示词 / 工作流文件的复制与读取，不改板的位置` }), note: `实际路径：${view?.defaults?.teamRoot ?? "—"}${teamDirClearNoteOf(view, draft)}` },
				] },
				(ttlItem || otherPlainNumbers.length) ? { id: "thresholds", title: "阈值", items: [...(ttlItem ? [ttlItem] : []), ...otherPlainNumbers.map(numberItemOf)] } : null,
				// 压缩节奏按角色分两组：leader 一行，其余三行归「成员」—— 不是四类同级角色，同一组通常取同一个值。
				leaderNumbers.length ? { id: "compaction-leader", title: "压缩节奏 · leader（轮；0 = 关）", items: leaderNumbers.map(numberItemOf) } : null,
				memberNumbers.length ? { id: "compaction-member", title: "压缩节奏 · 成员（developer / analyst / reviewer，通常取同一个值）", items: memberNumbers.map(numberItemOf) } : null,
				(view?.editable?.bools ?? []).length ? { id: "bools", title: "开关", items: (view?.editable?.bools ?? []).map((field) => ({ key: `bools.${field.key}`, label: field.label, kind: "bool", value: draft.bools[field.key] === true, description: fieldDescriptionOf(field) })) } : null,
				(view?.editable?.texts ?? []).length ? { id: "texts", title: "文案", items: (view?.editable?.texts ?? []).map((field) => ({ key: `texts.${field.key}`, label: field.label, kind: "text", max: field.max, multiline: field.multiline === true, allowEmpty: field.allowEmpty === true, fallbackText: defaultTextOf(field), value: draft.texts[field.key] ?? defaultTextOf(field) ?? "", description: fieldDescriptionOf(field), note: field.allowEmpty === true ? ALLOW_EMPTY_NOTE : null })) } : null,
			].filter(Boolean);
			groups.push({ id: "leaderModeTools", title: "Leader 模式工具名单", items: [
				{ key: "leaderModeTools.commander", label: "指挥官模式 · 白名单", kind: "tags", readonly: true, tags: ["dmt_*", "tdb_recall"], description: "指挥官模式只保留白名单里的工具；只允许这些工具，名单为代码预设。" },
				{ key: "leaderModeTools.hero", label: "英雄模式 · 黑名单", kind: "tags", readonly: true, tags: ["team_member", "send_message", "wait_agent", "list_agents"], description: "英雄模式只隐藏黑名单里的团队协作工具，其余保留；名单为代码预设。" },
				{ key: "leaderModeTools.normal", label: "普通模式", kind: "tags", readonly: true, tags: ["不过滤任何工具"], description: "普通模式不做工具名单过滤。" },
			] });
			const constraintItems = [];
			for (const [role, list] of Object.entries(view?.checks ?? {})) {
				for (const entry of list) {
					const key = `${role}/${entry.id}`;
					constraintItems.push({
						key: `constraintTexts.${key}`,
						label: `${role} · ${entry.title ?? entry.id}`,
						title: entry.title ?? entry.id,
						id: entry.id,
						role,
						kind: "text",
						multiline: true,
						allowEmpty: true,
						value: draft.constraintTexts[key]?.message ?? entry.defaultMessage ?? "",
						placeholder: entry.defaultMessage ?? "",
						description: fieldDescriptionOf({ description: entry.description ?? "这条约束来自配置里声明的条目，正文是命中后发给这一方的提示", default: entry.defaultMessage }),
						note: constraintNoteOf(draft.constraintTexts[key]?.message, entry.baselineMessage ?? entry.defaultMessage),
						readonlyTitle: true,
					});
				}
			}
			if (constraintItems.length) groups.push({ id: "constraintTexts", title: "约束提示正文（只列配置里声明的条目，标题只读）", emptyText: "当前没有自定义约束文案，默认规则由内置提供", items: constraintItems });
			const blacklistField = view?.editable?.toolBlacklistMessages ?? {};
			if ((view?.roles ?? Object.keys(view?.checks ?? {})).length) groups.push({ id: "toolBlacklistMessages", title: "角色工具拦截文案", items: (view?.roles ?? Object.keys(view?.checks ?? {})).map((role) => ({ key: `toolBlacklistMessages.${role}`, label: `${role} · 拦截文案（保留 {role} / {tool}）`, kind: "text", allowEmpty: true, placeholder: defaultTextOf(blacklistField) ?? "", value: draft.toolBlacklistMessages[role] ?? defaultTextOf(blacklistField) ?? "", description: fieldDescriptionOf(blacklistField), note: constraintNoteOf(draft.toolBlacklistMessages[role], defaultTextOf(blacklistField)) })) });
			if (view?.editable?.attachmentTagLibrary) {
				const meta = attachmentTagLibraryMetaOf(view);
				groups.push({ id: "attachmentTagLibrary", title: meta.label, items: [{ key: "attachmentTagLibrary", kind: "attachmentTagLibrary", label: meta.label, readonly: false, value: (Array.isArray(draft.attachmentTagLibrary) ? draft.attachmentTagLibrary : []).join("\u001f"), description: meta.description }] });
			}
			// 旧线遗留字段：重构后端只保存原值、不读取也不生效；只读展示，避免把死开关当可编辑项。
			const storedOnlyItems = (view?.storedOnly ?? []).map((item) => ({ key: `storedOnly.${item.key}`, label: item.label, kind: "text", value: item.value, readonly: true, description: "旧线遗留字段：重构后端只保存原值，不读取也不生效。" }));
			if (storedOnlyItems.length) groups.push({ id: "storedOnly", title: "旧线遗留字段（仅存储，不生效）", items: storedOnlyItems });
			const bugReport = configBugReportItemsOf(view?.bugReport);
			if (bugReport.length) groups.push({ id: "bugReport", title: "插件问题落点（只读）", items: bugReport });
			// 一次校验两处用：`item.error` 供字段就地提示（不带标签前缀，紧贴输入框），
			// `errors` 供顶部汇总条（带标签，一眼定位是哪一项）。别各算一遍。
			const errors = [];
			for (const group of groups) {
				for (const item of group.items) {
					if (item.readonly) continue;
					const message = configFieldErrorOf(item, item.value);
					if (!message) continue;
					item.error = message;
					errors.push({ key: item.key, message: `${item.label}：${message}` });
				}
			}
			// 三态徽标（m0.75.3）：只在 item 上增量挂 `state` / `canRestore` / `builtinValue`，groups 与 errors 的形状不动。
			// 基线一态按 `defaultSource` 分：`env` 标「环境默认」，其余标「内建默认」（两者的跟随对象不同，见 CONFIG_FIELD_STATES）。
			const basis = { draft, saved: configDraftOf(view), builtin: configBuiltinDraftOf(view) };
			for (const group of groups) {
				for (const item of group.items) {
					if (item.readonly) continue;
					const state = configStateOf(item.key, basis);
					if (!state) continue;
					item.state = state === "builtin" && item.defaultSource === "env" ? "env" : state;
					item.canRestore = configDraftValueOf(draft, item.key) !== configDraftValueOf(basis.builtin, item.key);
					item.builtinValue = configRawDraftValueOf(basis.builtin, item.key);
				}
			}
			return { groups, errors };
		}

		/** 保存体只写「与内建默认不同」或「用户显式清空」的字段（m0.75.5）。
		 *  显示层照着默认值预填（m0.75.2），但「预填」不等于「配置过」：全量写回会让「没配过」与「配成默认值」分不清，
		 *  三态徽标也会把从没动过的字段全标成「已改」。所以这里用与徽标同一份基准 `configBuiltinDraftOf`：
		 *  - 草稿 = 内建默认 → 不写（该键从保存体里消失；「把已配值改回默认」因此表现为移除）；
		 *  - 草稿 ≠ 内建默认 → 写；
		 *  - `allowEmpty` 文案（`patrol.titleSuffix`）原配置有值而草稿为空 → 仍写 `""`（服务端允许空串，清空≠跟随默认）；
		 *  - `teamDir`、约束正文、角色拦截文案的空串服务端不收：显式清空＝不写该键，回落到内建 / 工作区探测。 */
		function configPayloadOf(view, draft) {
			const builtin = configBuiltinDraftOf(view);
			const differs = (key) => configDraftValueOf(draft, key) !== configDraftValueOf(builtin, key);
			// m0.75.18：「原来配过没有」要读**原始配置**，不能读重算出来的草稿 ——
			// 预填之后 `configDraftOf` 恒非空，拿它判 wasSet 会把「本来没配过」误判成「配过」，
			// 于是空保存时写出一条 `titleSuffix: ""`。 */
			const wasConfigured = (key) => String(configValueAt(view?.config?.workflow ?? {}, key) ?? "").trim() !== "";
			const workflow = {};
			for (const field of view?.editable?.numbers ?? []) {
				const raw = draft.numbers[field.key];
				if (String(raw ?? "").trim() === "") continue;
				if (!differs(`numbers.${field.key}`)) continue;
				setConfigPath(workflow, field.key, Number(raw));
			}
			for (const field of view?.editable?.texts ?? []) {
				const key = `texts.${field.key}`;
				const text = String(draft.texts[field.key] ?? "").trim();
				if (!text) {
					if (field.allowEmpty === true && wasConfigured(field.key)) setConfigPath(workflow, field.key, "");
					continue;
				}
				if (!differs(key)) continue;
				setConfigPath(workflow, field.key, text);
			}
			for (const field of view?.editable?.bools ?? []) {
				const value = draft.bools[field.key];
				if (typeof value !== "boolean") continue;
				if (!differs(`bools.${field.key}`)) continue;
				setConfigPath(workflow, field.key, value);
			}
			const constraintTexts = {};
			for (const [key, entry] of Object.entries(draft.constraintTexts ?? {})) {
				const text = String(entry?.message ?? "").trim();
				if (!text) continue;
				if (!differs(`constraintTexts.${key}`)) continue;
				constraintTexts[key] = { message: text };
			}
			// 草稿只含 `view.checks` 里声明过的约束：配置里残留的那些（约束已下线、或该角色这版不声明）
			// 在草稿里表达不出来，整份替换会把它们静默删掉，所以原样补回去。
			for (const [key, entry] of Object.entries(view?.config?.workflow?.constraintTexts ?? {})) {
				if (Object.prototype.hasOwnProperty.call(draft?.constraintTexts ?? {}, key)) continue;
				const text = String(entry?.message ?? "").trim();
				if (text) constraintTexts[key] = { message: text };
			}
			if (Object.keys(constraintTexts).length) workflow.constraintTexts = constraintTexts;
			const toolBlacklistMessages = {};
			for (const [role, text] of Object.entries(draft.toolBlacklistMessages ?? {})) {
				const trimmed = String(text ?? "").trim();
				if (!trimmed) continue;
				if (!differs(`toolBlacklistMessages.${role}`)) continue;
				toolBlacklistMessages[role] = trimmed;
			}
			if (Object.keys(toolBlacklistMessages).length) workflow.toolBlacklistMessages = toolBlacklistMessages;
			if (view?.editable?.attachmentTagLibrary) {
				const savedCustom = attachmentTagStringListOf(attachmentTagLibraryMetaOf(view).custom);
				const draftCustom = attachmentTagStringListOf(draft.attachmentTagLibrary);
				if (draftCustom.join("\u001f") !== savedCustom.join("\u001f")) workflow.attachmentTagLibrary = draftCustom;
			}
			const body = { revision: view?.configRevision ?? 0 };
			// m35.1.3：不再提交 workspace（它不是配置项，服务端按 unknown-field 拒）。
			const teamDir = String(draft.teamDir ?? "").trim();
			if (teamDir) body.teamDir = teamDir;
			// 服务端对 `workflow` 是**逐段合并**（m0.76.4）：省略某段＝原样保留旧值，`<段名>: {}` ＝把这段清空。
			// 所以「这一段的字段全回到内建默认」要显式交一个空段，否则用户把 byRole 改回默认、徽标也说「内建默认」，
			// config.json 里那个覆盖却还钉着，改环境基线时它继续压着 —— 这种错界面上看不出来。
			// 只交客户端自己管的那几段：`issues` / `bugReport` 是手写进 config.json 的全局段，这里一个字都不许提。
			const savedWorkflow = view?.config?.workflow ?? null;
			if (savedWorkflow && typeof savedWorkflow === "object") {
				for (const section of CONFIG_MANAGED_SECTIONS) {
					if (section === "attachmentTagLibrary") continue;
					if (workflow[section] !== undefined) continue;
					const savedValue = savedWorkflow[section];
					if (savedValue && typeof savedValue === "object" && Object.keys(savedValue).length) workflow[section] = {};
				}
				// 标量键（`taskConcurrent` 直接挂在 workflow 下）没法用空对象表达清空：
				// 改成把内建值写回去 —— 内容等于默认，行为与删键相同，也不妨碍服务端继续按段合并。
				for (const key of CONFIG_MANAGED_SCALARS) {
					if (workflow[key] !== undefined) continue;
					if (!Object.prototype.hasOwnProperty.call(savedWorkflow, key)) continue;
					const field = (view?.editable?.bools ?? []).find((item) => item.key === key);
					const fallback = typeof field?.default === "boolean" ? field.default : savedWorkflow[key];
					if (savedWorkflow[key] !== fallback) workflow[key] = fallback;
				}
			}
			if (Object.keys(workflow).length) body.workflow = workflow;
			return body;
		}

		function setConfigPath(target, dotted, value) {
			const keys = String(dotted).split(".");
			let cursor = target;
			for (const key of keys.slice(0, -1)) {
				if (!cursor[key] || typeof cursor[key] !== "object") cursor[key] = {};
				cursor = cursor[key];
			}
			cursor[keys[keys.length - 1]] = value;
		}

		function configDraftWith(view, draft, key, value) {
			const next = {
				...draft,
				texts: { ...draft.texts },
				numbers: { ...draft.numbers },
				bools: { ...draft.bools },
				constraintTexts: { ...draft.constraintTexts },
				toolBlacklistMessages: { ...draft.toolBlacklistMessages },
				// m0.75.18：用户动过的项不再是「从默认填进来」—— 不清标记的话，手动清空后
				// 说明还写着「按内建默认运行」，与实际显示的空框打架。
				inherited: { ...(draft.inherited ?? {}) },
			};
			delete next.inherited[key];
			if (key === "teamDir") { next[key] = value; return next; }
			if (key.startsWith("numbers.")) { next.numbers[key.slice("numbers.".length)] = value; return next; }
			if (key.startsWith("bools.")) { next.bools[key.slice("bools.".length)] = value === true; return next; }
			if (key.startsWith("texts.")) { next.texts[key.slice("texts.".length)] = value; return next; }
			if (key.startsWith("constraintTexts.")) { next.constraintTexts[key.slice("constraintTexts.".length)] = { message: value }; return next; }
			if (key.startsWith("toolBlacklistMessages.")) { next.toolBlacklistMessages[key.slice("toolBlacklistMessages.".length)] = value; return next; }
			if (key === "attachmentTagLibrary") { next.attachmentTagLibrary = Array.isArray(value) ? attachmentTagStringListOf(value) : attachmentTagStringListOf(value); return next; }
			return next;
		}

		function syncResultRowsOf(sync) {
			if (!sync) return null;
			const labels = { new: "新建", unchanged: "已一致", kept: "已存在且内容不同（保留原文件）", overwritten: "已覆盖", failed: "写入失败", skipped: "跳过" };
			const rows = (sync.results ?? []).map((entry) => ({
				name: entry.name,
				status: entry.status,
				label: labels[entry.status] ?? entry.status,
				detail: entry.status === "overwritten" && entry.backup ? `备份 ${entry.backup}` : (entry.error ?? ""),
			}));
			return { root: sync.root ?? null, ok: sync.ok === true, rows };
		}

		function configRestartHintOf(saved) {
			if (!saved || saved.ok !== true) return null;
			return `已写入配置；${CONFIG_RESTART_NOTE}`;
		}

		function configEffectiveRowsOf(view) {
			const effective = view?.effective ?? {};
			const config = view?.config ?? {};
			const workspace = view?.defaults?.workspace ?? null;
			// m35.1.3：「配置」列不再拿 workspace 拼路径 —— 工作区不是配置项。
			// 板路径不由配置文件决定（配置文件只覆盖 teamDir / workflow），所以那一列如实写「—」。
			// m0.75.19：来源列显示中文说法，`source` 原值仍旧留在行里（悬停可看），认不出的值原样显示。
			const labels = view?.sourceLabels ?? {};
			const labelOf = (value) => (typeof value === "string" && labels[value] ? labels[value] : value ?? "—");
			const sourceOf = (value) => ({ source: value ?? "—", sourceLabel: labelOf(value ?? "—") });
			return [
				{ label: "板路径", effective: effective.tasksPath ?? "—", config: "—（不由配置文件设置）", ...sourceOf(effective.tasksPathSource) },
				{ label: "提示词目录", effective: effective.promptsDir ?? "—", config: config.teamDir && workspace ? `${workspace}/${config.teamDir}` : "—", ...sourceOf(view?.source?.promptsDir) },
				{ label: "工作流文件", effective: effective.workflow?.path ?? "（内建默认）", config: config.teamDir ? `${config.teamDir}/moss-team-workflow.json` : "—", ...sourceOf(effective.workflow?.source) },
			];
		}

		function settingsSessionIdOf(ctx) {
			const current = boardSessionParam(currentPanelSessionIdOf(ctx));
			try {
				const sessions = ctx && typeof ctx.get === "function" ? ctx.get("sessions") : null;
				const snapshot = teamModelListSnapshotOf(sessions?.list ?? sessions);
				if (!snapshot) return current;
				const isTeamRoot = (id) => {
					const row = snapshot.byId?.[id];
					if (!row || row.parentId) return false;
					if (row.origin === "subagent" || row.origin === "addressed-child" || row.isSubagent === true) return false;
					return teamModelProjectionValueOf(snapshot, id, "agentPreset") === "moss-team";
				};
				if (current && isTeamRoot(current)) return current;
				const ids = Array.isArray(snapshot.ids) ? snapshot.ids : Object.keys(snapshot.byId ?? {});
				let best = null;
				let bestAt = -1;
				for (const id of ids) {
					if (!isTeamRoot(id)) continue;
					const at = Number(snapshot.byId?.[id]?.updatedAt) || 0;
					if (at > bestAt) { best = id; bestAt = at; }
				}
				return best ?? current;
			} catch {
				return current;
			}
		}

		const SETTINGS_SECTION_SPEC = Object.freeze({ name: "settings.section", id: SETTINGS_SECTION_ID, order: SETTINGS_SECTION_ORDER, label: SETTINGS_SECTION_LABEL });

		function SettingsSection({ ctx = null, overlay = false, panelWidth = null, onClose = null } = {}) {
			const [view, setView] = React.useState(null);
			const [draft, setDraft] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = React.useState(null);
			// 字段校验的逐条摘要（m0.75.3 起按数组渲染，不再先 join 成一条字符串；逐条跳转留给后续单）
			const [fieldErrors, setFieldErrors] = React.useState([]);
			const [saved, setSaved] = React.useState(null);
			const [syncResult, setSyncResult] = React.useState(null);
			const configSyncAvailable = view?.capabilities?.configSync === true;
			const configSyncDisabledReason = view?.capabilityNotes?.configSync || "当前重构后端未提供保存并复制到工作区/备份 .bak，此操作已禁用；请使用保存配置写入 Host";
			// 放弃改动的确认（只在有脏值时出现，m0.75.3）
			const [pendingDiscard, setPendingDiscard] = React.useState(false);
			const [tagInput, setTagInput] = React.useState("");
			const [ruleBusy, setRuleBusy] = React.useState(null);
			const [ruleError, setRuleError] = React.useState(null);
			const [promptDraft, setPromptDraft] = React.useState({});
			const [promptBusy, setPromptBusy] = React.useState(null);
			const [promptNotice, setPromptNotice] = React.useState(null);
			const [promptEditorRuleId, setPromptEditorRuleId] = React.useState(null);
			const [tagError, setTagError] = React.useState(null);
			const dialogRef = React.useRef(null);
			const closeRef = React.useRef(null);
			const bodyRef = React.useRef(null);
			const confirmRef = React.useRef(null);
			const keepRef = React.useRef(null);
			const discardTriggerRef = React.useRef(null);
			const wasPendingDiscardRef = React.useRef(false);
			const discardActionRef = React.useRef("reload");
			const onCloseRef = React.useRef(onClose);
			onCloseRef.current = onClose;
			// m35.1.3：请求所属工作区由 URL 的 `?sessionId=` 决定（与 postTask 同一条口径）——
			// 身份仍是 body 里的 `sessionId: "panel"`，两者分工不许混。取不到会话就不带参数（服务端回退默认）。
			const configUrl = () => {
				const sessionId = settingsSessionIdOf(ctx);
				return sessionId ? `${CONFIG_ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}` : CONFIG_ENDPOINT;
			};

			const load = async () => {
				setBusy(true);
				setError(null);
				try {
					const response = await fetch(configUrl(), { credentials: "same-origin", cache: "no-store" });
					const data = await response.json();
					if (!data || data.ok !== true) {
						const message = data?.error?.message || `HTTP ${response.status}`;
						const error = new Error(message);
						error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
						error.rawMessage = message;
						throw error;
					}
					setView(data);
					setDraft(configDraftOf(data));
					setTagInput("");
					setTagError(null);
				} catch (e) {
					setError(taskUserErrorTextOf(String(e?.rawMessage ?? e?.message ?? e), e?.code ?? "", "operation"));
				} finally {
					setBusy(false);
				}
			};
			React.useEffect(() => { load(); }, []);
			// 有脏值时挂 `beforeunload`：卸载前让浏览器出确认框。只在脏值期间生效，不是全局路由拦截，
			// 也不改宿主的设置分区切换（那在宿主里，本插件够不着）。
			const dirty = view && draft ? configDirtyOf(view, draft) : { dirty: false, keys: [], count: 0 };
			const dirtyCount = dirty.count;
			const openDiscardConfirmOf = (action) => {
				let active = null;
				try { active = typeof document !== "undefined" ? document.activeElement : null; } catch { active = null; }
				discardActionRef.current = action;
				discardTriggerRef.current = active && active !== document.body ? active : action === "close" ? closeRef.current : null;
				setPendingDiscard(true);
			};
			const requestClose = () => {
				if (busy && view) return;
				if (dirtyCount > 0) {
					openDiscardConfirmOf("close");
					return;
				}
				onCloseRef.current?.();
			};
			React.useEffect(() => {
				if (!overlay) return undefined;
				try { closeRef.current?.focus?.(); } catch { /* focus best effort */ }
				return undefined;
			}, [overlay]);
			React.useEffect(() => {
				if (!overlay) return undefined;
				if (pendingDiscard) {
					wasPendingDiscardRef.current = true;
					try { (keepRef.current ?? confirmRef.current)?.focus?.(); } catch { /* focus best effort */ }
					return undefined;
				}
				if (wasPendingDiscardRef.current) {
					wasPendingDiscardRef.current = false;
					const trigger = discardTriggerRef.current;
					discardTriggerRef.current = null;
					try {
						if (trigger && trigger.isConnected !== false && typeof trigger.focus === "function") trigger.focus();
						else closeRef.current?.focus?.();
					} catch { /* focus best effort */ }
				}
				return undefined;
			}, [overlay, pendingDiscard]);
			React.useEffect(() => {
				if (!overlay || typeof document === "undefined" || typeof document.addEventListener !== "function") return undefined;
				const onKeyDown = (event) => {
					if (event.key === "Escape") {
						if (typeof event.preventDefault === "function") event.preventDefault();
						if (typeof event.stopPropagation === "function") event.stopPropagation();
						if (pendingDiscard) { setPendingDiscard(false); return; }
						requestClose();
						return;
					}
					if (event.key !== "Tab") return;
					if (pendingDiscard) {
						const prompt = confirmRef.current;
						if (!prompt || typeof prompt.querySelectorAll !== "function") return;
						const focusable = [...prompt.querySelectorAll('button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => el && el.offsetParent !== null);
						if (typeof event.preventDefault === "function") event.preventDefault();
						if (!focusable.length) { try { prompt.focus?.(); } catch { /* ignore */ } return; }
						const active = typeof document !== "undefined" ? document.activeElement : null;
						const index = focusable.indexOf(active);
						let next = null;
						if (event.shiftKey) next = index <= 0 ? focusable[focusable.length - 1] : focusable[index - 1];
						else next = index < 0 || index >= focusable.length - 1 ? focusable[0] : focusable[index + 1];
						try { next?.focus?.(); } catch { /* ignore */ }
						return;
					}
					const root = dialogRef.current;
					if (!root || typeof root.querySelectorAll !== "function") return;
					const focusable = [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')].filter((el) => el && el.offsetParent !== null);
					if (!focusable.length) { if (typeof event.preventDefault === "function") event.preventDefault(); try { root.focus?.(); } catch { /* ignore */ } return; }
					const first = focusable[0]; const last = focusable[focusable.length - 1]; const active = typeof document !== "undefined" ? document.activeElement : null;
					if (event.shiftKey) {
						if (active === first || !root.contains(active)) { if (typeof event.preventDefault === "function") event.preventDefault(); try { last.focus?.(); } catch { /* ignore */ } }
					} else if (active === last || !root.contains(active)) {
						if (typeof event.preventDefault === "function") event.preventDefault();
						try { first.focus?.(); } catch { /* ignore */ }
					}
				};
				document.addEventListener("keydown", onKeyDown, true);
				return () => document.removeEventListener("keydown", onKeyDown, true);
			}, [overlay, pendingDiscard, busy, dirtyCount]);
			React.useEffect(() => {
				if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
				if (!dirtyCount) return undefined;
				const handler = (event) => {
					if (!event) return CONFIG_LEAVE_MESSAGE;
					event.preventDefault();
					event.returnValue = CONFIG_LEAVE_MESSAGE;
					return CONFIG_LEAVE_MESSAGE;
				};
				window.addEventListener("beforeunload", handler);
				return () => window.removeEventListener("beforeunload", handler);
			}, [dirtyCount]);

			const toggleConstraintRule = async (rule, nextEnabled) => {
				if (ruleBusy) return;
				const rules = view?.constraintRules;
				if (!rules || !rule) return;
				setRuleBusy(rule.ruleId);
				setRuleError(null);
				try {
					const response = await fetch("/moss-team/constraint-rule", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ ruleId: rule.ruleId, enabled: nextEnabled === true, revision: rules.configRevision, sessionId: settingsSessionIdOf(ctx) }) });
					const data = await response.json().catch(() => null);
					if (!response.ok || !data || data.ok !== true) {
						const message = data?.error?.message || `HTTP ${response.status}`;
						const error = new Error(message);
						error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
						error.rawMessage = message;
						throw error;
					}
					await load();
				} catch (e) {
					setRuleError(taskUserErrorTextOf(String(e?.rawMessage ?? e?.message ?? e), e?.code ?? "", "operation"));
				} finally {
					setRuleBusy(null);
				}
			};
			const validateConstraintPrompt = (value) => {
				const text = String(value ?? "").trim();
				if (!text) return { ok: true, promptText: null };
				if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) return { ok: false, message: "提示文案不能包含换行或控制字符" };
				if (Array.from(text).length > 500) return { ok: false, message: "提示文案不能超过 500 个字符" };
				return { ok: true, promptText: text };
			};
			const saveConstraintPrompt = async (rule, value) => {
				if (promptBusy) return;
				const rules = view?.constraintRules;
				if (!rules || !rule) return;
				const checked = validateConstraintPrompt(value);
				if (!checked.ok) { setPromptNotice(null); setRuleError(checked.message); return; }
				setPromptBusy(rule.ruleId);
				setRuleError(null);
				setPromptNotice(null);
				try {
					const response = await fetch("/moss-team/constraint-prompt", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ ruleId: rule.ruleId, promptText: checked.promptText, revision: rules.configRevision, sessionId: settingsSessionIdOf(ctx) }) });
					const data = await response.json().catch(() => null);
					if (!response.ok || !data || data.ok !== true) {
						const message = data?.error?.message || `HTTP ${response.status}`;
						const error = new Error(message);
						error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
						error.rawMessage = message;
						throw error;
					}
					setPromptDraft((previous) => { const next = { ...previous }; delete next[rule.ruleId]; return next; });
					setPromptNotice(rule.ruleId + ":" + (checked.promptText === null ? "已恢复默认" : "已保存"));
					await load();
				} catch (e) {
					setRuleError(taskUserErrorTextOf(String(e?.rawMessage ?? e?.message ?? e), e?.code ?? "", "operation"));
				} finally {
					setPromptBusy(null);
				}
			};
			const resetConstraintPrompt = async (rule) => {
				if (!rule) return;
				await saveConstraintPrompt(rule, null);
			};
			const submit = async (extra) => {
				if (!view || !draft) return;
					if (extra?.sync === true && !configSyncAvailable) { setError(configSyncDisabledReason); return; }
				const form = configFormGroupsOf(view, draft);
				if (form.errors.length) {
					setError(null);
					setFieldErrors(form.errors);
					focusConfigField(configFirstErrorKeyOf(form));
					return;
				}
				setBusy(true);
				setError(null);
				setFieldErrors([]);
				try {
					const body = { ...configPayloadOf(view, draft), ...PANEL_ACTOR, ...(extra ?? {}) };
					const response = await fetch(configUrl(), { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
					const data = await response.json();
					if (!data || data.ok !== true) {
						const message = data?.error?.message || `HTTP ${response.status}`;
						const error = new Error(message);
						error.code = data?.error?.code ?? (response.status ? `http-${response.status}` : "unknown");
						error.rawMessage = message;
						throw error;
					}
					setSaved(data);
					setSyncResult(data.sync ?? null);
					await load();
				} catch (e) {
					setError(taskUserErrorTextOf(String(e?.rawMessage ?? e?.message ?? e), e?.code ?? "", "operation"));
				} finally {
					setBusy(false);
				}
			};

			const reload = () => h("button", { type: "button", "data-moss-config-reload": true, title: "丢弃未保存的改动，按磁盘上的配置文件重新载入", style: styles.button, disabled: busy, onClick: () => { if (dirtyCount > 0) { openDiscardConfirmOf("reload"); return; } load(); } }, "重新读取");


			// 机密库页不依赖插件配置单：配置文件读坏了也要能开（它读的是另一份存储）。

			const closeIconSvg = h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", "aria-hidden": "true", focusable: "false" }, h("path", { d: "M6 6l12 12M18 6 6 18" }));
			const headerOf = (subtitle) => h(
				"div",
				{ style: styles.settingsHeader, "data-moss-settings-header": true },
				h("div", { style: styles.settingsHeading },
					h("h2", { id: "moss-team-settings-title", style: styles.configTitle, "data-moss-settings-title": true }, "MOSS 团队设置"),
					h("div", { style: styles.configNote, "data-moss-settings-subtitle": true }, subtitle)
				),
				h("button", { type: "button", ref: closeRef, "data-moss-settings-close": true, "aria-label": "关闭设置", title: "关闭设置", style: styles.settingsClose, disabled: busy && Boolean(view), onClick: requestClose }, closeIconSvg)
			);
			const shellOf = (bodyNode, footerNode, configState, subtitle, confirmNode = null) => h(
				"div",
				{
					ref: dialogRef,
					"data-moss-config": configState,
					"data-moss-settings-shell": true,
					role: overlay ? "dialog" : undefined,
					"aria-modal": overlay ? "true" : undefined,
					"aria-labelledby": overlay ? "moss-team-settings-title" : undefined,
					tabIndex: -1,
					style: styles.settingsShell
				},
				headerOf(subtitle),
				h("div", { style: styles.settingsBody, "data-moss-settings-body": true, ref: bodyRef }, h("div", { style: styles.settingsContent }, bodyNode)),
				footerNode,
				confirmNode
			);
			if (error && !view)
				return shellOf(
					h("div", { style: { display: "flex", flexDirection: "column", gap: "12px" } },
						h("div", { style: styles.listError }, `读取配置失败：${error}`),
						h("div", { style: styles.configActions }, reload())
					),
					null,
					"error",
					"配置文件读取失败"
				);
			if (!view || !draft) return shellOf(h("div", { style: styles.empty }, "正在读取插件配置…"), null, "loading", "正在读取配置…");

			const form = configFormGroupsOf(view, draft);
			const tagMeta = attachmentTagLibraryMetaOf(view);
			const tagCustom = attachmentTagStringListOf(draft.attachmentTagLibrary);
			const addCustomTag = () => {
				const message = attachmentTagInputErrorOf(tagInput, { custom: tagCustom, builtins: tagMeta.builtins, max: tagMeta.max, maxTagLength: tagMeta.maxTagLength });
				setTagError(message);
				if (message) return;
				const tag = tagInput.trim();
				setDraft((current) => configDraftWith(view, current, "attachmentTagLibrary", [...attachmentTagStringListOf(current.attachmentTagLibrary), tag]));
				setTagInput("");
				setTagError(null);
			};
			const removeCustomTag = (tag) => {
				setDraft((current) => configDraftWith(view, current, "attachmentTagLibrary", attachmentTagStringListOf(current.attachmentTagLibrary).filter((item) => item !== tag)));
				setTagError(null);
			};
			const tagLibraryCard = () => h("div", { "data-moss-tag-library": true, style: { display: "grid", gap: "10px", minWidth: 0 } },
				h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", minWidth: 0 }, "data-moss-tag-library-builtins": true },
					h("span", { className: "moss-attachment-tag-library-caption" }, "内置（只读）"),
					tagMeta.builtins.map((tag) => h("span", { key: tag, className: "moss-attachment-tag-chip", "data-moss-tag-library-builtin": tag, "data-moss-tag-library-locked": "true", title: `${tag}（内置标签，不可删除或改名）`, "aria-label": `${tag}（内置，只读）` }, tag, h("span", { className: "moss-attachment-tag-builtin-note", "aria-hidden": "true" }, "内置")))
				),
				h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", minWidth: 0 }, "data-moss-tag-library-custom": true, "aria-label": `自定义标签 ${tagCustom.length} / ${tagMeta.max}` },
					h("span", { className: "moss-attachment-tag-library-caption" }, `自定义（${tagCustom.length} / ${tagMeta.max}）`),
					tagCustom.length
						? tagCustom.map((tag) => h("span", { key: tag, className: "moss-attachment-tag-chip", "data-moss-tag-library-chip": tag, style: { paddingRight: "3px", gap: "2px" } }, tag, h("button", { type: "button", className: "moss-attachment-tag-remove", "data-moss-tag-library-remove": tag, "aria-label": `删除自定义标签 ${tag}`, title: `删除自定义标签 ${tag}`, disabled: busy, onClick: () => removeCustomTag(tag) }, "×")))
						: h("span", { className: "moss-attachment-tag-empty", "data-moss-tag-library-empty": true }, "暂无自定义标签")
				),
				h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px", minWidth: 0 } },
					h("input", {
						type: "text",
						id: "moss-attachment-tag-input",
						"data-moss-tag-library-input": true,
						value: tagInput,
						placeholder: `输入自定义标签（最多 ${tagMeta.maxTagLength} 码点）`,
						"aria-label": "添加自定义标签",
						"aria-invalid": tagError ? "true" : undefined,
						"aria-describedby": tagError ? "moss-attachment-tag-error" : undefined,
						autoComplete: "off",
						disabled: busy || tagCustom.length >= tagMeta.max,
						style: { ...styles.configInput, flex: "1 1 150px", minWidth: 0 },
						onChange: (event) => {
							const value = event?.target?.value ?? "";
							setTagInput(value);
							setTagError(value.trim() ? attachmentTagInputErrorOf(value, { custom: tagCustom, builtins: tagMeta.builtins, max: tagMeta.max, maxTagLength: tagMeta.maxTagLength }) : null);
						},
						onKeyDown: (event) => { if (event?.key !== "Enter") return; event.preventDefault?.(); event.stopPropagation?.(); addCustomTag(); }
					}),
					h("button", { type: "button", "data-moss-tag-library-add": true, style: { ...styles.button, flex: "0 0 auto" }, disabled: busy || tagCustom.length >= tagMeta.max, onClick: addCustomTag }, "添加")
				),
				tagError ? h("div", { id: "moss-attachment-tag-error", role: "alert", "data-moss-tag-library-error": true, style: styles.configError }, tagError) : null,
				h("div", { className: "moss-attachment-tag-library-note", "data-moss-tag-library-desc": true }, tagMeta.description),
				h("div", { className: "moss-attachment-tag-library-note", "data-moss-tag-library-policy": true }, "内置标签固定只读；删除自定义标签不会追溯清除已有附件上的旧标签。保存后立即生效，无需重启 DSH。")
			);
			const syncRows = syncResultRowsOf(syncResult);
			const hint = configRestartHintOf(saved);
			const discardRequest = pendingDiscard ? configDiscardRequestOf(dirty) : null;
			const restoreField = (item) => setDraft((current) => configDraftWith(view, current, item.key, item.builtinValue));
			const input = (item) => {
				const props = configInputPropsOf(item);
				const style = props.type === "checkbox" ? { alignSelf: "flex-start" } : item.readonly ? styles.configInputReadonly : { ...styles.configInput, ...(item.kind === "number" ? styles.configNumberInput : styles.configTextInput) };
				const onChange = (event) => setDraft((current) => configDraftWith(view, current, item.key, event.target.type === "checkbox" ? event.target.checked : event.target.value));
				const longText = props.type === "text" && item.multiline === true;
				if (longText) {
					const { type: _omitType, ...textareaProps } = props;
					return h(ConfigTextarea, { key: textareaProps.id, textareaProps, extraStyle: item.readonly ? styles.configInputReadonly : styles.configTextareaWide, onChange });
				}
				return h("input", { ...props, style, onChange });
			};
			const compactThresholdInput = (item) => h("div", { "data-moss-config-item": item.key, style: { display: "grid", gap: "4px", minWidth: 0 } }, input(item), item.error ? h("span", { id: `${configFieldIdOf(item.key)}-error`, "data-moss-config-item-error": item.key, style: styles.configError }, item.error) : null);
			const compactThresholdRoleInput = (item, roleLabel, roleTitle) => h(
				"label",
				{ "data-moss-config-item": item.key, "data-moss-threshold-prefixed": true, title: roleTitle ? `${roleTitle}（${roleLabel}）` : roleLabel, style: { display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", flex: "1 1 132px", minWidth: "124px", maxWidth: "160px" } },
				h("span", { "data-moss-threshold-prefix": true, "aria-label": roleTitle ?? roleLabel, style: { fontSize: "11px", lineHeight: "18px", fontWeight: 600, whiteSpace: "nowrap", flex: "0 0 auto", color: "var(--dsw-alias-label-secondary,#61666b)" } }, roleLabel),
				h("span", { style: { flex: "1 1 0", minWidth: 0 } }, input(item)),
				item.error ? h("span", { id: `${configFieldIdOf(item.key)}-error`, "data-moss-config-item-error": item.key, style: { ...styles.configError, flexBasis: "100%" } }, item.error) : null
			);
			const thresholdRowsOf = (items) => {
				const byKey = new Map(items.map((item) => [item.key, item]));
				const used = new Set();
				const rows = [];
				const addSingle = (key, titleOverride = null) => {
					const item = byKey.get(key);
					if (!item) return;
					used.add(key);
					rows.push({ key, title: titleOverride ?? item.label, description: item.description, items: [item], entries: [{ item }] });
				};
				const addRoles = (prefix, title) => {
					const roles = [["leader", "leader", "Leader"], ["developer", "developer", "Developer"], ["analyst", "analyst", "Analyst"], ["reviewer", "reviewer", "Reviewer"]];
					const entries = [];
					for (const [role, roleLabel, roleTitle] of roles) {
						const item = byKey.get(`numbers.${prefix}${role}`);
						if (!item) continue;
						used.add(item.key);
						entries.push({ roleLabel, roleTitle, item });
					}
					if (!entries.length) return;
					const base = String(entries[0].item.description ?? "").split("｜")[0];
					const defaults = entries.map((entry) => `${entry.roleTitle} ${entry.item.builtinValue ?? entry.item.fallbackText ?? "—"}`).join(" / ");
					rows.push({ key: prefix, title, description: `${base}${base ? "｜" : ""}内建默认：${defaults}`, items: entries.map((entry) => entry.item), entries });
				};
				addSingle("numbers.cooperativeMode.ttlMinutes");
				addSingle("numbers.coop.ttlMinutes");
				addRoles("context.prune.keepTurns.", "工具剪枝轮次");
				addSingle("numbers.context.prune.minToolResultCount", "工具剪枝最少结果数");
				addRoles("context.compact.keepTurns.", "上下文压缩轮次");
				addRoles("context.compact.thresholdTokens.", "上下文压缩 token 阈值");
				for (const item of items) {
					if (used.has(item.key)) continue;
					rows.push({ key: item.key, title: item.label, description: item.description, items: [item], entries: [{ item }] });
				}
				return rows;
			};
			const thresholdRowsNode = (items) => h(
				"div",
				{ "data-moss-threshold-list": true, style: { display: "grid", gap: "2px" } },
				thresholdRowsOf(items).map((row) => {
					const restorable = row.items.some((item) => item.canRestore);
					const multi = row.entries.length > 1;
					return h(
						"div",
						{ key: row.key, "data-moss-threshold-row": row.key, style: { display: "grid", gap: "6px", padding: "10px 0", borderBottom: "1px solid color-mix(in srgb,currentColor 8%,transparent)" } },
						h(
							"div",
							{ style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 } },
							h("span", { "data-moss-threshold-title": row.key, style: { fontSize: "12.5px", lineHeight: "18px", fontWeight: 600 } }, row.title),
							row.description ? h("span", { "data-moss-threshold-info": row.key, title: row.description, "aria-label": row.description, style: styles.configInfo }, "ⓘ") : null,
							restorable ? h("button", { type: "button", "data-moss-threshold-restore": row.key, style: { ...styles.configRestore, marginLeft: "auto" }, onClick: () => row.items.filter((item) => item.canRestore).forEach((item) => restoreField(item)) }, "恢复默认") : null
						),
						multi
							? h("div", { "data-moss-threshold-fields": row.key, style: { display: "flex", flexWrap: "wrap", gap: "8px 12px", alignItems: "center" } }, row.entries.map((entry) => compactThresholdRoleInput(entry.item, entry.roleLabel, entry.roleTitle)))
							: h("div", { "data-moss-threshold-fields": row.key, style: { maxWidth: "220px" } }, compactThresholdInput(row.entries[0].item))
					);
				})
			);
			const discardNode = discardRequest
				? h(
						"div",
						{
							ref: confirmRef,
							"data-moss-config-discard-prompt": true,
							role: "alertdialog",
							"aria-modal": "true",
							"aria-labelledby": "moss-team-discard-title",
							"aria-describedby": "moss-team-discard-body",
							tabIndex: -1,
							style: styles.settingsConfirmBackdrop
						},
						h("div", { style: { ...styles.configDiscardCard, width: "min(420px, 100%)", maxWidth: "100%", maxHeight: "100%", overflowY: "auto", boxSizing: "border-box" } },
							h("h3", { id: "moss-team-discard-title", style: styles.configGroupTitle }, discardRequest.title),
							h("div", { id: "moss-team-discard-body", style: styles.configNote }, `${discardRequest.body}（${discardRequest.count} 项）`),
							h("div", { style: styles.configActions },
								h("button", { type: "button", "data-moss-config-discard-abandon": true, style: styles.button, disabled: busy, onClick: () => { setPendingDiscard(false); const action = discardActionRef.current; discardActionRef.current = "reload"; if (action === "close") { discardTriggerRef.current = null; onCloseRef.current?.(); } else load(); } }, discardRequest.abandon),
								h("button", { type: "button", ref: keepRef, "data-moss-config-discard-keep": true, style: styles.button, disabled: busy, onClick: () => setPendingDiscard(false) }, discardRequest.keep)
							)
						)
					)
				: null;
			const footerNode = h(
				"div",
				{ style: styles.settingsFooter, "data-moss-settings-footer": true },
				h("button", { type: "button", "data-moss-config-save": true, style: { ...styles.button, ...styles.buttonActive }, disabled: busy, onClick: () => submit({}) }, "保存配置"),
				h("button", { type: "button", "data-moss-config-sync": true, style: styles.button, disabled: busy || !configSyncAvailable, title: configSyncAvailable ? undefined : configSyncDisabledReason, "aria-describedby": configSyncAvailable ? undefined : "moss-config-sync-unavailable", onClick: () => submit({ sync: true, overwrite: draft.overwrite === true }) }, "保存并复制到工作区"),
				reload(),
				h("label", { style: { ...styles.configField, flexDirection: "row", alignItems: "center", gap: "6px", flex: "0 1 auto", minWidth: 0 }, title: configSyncAvailable ? undefined : configSyncDisabledReason }, h("input", { type: "checkbox", checked: draft.overwrite === true, "data-moss-config-overwrite": true, disabled: busy || !configSyncAvailable, onChange: (event) => setDraft((current) => ({ ...current, overwrite: event.target.checked })) }), "覆盖同名文件（先备份 .bak）"),
				configSyncAvailable ? null : h("div", { id: "moss-config-sync-unavailable", "data-moss-config-sync-unavailable": true, style: { ...styles.configHint, flexBasis: "100%", margin: 0 } }, configSyncDisabledReason),
				hint ? h("div", { "data-moss-config-restart": true, style: { ...styles.configHint, flexBasis: "100%", margin: 0 } }, hint) : null
			);
			const bodyNode = h(
				"div",
				{ style: styles.configRoot, "data-moss-config-root": true },
				h("div", { "data-moss-config-restart-note": true, style: styles.configNote }, CONFIG_RESTART_NOTE),
				view.error ? h("div", { "data-moss-config-corrupt": true, style: styles.listError }, `配置文件损坏（${view.error.code}）：${view.error.message}；当前按默认运行，保存会覆盖它`) : null,
				error ? h("div", { role: "alert", "data-moss-config-error": true, style: styles.listError }, error) : null,
				fieldErrors.length
					? h(
							"div",
							{ role: "alert", "data-moss-config-error-summary": true, style: styles.configErrorSummary },
							h("h3", { style: styles.configGroupTitle }, `${fieldErrors.length} 项需要修正`),
							fieldErrors.map((entry) => configErrorJumpOf(entry))
						)
					: null,
				dirty.dirty ? h("div", { "data-moss-config-dirty": true, role: "status", style: styles.configDirtyBar }, h("span", null, `有 ${dirty.count} 项改动尚未保存`), h("button", { type: "button", "data-moss-config-discard": true, style: styles.button, disabled: busy, onClick: () => openDiscardConfirmOf("reload") }, "放弃改动")) : null,
				form.groups.map((group) =>
					group.id === "attachmentTagLibrary" ? h("details", { key: group.id, "data-moss-config-group": group.id, style: styles.configGroup },
						h("summary", { "data-moss-config-summary": group.id, style: { display: "flex", alignItems: "center", cursor: "pointer" } }, h("h3", { style: styles.configGroupTitle }, tagMeta.label)),
						tagLibraryCard()
					) : h(
						"details",
						{ key: group.id, "data-moss-config-group": group.id, style: group.id === "cooperativeMode" ? { ...styles.configGroup, ...styles.configGroupHighlight } : styles.configGroup },
						h("summary", { "data-moss-config-summary": group.id, style: { display: "flex", alignItems: "center", cursor: "pointer" } }, h("h3", { style: styles.configGroupTitle }, group.title)),
						group.items.length
							? group.id === "thresholds"
								? thresholdRowsNode(group.items)
								: h("div", { "data-moss-config-grid": true, style: { ...styles.configGrid, ...(Number(panelWidth) >= 720 ? styles.configGridWide : {}) } },
								group.items.map((item) => {
									const badge = configStateBadgeOf(item);
									const longText = item.kind === "text" && item.multiline === true;
									return h(
										"label",
										{ key: item.key, style: longText ? { ...styles.configField, ...styles.configFieldWide } : styles.configField, "data-moss-config-item": item.key },
										h(
											"span",
											{ style: styles.configFieldHead },
											h("span", { style: styles.configLabel }, item.label + (item.readonly && item.kind !== "tags" ? "（只读）" : "")),
											badge ? h("span", { "data-moss-config-state": badge.state, title: badge.title, style: { ...styles.configStateChip, color: badge.tone.fg, background: badge.tone.bg, borderColor: badge.tone.fg } }, badge.label) : null,
											item.description ? h("span", { "data-moss-config-info": item.key, title: item.description, "aria-label": item.description, style: styles.configInfo }, "ⓘ") : null,
											item.canRestore ? h("button", { type: "button", "data-moss-config-restore": item.key, title: `把「${item.label}」恢复成${baselineLabelOf(item)}值`, style: styles.configRestore, onClick: (event) => { event.preventDefault(); event.stopPropagation(); restoreField(item); } }, "恢复默认") : null
										),
										item.kind === "tags" ? h("div", { "data-moss-config-tags": item.key, style: { display: "flex", flexWrap: "wrap", gap: "6px" } }, (Array.isArray(item.tags) ? item.tags : []).map((tag) => h("span", { key: tag, style: { display: "inline-flex", alignItems: "center", padding: "2px 8px", borderRadius: "999px", fontSize: "12px", lineHeight: "18px", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.12))", border: "1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.25))" } }, tag))) : input(item),
										item.error ? h("span", { id: `${configFieldIdOf(item.key)}-error`, "data-moss-config-item-error": item.key, style: styles.configError }, item.error) : null,
										item.note ? h("span", { style: styles.configNote }, item.note) : null
									);
								})
							)
							: h("div", { "data-moss-config-empty-group": group.id, style: styles.configNote }, group.emptyText ?? "无可编辑项")
					)
				),
				view?.constraintRules && view.constraintRules.available !== false ? h("details", { "data-moss-config-group": "constraintRules", style: styles.configGroup },
					h("summary", { "data-moss-config-summary": "constraintRules", style: { display: "flex", alignItems: "center", cursor: "pointer" } }, h("h3", { style: styles.configGroupTitle }, "约束规则")),
					h("div", { style: styles.configNote, "data-moss-rule-note": true }, "按团队覆盖规则集文档里的启用状态；改回默认值会自动移除覆盖。切换后立即生效，无需重启 DSH。"),
					ruleError ? h("div", { role: "alert", "data-moss-rule-error": true, style: styles.listError }, ruleError) : null,
					(Array.isArray(view.constraintRules.rules) && view.constraintRules.rules.length)
						? h("div", { "data-moss-rule-list": true, style: { display: "grid", gap: "8px" } },
							view.constraintRules.rules.map((rule) => {
								const promptValue = typeof promptDraft[rule.ruleId] === "string" ? promptDraft[rule.ruleId] : (rule.promptText || "");
								const hasPromptDraft = typeof promptDraft[rule.ruleId] === "string" && promptDraft[rule.ruleId].length > 0;
								const actionLabelOf = (action) => action.label || ({ "moss.prompt.inject": "立刻提示", "moss.notify.send": "追加提示", "moss.timer.sync": "同步定时器", "moss.context.archive": "归档会话上下文", "moss.member.readyToRest": "清除准备休息标记", "moss.context.pruneToolResults": "裁剪旧工具结果", "moss.context.compact": "压缩上下文", "moss.attach.suggestPaths": "建议附加本地路径" }[action.type]) || action.type || "未指定";
								const actionList = Array.isArray(rule.actions) ? rule.actions : [];
								const actionSummary = actionList.length ? actionList.map(actionLabelOf).join("、") : (rule.disposition === "deny" ? "拒绝工具调用" : rule.disposition === "warn" ? "警告" : "放行并继续");
								const checkpointLabel = rule.checkpointLabel || ({ "turn/start": "轮次开始", "turn/end": "轮次结束", "tools/pre-execute": "工具开始（执行前）", "tools/post-execute": "工具结束（执行后）", "timer/tick": "定时巡检", "context/prepare": "上下文准备" }[rule.trigger]) || rule.trigger || "未指定";
								const editingPrompt = promptEditorRuleId === rule.ruleId;
								const ruleFieldLabelStyle = { color: "var(--dsw-alias-label-secondary,#555)" };
								const ruleFieldValueStyle = { color: "var(--dsw-alias-label-primary,#1a1a2e)", overflowWrap: "anywhere" };
								return h("div", { key: rule.ruleId, "data-moss-rule-item": rule.ruleId, style: { ...styles.configField, alignItems: "stretch", gap: "6px" } },
									h("label", { style: { display: "flex", flexDirection: "row", alignItems: "flex-start", gap: "8px" } },
										h("input", { type: "checkbox", "data-moss-rule-toggle": rule.ruleId, checked: rule.enabled === true, disabled: ruleBusy !== null, onChange: (event) => { void toggleConstraintRule(rule, event.target.checked === true); } }),
										h("span", { style: { display: "grid", gap: "4px", minWidth: 0, flex: "1 1 auto" } },
											h("span", { style: styles.configLabel }, rule.title || rule.ruleId),
											h("span", { style: styles.configNote, "data-moss-rule-meta": rule.ruleId }, [rule.ruleId, rule.overridden ? "已改（默认：" + (rule.enabledByDefault ? "开" : "关") + "）" : "默认"].filter(Boolean).join(" · ")),
											h("span", { "data-moss-rule-spec": rule.ruleId, style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "3px 8px", fontSize: "12px", lineHeight: "18px" } },
												h("span", { "data-moss-rule-field-label": "checkpoint", style: ruleFieldLabelStyle }, "检查点"),
												h("span", { "data-moss-rule-checkpoint": rule.ruleId, style: ruleFieldValueStyle }, checkpointLabel + "（" + (rule.trigger || "未指定") + "）"),
												h("span", { "data-moss-rule-field-label": "condition", style: ruleFieldLabelStyle }, "条件"),
												h("span", { "data-moss-rule-condition": rule.ruleId, style: ruleFieldValueStyle }, rule.conditionText || rule.description || rule.title || rule.ruleId),
												h("span", { "data-moss-rule-field-label": "action", style: ruleFieldLabelStyle }, "操作"),
												h("span", { "data-moss-rule-action-summary": rule.ruleId, style: { ...ruleFieldValueStyle, display: "inline-flex", flexDirection: "column", alignItems: "flex-start", gap: "2px", minWidth: 0 } },
													h("span", { "data-moss-rule-action-label": rule.ruleId, style: { fontWeight: 500 } }, actionSummary),
													rule.promptCustomizable === true ? h("span", { style: { fontWeight: 400, color: "var(--dsw-alias-label-secondary,#61666b)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } },
														h("span", { "data-moss-rule-action-content": rule.ruleId }, promptValue || rule.defaultPromptText || ""),
														h("button", { type: "button", "data-moss-rule-action-edit": rule.ruleId, "aria-expanded": editingPrompt ? "true" : "false", disabled: promptBusy !== null, style: styles.button, onClick: () => { setPromptEditorRuleId(editingPrompt ? null : rule.ruleId); setPromptNotice(null); } }, editingPrompt ? "收起" : "编辑")
													) : null
												)
											)
										)
									),
									rule.description ? h("div", { style: { ...styles.configNote, display: "none" }, "data-moss-rule-description": rule.ruleId }, rule.description) : null,
									rule.promptCustomizable === true && editingPrompt ? h("div", { "data-moss-rule-prompt": rule.ruleId, style: { display: "grid", gap: "4px", marginLeft: "24px" } },
										h("textarea", { "data-moss-rule-prompt-input": rule.ruleId, value: promptValue, placeholder: rule.defaultPromptText || "留空使用内置默认提示", rows: 3, disabled: promptBusy !== null, onChange: (event) => { const nextValue = event.target.value; setPromptDraft((previous) => ({ ...previous, [rule.ruleId]: nextValue })); setPromptNotice(null); }, style: { ...styles.configInput, ...styles.configTextareaWide, minHeight: "64px", resize: "vertical" } }),
										h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
											h("span", { style: styles.configNote, "data-moss-rule-prompt-state": rule.ruleId }, rule.promptOverridden === true ? "已定制" : "默认"),
											h("button", { type: "button", "data-moss-rule-prompt-save": rule.ruleId, disabled: promptBusy !== null, onClick: () => { void saveConstraintPrompt(rule, promptValue); } }, promptBusy === rule.ruleId ? "保存中…" : "保存文本"),
											(rule.promptOverridden === true || hasPromptDraft) ? h("button", { type: "button", "data-moss-rule-prompt-reset": rule.ruleId, disabled: promptBusy !== null, onClick: () => { void resetConstraintPrompt(rule); } }, "恢复默认") : null,
											promptNotice && promptNotice.startsWith(rule.ruleId + ":") ? h("span", { style: styles.configNote, "data-moss-rule-prompt-notice": rule.ruleId }, promptNotice.slice(rule.ruleId.length + 1)) : null
										)
									) : null
								);
							})
						)
						: h("div", { "data-moss-config-empty-group": "constraintRules", style: styles.configNote }, "规则集尚未发布")
				) : null,
				h("details", {
					"data-moss-config-effective-details": true, style: styles.configDetails,
				},
					h("summary", { style: styles.configSummary }, "生效配置与来源"),
					h("div", { "data-moss-config-effective": true, style: { ...styles.configTable, border: "none", padding: "8px 0 0" } },
						configEffectiveRowsOf(view).map((row) => h("div", { key: row.label, style: styles.configRow }, h("span", null, row.label), h("span", null, `生效：${row.effective}`), h("span", null, `配置：${row.config}`), h("span", { title: row.source }, `来源：${row.sourceLabel ?? row.source}`)))
					)
				),
				syncRows
					? h(
							"div",
							{ "data-moss-config-sync-result": true, style: styles.configTable },
							h("h3", { style: styles.configGroupTitle }, `复制结果（${syncRows.root}）`),
							syncRows.rows.map((row) => h("div", { key: row.name, "data-moss-config-sync-row": row.name, "data-moss-config-sync-status": row.status, style: styles.configRow }, h("span", null, row.name), h("span", null, row.label), h("span", null, row.detail)))
						)
					: null
			);
			return shellOf(bodyNode, footerNode, "root", `配置文件：${view.configPath}${view.exists ? "" : "（尚未创建）"}`, discardNode);
		}

		/** 旧版数据迁移提示（m327）：浮在输入框卡片内（conversation.input.overlay）并覆盖输入框，只看当前会话自己的工作区。
		 *  未选中会话（无 sessionId）时不请求也不渲染；旧板没有活跃未完成任务（或只有 meta/归档）时不提示；
		 *  旧板有活跃内容时出现；点击只向 leader 发一次固定提示，不导入不删除；发送成功或点「先继续输入」后收起并露出原输入框。 */
		function MigrationNoticeDock({ sessionId, useSessions }) {
			if (typeof useSessions === "function") return h(MigrationNoticeDockWithSessions, { sessionId, useSessions });
			return h(MigrationNoticeDockBody, { sessionId, enabled: true });
		}
		function MigrationNoticeDockWithSessions({ sessionId, useSessions }) {
			const preset = useSessions((state) => presetOfSessionState(state, sessionId));
			return h(MigrationNoticeDockBody, { sessionId, enabled: preset === "moss-team" });
		}
		function MigrationNoticeDockBody({ sessionId, enabled }) {
			const [state, setState] = React.useState({ phase: "idle", round: null, sending: false, sentRound: null, status: "", error: null });
			React.useEffect(() => {
				if (!sessionId || enabled !== true) { setState({ phase: "idle", round: null, sending: false, sentRound: null, status: "", error: null }); return undefined; }
				let alive = true;
				const controller = typeof AbortController === "function" ? new AbortController() : null;
				setState((previous) => ({ ...previous, phase: "loading", round: null, status: "", error: null }));
				fetch(`/moss-team/client/migration/notice?sessionId=${encodeURIComponent(sessionId)}`, { credentials: "same-origin", cache: "no-store", signal: controller?.signal })
					.then((response) => (response && response.status === 200 ? response.json().catch(() => null) : null))
					.then((body) => {
						if (!alive) return;
						if (!body || body.ok !== true || body.detected !== true || typeof body.round !== "string" || !body.round) { setState((previous) => ({ ...previous, phase: "hidden", round: null })); return; }
						setState((previous) => ({ ...previous, phase: "shown", round: body.round, status: previous.sentRound === body.round ? "已发送过：同一轮提示仅向 leader 发送一次；不会自动导入旧数据。" : "仅向 leader 发送一次固定提示；不会导入旧数据。", error: null }));
					})
					.catch(() => { if (alive) setState((previous) => ({ ...previous, phase: "hidden", round: null })); });
				return () => { alive = false; try { controller?.abort?.(); } catch { /* ignore */ } };
			}, [sessionId, enabled]);
			const rootRef = typeof React.useRef === "function" ? React.useRef(null) : null;
			const [cardHeight, setCardHeight] = React.useState(0);
			React.useEffect(() => {
				if (!sessionId || enabled !== true || state.phase !== "shown") return undefined;
				const measure = () => {
					try {
						const el = rootRef && rootRef.current;
						const anchor = el && typeof el.closest === "function" ? el.closest("[data-composer-overlay]") : null;
						const card = anchor ? anchor.parentElement : null;
						const next = card ? Math.max(0, card.clientHeight) : 0;
						setCardHeight((previous) => (previous === next ? previous : next));
					} catch { /* measurement is optional */ }
				};
				measure();
				let observer = null;
				try {
					const el = rootRef && rootRef.current;
					const anchor = el && typeof el.closest === "function" ? el.closest("[data-composer-overlay]") : null;
					const card = anchor ? anchor.parentElement : null;
					if (card && typeof ResizeObserver === "function") { observer = new ResizeObserver(measure); observer.observe(card); }
				} catch { /* optional */ }
			}, [sessionId, state.phase, enabled]);
			if (!sessionId || enabled !== true || state.phase !== "shown") return null;
			const send = async () => {
				if (state.sending || !state.round || state.sentRound === state.round) return;
				const round = state.round;
				setState((previous) => ({ ...previous, sending: true, status: "正在发送迁移提示给 leader…", error: null }));
				try {
					const response = await fetch("/moss-team/client/migration/notice/send", { method: "POST", credentials: "same-origin", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ round, sessionId }) });
					let body = null; try { body = await response.json(); } catch { body = null; }
					if (response && response.status === 200 && body && body.ok === true && body.sent === true && body.accepted !== false) {
						setState((previous) => ({ ...previous, phase: "hidden", sending: false, sentRound: round, status: body.deduplicated === true ? "已发送过：同一轮提示仅向 leader 发送一次；不会自动导入旧数据。" : "已发送给 leader：仅发送迁移提示，不会自动导入或出现旧数据。", error: null }));
						return;
					}
					const code = body && body.error && typeof body.error.code === "string" ? body.error.code : "";
					const text = code === "leader_unavailable" ? "leader 当前不在线或尚未绑定，提示未发送；请稍后重试。" : code === "no_legacy_data" ? "未检测到旧数据，无需发送；不会自动导入旧数据。" : code === "migration_round_changed" ? "旧数据摘要已变化，提示未发送；请等待刷新后重试。" : "发送失败，提示未发送；请稍后重试。";
					setState((previous) => ({ ...previous, sending: false, status: text, error: code || "send_failed" }));
				} catch {
					setState((previous) => ({ ...previous, sending: false, status: "发送失败，提示未发送；请稍后重试。", error: "network_unavailable" }));
				}
			};
			const sent = state.sentRound === state.round;
			const overlayStyle = cardHeight > 0 ? { height: `${cardHeight}px` } : { minHeight: "56px" };
			const noticeIcon = h("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false" },
				h("circle", { cx: 12, cy: 12, r: 9 }),
				h("path", { d: "M12 11v5" }),
				h("path", { d: "M12 7.5h.01" })
			);
			return h("div", { ref: rootRef, className: "moss-migration-notice", "data-moss-migration-notice": "true", "data-moss-migration-surface": "input-overlay", "data-moss-migration-session": sessionId, role: "status", style: overlayStyle },
				h("span", { className: "moss-migration-icon", "aria-hidden": "true" }, noticeIcon),
				h("span", { className: "moss-migration-copy" },
					h("span", { "data-moss-migration-text": "true", className: "moss-migration-title" }, state.error ? state.status : "检测到旧格式的活跃任务数据，是否开始迁移？"),
					h("span", { "data-moss-migration-hint": "true", className: "moss-migration-hint" }, "仅向 leader 发送迁移提示，不会自动导入或删除旧数据。")
				),
				h("span", { className: "moss-migration-actions" },
					h("button", { type: "button", "data-moss-migration-send": "true", className: "moss-migration-primary", disabled: state.sending || sent, onClick: () => { void send(); } }, state.sending ? "正在发送…" : "开始迁移"),
					h("button", { type: "button", "data-moss-migration-dismiss": "true", className: "moss-migration-ghost", disabled: state.sending, onClick: () => { setState((previous) => ({ ...previous, phase: "hidden" })); } }, "暂时忽略")
				)
			);
		}
		function WorkspaceClaimNoticeDock({ sessionId, useSessions }) {
			if (typeof useSessions === "function") return h(WorkspaceClaimNoticeDockWithSessions, { sessionId, useSessions });
			return h(WorkspaceClaimNoticeDockBody, { sessionId, enabled: true });
		}
		function WorkspaceClaimNoticeDockWithSessions({ sessionId, useSessions }) {
			const preset = useSessions((state) => presetOfSessionState(state, sessionId));
			return h(WorkspaceClaimNoticeDockBody, { sessionId, enabled: preset === "moss-team" });
		}
		function WorkspaceClaimNoticeDockBody({ sessionId, enabled = true }) {
			const [state, setState] = React.useState({ phase: "hidden", claim: null, error: null, busy: false });
			const dismissedKey = sessionId ? "moss.claim.dismissed:" + sessionId : "";
			const noticeRef = React.useRef(null);
			React.useEffect(() => {
				if (enabled !== true || state.phase === "hidden" || state.phase === "done") return undefined;
				const node = noticeRef.current;
				if (!node || typeof window === "undefined") return undefined;
				let host = node.parentElement;
				while (host && host !== document.body) {
					const position = window.getComputedStyle(host).position;
					if ((position === "relative" || position === "absolute") && host.getBoundingClientRect().height > 10) break;
					host = host.parentElement;
				}
				if (!host || host === document.body) return undefined;
				const sync = () => { const rect = host.getBoundingClientRect(); if (rect.height > 0) node.style.height = Math.round(rect.height) + "px"; };
				sync();
				const observer = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
				if (observer) observer.observe(host);
				window.addEventListener("resize", sync);
				return () => { if (observer) observer.disconnect(); window.removeEventListener("resize", sync); node.style.height = ""; };
			}, [enabled, state.phase]);
			React.useEffect(() => {
				if (!sessionId || enabled !== true) { setState({ phase: "hidden", claim: null, error: null, busy: false }); return undefined; }
				try { if (window.sessionStorage.getItem(dismissedKey) === "1") return undefined; } catch { /* ignore */ }
				let alive = true;
				const check = async () => {
					try {
						const response = await fetch(`/workspace-team/claim-state?sessionId=${encodeURIComponent(sessionId)}`, { credentials: "same-origin", cache: "no-store" });
						const body = response && response.status === 200 ? await response.json().catch(() => null) : null;
						if (!alive || !body) return;
						if (body.ok === true && body.enabled === true && body.bound === false && body.pendingClaim && Array.isArray(body.pendingClaim.candidates) && body.pendingClaim.candidates.length > 0) {
							setState((previous) => (previous.phase === "claiming" || previous.phase === "done" ? previous : { phase: "pending", claim: body.pendingClaim, error: null, busy: false }));
						} else if (body.ok === true && (body.bound === true || body.enabled !== true)) {
							setState((previous) => (previous.phase === "claiming" ? previous : { phase: "hidden", claim: null, error: null, busy: false }));
						}
					} catch { /* claim state polling is best effort */ }
				};
				void check();
				const timer = window.setInterval(() => { void check(); }, 15000);
				return () => { alive = false; window.clearInterval(timer); };
			}, [sessionId, dismissedKey, enabled]);
			if (enabled !== true || state.phase === "hidden" || state.phase === "done") return null;
			const claim = state.claim;
			const candidate = claim && Array.isArray(claim.candidates) ? claim.candidates[0] : null;
			if (!claim || !candidate || !candidate.teamId) return null;
			const decline = async () => {
				if (state.busy) return;
				setState((previous) => ({ ...previous, phase: "declining", busy: true, error: null }));
				try {
					const response = await fetch("/workspace-team/create-own", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ sessionId, workspaceRoot: claim.workspaceRoot || undefined }) });
					const body = await response.json().catch(() => null);
					if (response && response.ok && body && body.ok === true && body.created === true) {
						try { window.sessionStorage.setItem(dismissedKey, "1"); } catch { /* ignore */ }
						setState({ phase: "hidden", claim: null, error: null, busy: false });
						return;
					}
					const code = body && body.error && body.error.code ? body.error.code : "create_failed";
					setState((previous) => ({ ...previous, phase: "pending", busy: false, error: "新建面板失败：" + code }));
				} catch { setState((previous) => ({ ...previous, phase: "pending", busy: false, error: "新建面板失败：网络错误" })); }
			};
			const takeOver = async () => {
				if (state.busy) return;
				setState((previous) => ({ ...previous, phase: "claiming", busy: true, error: null }));
				try {
					const response = await fetch("/workspace-team/claim", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ sessionId, teamId: candidate.teamId, workspaceRoot: claim.workspaceRoot || undefined }) });
					const body = await response.json().catch(() => null);
					if (response && response.ok && body && body.ok === true) { setState({ phase: "done", claim: null, error: null, busy: false }); return; }
					const code = body && body.error && body.error.code ? body.error.code : "claim_failed";
					if (code === "already-claimed-by-self") { setState({ phase: "hidden", claim: null, error: null, busy: false }); return; }
					setState((previous) => ({ ...previous, phase: "pending", busy: false, error: "接手失败：" + code }));
				} catch { setState((previous) => ({ ...previous, phase: "pending", busy: false, error: "接手失败：网络错误" })); }
			};
			return h("div", { ref: noticeRef, className: "moss-migration-notice", "data-moss-claim-notice": "true", "data-moss-claim-surface": "input-overlay", "data-moss-claim-session": sessionId ?? "" },
				h("span", { className: "moss-migration-copy" },
					h("span", { className: "moss-migration-title", "data-moss-claim-text": "true" }, state.error ? state.error : "此目录有未接手的面板，是否接手？"),
					h("span", { className: "moss-migration-hint", "data-moss-claim-hint": "true" }, "接手后会把该面板归属转到当前会话并由 leader 接手；不接手则为当前会话新建独立面板，不绑定旧面板。")
				),
				h("span", { className: "moss-migration-actions" },
					h("button", { type: "button", "data-moss-claim-takeover": "true", className: "moss-migration-primary", disabled: state.busy, onClick: () => { void takeOver(); } }, state.phase === "claiming" ? "接手…" : "接手"),
					h("button", { type: "button", "data-moss-claim-dismiss": "true", className: "moss-migration-ghost", disabled: state.busy, onClick: () => { void decline(); } }, state.phase === "declining" ? "新建中…" : "不接手")
				)
			);
		}
		function fitMossSidebarLayout(layout, kind, width) {
			const minPx = 320;
			const maxPx = 520;
			if (!layout || !layout.nodes || typeof width !== "number" || width <= 0) return null;
			const panes = new Set();
			for (const node of Object.values(layout.nodes)) {
				if (!node || node.kind !== "pane" || (node.host ?? "dock") !== "dock" || !Array.isArray(node.tabs)) continue;
				if (node.tabs.some((tabId) => layout.tabs && layout.tabs[tabId] && layout.tabs[tabId].kind === kind)) panes.add(node.id);
			}
			if (panes.size === 0) return null;
			const locate = (id) => {
				const node = layout.nodes[id];
				if (!node) return null;
				if (node.kind === "pane") return panes.has(node.id) ? { pane: node.id } : null;
				if (node.kind !== "split" || !Array.isArray(node.children) || node.children.length < 2 || !Array.isArray(node.sizes)) return null;
				for (let index = 0; index < node.children.length; index += 1) {
					if (locate(node.children[index])) return { split: node, index };
				}
				return null;
			};
			const hit = locate(layout.rootId);
			if (!hit || !hit.split) return null;
			const split = hit.split;
			const axis = String(split.axis ?? "");
			if (!(axis === "x" || axis === "horizontal" || axis === "row")) return null;
			if (hit.index !== split.children.length - 1) return null;
			const current = split.sizes[hit.index];
			if (!(current > 0)) return null;
			const cap = Math.max(minPx, Math.min(maxPx, width * 0.5));
			const target = Math.max(minPx / width, Math.min(cap / width, current));
			if (Math.abs(target - current) < 0.01) return null;
			const rest = split.sizes.reduce((sum, value, index) => index === hit.index ? sum : sum + value, 0) || 1;
			return { splitId: split.id, sizes: split.sizes.map((value, index) => index === hit.index ? target : (value / rest) * (1 - target)) };
		}
		function installMossSidebarWidthFit(ctx) {
			if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
			const fit = () => {
				try {
					const right = ctx.sidebarRight ?? ctx.get?.("sidebarRight") ?? ctx.get?.("sidebar-right");
					const adopted = right && right.adopted;
					if (!adopted || typeof adopted.forEach !== "function") return;
					adopted.forEach((adoption, sessionId) => {
						try {
							const store = adoption && adoption.store;
							if (!store || !store.actions || typeof store.actions.resizeSplit !== "function" || typeof store.getSnapshot !== "function") return;
							const snapshot = store.getSnapshot();
							const surface = snapshot && snapshot.bySession ? snapshot.bySession[sessionId] : snapshot;
							const layout = surface && surface.layout ? surface.layout : snapshot;
							const next = fitMossSidebarLayout(layout, KIND, window.innerWidth);
							if (next) store.actions.resizeSplit(next.splitId, next.sizes);
						} catch { /* per-session layout adaptation is best effort */ }
					});
				} catch { /* host without sidebar right adoption map */ }
			};
			let timer = null;
			const schedule = () => { if (timer !== null) window.clearTimeout(timer); timer = window.setTimeout(() => { timer = null; fit(); }, 120); };
			window.addEventListener("resize", schedule);
			const kick = window.setTimeout(fit, 500);
			const kick2 = window.setTimeout(fit, 1500);
			return () => { window.removeEventListener("resize", schedule); if (timer !== null) window.clearTimeout(timer); window.clearTimeout(kick); window.clearTimeout(kick2); };
		}
		function apply(ctx, config = {}) {
			ensureLayoutStyles();
			cooperativeSnapshotRegistration = { status: "idle", error: null };
			try {
				registerCooperativeSnapshotConversation(ctx);
			} catch { /* optional conversation node contribution */ }
			// 面板内打开文件：拿右侧栏导航能力（inject 已有 sidebarRight；老壳子上退回 ctx.get）
			try {
				const right = ctx.sidebarRight ?? ctx.get?.("sidebarRight");
				previewBridge = right && typeof right.openResource === "function" ? { openResource: (address) => right.openResource(address) } : null;
			} catch {
				previewBridge = null;
			}
			try {
				ctx.effect(() => installMossSidebarWidthFit(ctx), "dsh-moss-tasks-ui: sidebar width fit");
			} catch { /* older shells without effect scopes */ }
			const slots = ctx.get("slots");
			if (slots === undefined) return;
			panelSettingsCtx = ctx;
			try {
				slots.inject("conversation.input.overlay", function* () {
					yield slots.register({
						name: "conversation.input.overlay",
						id: "moss-migration-notice",
						order: 5,
						inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : null })
					}, (slotProps) => h(MigrationNoticeDock, { sessionId: slotProps?.sessionId ?? null, useSessions: slotProps?.useSessions }));
					yield slots.register({
						name: "conversation.input.overlay",
						id: "moss-claim-notice",
						order: 6,
						inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : null })
					}, (slotProps) => h(WorkspaceClaimNoticeDock, { sessionId: slotProps?.sessionId ?? null, useSessions: slotProps?.useSessions }));
				});
			} catch { /* older shells without the conversation input overlay slot */ }

			slots.inject("main", function* () {
				yield slots.register({ name: "main", key: KIND }, Panel);
			});
			try {
				slots.inject(SESSION_PRESET_ICON_SLOT, function* () {
					yield slots.register({ name: SESSION_PRESET_ICON_SLOT, id: SESSION_PRESET_ICON_ID, order: 10 }, MossSessionPresetIcon);
				});
			} catch {}
			// 左侧导航里的【MOSS Team 任务】入口已删除（m0.63.78）：面板从右侧栏 tab 进入。

			const tabInjected = (sessionId, actions) => ({
				sessionId,
				actions,
				store: sessionId ? getSummaryStore(`session:${sessionId}`, sessionId) : undefined
			});
			slots.inject("sidebar.right.pane.tab", function* () {
				yield slots.register(
					{
						name: "sidebar.right.pane.tab",
						key: KIND,
						order: 100,
						inject: tabInjected
					},
					SessionPanel
				);
			});
			slots.inject("sidebar.right.pane.tab.title", function* () {
				yield slots.register({ name: "sidebar.right.pane.tab.title", key: KIND, order: 100 }, TabTitle);
			});
			try {
				slots.inject("sidebar.right.tab.guide.entry", function* () {
					yield slots.register({ name: "sidebar.right.tab.guide.entry", key: KIND, order: 100 }, MossGuideEntry);
				});
			} catch {}

			// m0.63.382：会话行「…」菜单里的「重置会话」+ 它打开的两道闸确认框。
			// 菜单项挂在 ui-workspace 声明的槽位上（本插件 client.inject 已声明这条边）。
			slots.inject("sidebar.workspaces.session.menu.item", function* () {
				yield slots.register({ name: "sidebar.workspaces.session.menu.item", id: RESET_SLOT_ID, order: 425 }, SessionResetMenuItem);
			});
			slots.inject("shell.overlay", function* () {
				yield slots.register({ name: "shell.overlay", id: RESET_SLOT_ID, order: 500 }, () => h(SessionResetDialog, { ctx }));
			});
			try {
				slots.inject(SESSION_ROW_BRIDGE_SLOT, function* () {
					const disposeBridge = slots.register({ name: SESSION_ROW_BRIDGE_SLOT, id: SESSION_ROW_BRIDGE_ID, order: SESSION_ROW_BRIDGE_ORDER }, SessionRowPresetBridge);
					sessionRowBridgeRegistered = true;
					yield () => {
						try { if (typeof disposeBridge === "function") disposeBridge(); } finally { sessionRowBridgeRegistered = false; }
					};
				});
			} catch {}

			const rightTabs = ctx.get("sidebarRightTabs");
			if (rightTabs && typeof rightTabs.register === "function") {
				ctx.effect(
					() =>
						rightTabs.register({
							id: KIND,
							kind: KIND,
							priority: "extension",
							// m0.122 续：点附件会 openResource 打开预览 tab —— 宿主的 TabSlot 只给声明了
							// `keepMounted` 的类型保留正文（sidebar-right 的 `retained` 判据），否则切 tab 就卸载，
							// 面板的选中节点与详情抽屉（useState）随之丢失，看起来像「侧边被关掉」。
							keepMounted: true,
							title: () => "MOSS Team",
							guide: [
								{
									id: KIND,
									order: 100,
									title: () => "MOSS Team",
									description: () => "查看任务计数与列表",
									// guide entry 支持 icon（不传时 DSH 用内置 CubeGlyph），任务面板与设置导航共用 moss-team 透明填充 M
									icon: MossGlyph
								}
							]
						}),
					"dsh-moss-tasks-ui: sidebar tab type"
				);
			}

			// m0.62.16：删掉「按会话自动打开」。原因是右侧栏的 openContent 第一步就是 planSetExpanded(true)，
			// 没有任何参数能关（revealIfOpened 只作用于非 page 分支，我们这个 tab 永远是 page —— 见 analyst 结论），
			// 于是自动打开 = 无条件展开右侧栏 = 挤窄中栏、把会话内视图 tab 条挤到折叠。
			// 现在面板只由用户手动打开：右侧栏 tab 的「+」列表里那个 guide 入口（左侧导航项已删除，m0.63.78）。

			const registerTeamModelSettings = (scope) => {
				const target = scope ?? ctx;
				const serviceOf = (obj, name) => {
					if (!obj) return null;
					let value = null;
					try { if (typeof obj.get === "function") value = obj.get(name); } catch { value = null; }
					if (value !== undefined && value !== null) return value;
					try { return obj[name] ?? null; } catch { return null; }
				};
				const readService = (name) => serviceOf(target, name) ?? (target !== ctx ? serviceOf(ctx, name) : null);
				const slots = readService("slots");
				if (!slots || typeof slots.inject !== "function") return;
				const sessions = readService("sessions");
				const runtime = { sessions, modelDirectories: null, remote: null };
				slots.inject(TEAM_MODEL_SLOT, function* () {
					yield slots.register({
						name: TEAM_MODEL_SLOT,
						id: TEAM_MODEL_SLOT_ID,
						order: 40,
						label: "团队模型设置",
						inject: () => ({ runtime })
					}, (slotProps) => h(TeamModelSettingsButton, { sessionId: slotProps?.sessionId ?? null, runtime: slotProps?.runtime ?? runtime }));
				});
				if (target === ctx && typeof ctx.inject === "function") {
					try {
						ctx.inject(["modelDirectories", "remote", "remote.models", "remote.session", "remote.subagents"], (modelScope) => {
							const injected = modelScope ?? ctx;
							runtime.modelDirectories = serviceOf(injected, "modelDirectories") ?? serviceOf(ctx, "modelDirectories");
							runtime.remote = serviceOf(injected, "remote") ?? serviceOf(ctx, "remote");
						});
					} catch {}
				}
			};
			try { registerTeamModelSettings(ctx); } catch {}
		}

		exports.apply = apply;
		exports.inject = inject;
		// 单测用的纯函数出口（不改运行时行为）
		exports.__test = { archivePlanOf, removePlanOf, blockPlanOf, completePlanOf, getSummaryStore, DISCUSSION_ENDPOINT, DISCUSSION_ANSWER_ENDPOINT, DISCUSSION_SUBMIT_ENDPOINT, DISCUSSION_FIXED_RESULT_TEXT, DISCUSSION_SUBMIT_USER_TEXT, DISCUSSION_SUBMISSION_NOTIFY_KEY, MOSS_DISCUSSION_CSS, discussionBadgeTextOf, discussionLabelOfMode, discussionProgressOf, discussionItemProcessedOf, discussionBoardViewOf, discussionOptionDecisionOf, discussionOptionDecisionLabelOf, discussionDisplayStateLabelOf, discussionDraftFromAnswerOf, discussionDraftKeyOf, discussionSelectedOptionsOf, discussionDraftSignatureOf, discussionDraftDirtyOf, discussionSavedAnswerTextOf, discussionLeaderDispositionTextOf, discussionDraftValidateOf, discussionAnswerPayloadOf, discussionPreparePayloadOf, discussionSubmitPayloadOf, discussionBatchSignatureOf, discussionSubmitErrorTextOf, discussionActionAvailabilityOf, discussionRequestNonRetryableOf, discussionRequestErrorTextOf, discussionAnswerErrorTextOf, discussionNotifyTextOf, discussionFetchOf, createDiscussionStore, discussionStore, useDiscussionStateOf, discussionEntryPlanOf, DiscussionBoardDialog, cooperativeRootIdOf, cooperativeRemainingMsOf, cooperativeRequestOf, COOPERATIVE_DEFAULT_TTL_MS, ACTIVITY_FILTER_TONES, activityToneOf, MOSS_LIST_TOOLBAR_CSS, MOSS_EVENTS_FILTER_CSS, MOSS_COOPERATIVE_CSS, MOSS_TEAM_TRIGGER_HOVER_CSS, TEAM_MODEL_SLOT, TEAM_MODEL_SLOT_ID, TEAM_MODEL_TITLE_ID, TEAM_MODEL_PANEL_ID, TEAM_MODEL_MODES, TeamModelSettingsButton, TeamModelSettingsDialog, teamModelStyles, teamModelNonEmptyStringOf, teamModelSelectionOf, teamModelRouteKeyOf, teamModelChoiceOfKey, teamModelRouteTextOf, teamModelRemoteErrorTextOf, teamModelSelectionEqualsOf, teamModelPolicyOf, teamModelRolePolicyOf, teamModelPolicyEqualsOf, teamModelPolicyRequestOf, teamModelListSnapshotOf, teamModelProjectionValueOf, teamModelCurrentOf, teamModelSettingsVisibleOf, teamModelMembersOf, teamModelCatalogOf, teamModelEffectiveSelectionOf, teamModelCurrentMapOf, teamModelDraftMapOf, teamModelUnifiedMemberSelectionOf, teamModelChangePlanOf, teamModelMemberModeTextOf, ATTACHMENT_INFO_PANEL_ID, attachmentViewerInfoSummaryOf, attachmentViewerTouchMovePlanOf, AttachmentViewer, attachmentViewerKindOf, attachmentViewerTypeLabelOf, attachmentViewerItemsOf, attachmentViewUrlOf, fetchAttachmentView, attachmentViewerInfoOf, attachmentViewerMetadataRowsOf, attachmentViewerClampScaleOf, attachmentViewerRotateOf, attachmentViewerBaseSizeOf, attachmentViewerPanBoundsOf, attachmentViewerClampPanOf, attachmentViewerResetTransformOf, attachmentViewerWheelFactorOf, attachmentViewerWheelZoomOf, attachmentViewerZoomToOf, attachmentViewerDoubleClickOf, CONFIG_ENDPOINT, SETTINGS_SECTION_SPEC, SettingsSection, MossGlyph, MOSS_GLYPH_LIGHT, MOSS_GLYPH_DARK, MOSS_GLYPH_FILL, MOSS_GLYPH_CSS, MOSS_ACTIVITY_FILTER_CSS, MOSS_H5_CSS, ACTIVITY_MENU_METRICS, ensureLayoutStyles, FLOW_TOOLTIP_SPEC, flowTooltipPlacementOf, flowTipStore, currentPanelSessionIdOf, configDraftOf, configFormGroupsOf, configPayloadOf, configDraftWith, syncResultRowsOf, configRestartHintOf, configEffectiveRowsOf, CONFIG_RESTART_NOTE, CONFIG_FIELD_STATES, CONFIG_LEAVE_MESSAGE, CONFIG_DISCARD_PROMPT, configRawDraftValueOf, configDraftValueOf, configBuiltinDraftOf, configStateOf, configStateBadgeOf, configDirtyOf, configDiscardRequestOf, configFieldIdOf, configInputPropsOf, configFieldErrorOf, configFirstErrorKeyOf, focusConfigField, jumpToConfigField, configErrorJumpOf, styles, color, FONT_SIZE, LINE_HEIGHT, renderInlineMarkdown, renderMarkdownBlocks, reasonViewportOf, REASON_MAX_HEIGHT_PX, boardSessionParam, detailSessionOf, SummaryView, panelPresetPlan, archiveRequestOf, presetOfSessionState, PANEL_PRESETS, swipeShouldClose, drawerDragStyleOf, createDrawerHistory, TOUCH_MIN, SWIPE_CLOSE_PX, DEFAULT_KIND_LABELS, WORK_KINDS, kindLabelTableOf, kindLabelOf, rowHandlersOf, fetchDetail, refOpenPlanOf, sessionFileAddress, bindPreviewBridge: (bridge) => { previewBridge = bridge; }, detailLayoutOf, TaskList, drawerWidthOf, LIST_MIN_W, drawerCaptureStyleOf, drawerCardStyleOf, drawerShellOf, nextSelection, panelBodyStyle: styles.body, formatBytes, formatTime, localTimePartsOf, formatLocalDateTimeOf, formatLocalTimeOf, localDateStampOf, refNameOf, refPathOf, refPathsOf, DetailDrawer, DRAWER_SECTIONS, FILTERS, ACTIVITY_FILTER_OPTIONS, ACTIVITY_FILTERS, ACTIVITY_FILTER_IDS, normalizeActivityFilters, toggleActivityFilter, activityFilterLabelOf, activityTriggerLabelOf, activitySelectionMatches, matchesActivitySelection, activityFilterCountOf, matchesFilterNode, autoOpenAncestorsOf, DEFAULT_VIEW, normalizeViewOf, STATUS_LABELS, PANEL_STATUS_QUERY, reviewLabelOf, statusTextOf, statusWordOf, stageLabelOf, flowStagesOf, flowTrailTextOf, flowTrailOf, flowMarkOf, FlowIcon, FlowTrailMark, eventStageTextsOf, streamStageOf, EVENT_STAGE_UNKNOWN, EVENT_STAGE_UNKNOWN_REASONS, eventStageUnknownOf, recordsOf, roleOf, isActiveRow, statusCellBlankOf, statusCellKindOf, isContainerNode, progressOf, STATUS_BADGE_MIN_WIDTH, HERO_GRID_MIN_WIDTH, REVIEW_DECISION_LABELS, boardTraitsOf, isKnownStatusOf, statusToneOf, KNOWN_STATUSES, BLOCKED_FIELD_ALIASES, UNKNOWN_STATUS_TONE, SHEET_ENTER_TRANSFORM, SHEET_OPEN_TRANSFORM, isQueuedNode, isSettledNode, canArchiveNode, RECORD_TYPE_META, OTHER_EVENT_META, REASON_OPTIONAL_TYPES, recordMetaOf, recordsOf, eventsPageOfDetail, withMoreEvents, needsUserOf, userNeedMarkOf, nextReviewerOptionsOf, isRemovedNode, eventRowOf, eventStreamBodyOf, eventStreamNoteOf, EventStreamView, EVENT_VIEW_TYPES, EVENT_TYPE_FILTER_OPTIONS, EVENT_TYPE_FILTER_IDS, normalizeEventTypeFilters, eventTypeFilterOptionOf, toggleEventTypeFilter, eventTypeQueryOf, eventTypeFilterSummaryOf, reportMarkOf, blockReasonFromEvents, timeTextOf, blockedByTextOf, blockMarkOf, delayMarkOf, delayedRemainingTextOf, mailboxMarkOf, isMailboxNode, MailboxIcon, BlockIcon, UserIcon, USER_TONE, BLOCK_TONE, QUEUED_TONE, MAILBOX_TONE, MAILBOX_MARK_CSS, EXECUTOR_ICON_SIZE, STATUS_ICON_SIZE, STATUS_INLINE_ICON_SIZE, USER_ICON_SIZE, REVIEW_TONE, REVIEWED, REVIEWED_LABELS, reviewedOf, isPendingReview, reviewToneOf, reviewStateTextOf, lastAcceptOf, rejectReasonAppendOf, reviewDialogOf, reviewActionOf, selfTimeOf, effectiveTimesOf, sortByEffectiveTime, PanelBoundary, SessionPanel, SessionPanelBody, resetGateOf, resetPlanTextOf, resetErrorTextOf, resetPartialTextOf, shouldAutoCloseReset, RESET_AUTOCLOSE_MS, resetRequestOf: resetRequestSnapshot, requestSessionReset, dismissSessionReset, SessionResetMenuItem, SessionResetDialog, RESET_GATE_TEXT, RESET_ENDPOINTS: { state: RESET_STATE_ENDPOINT, preview: RESET_DRYRUN_ENDPOINT, exec: RESET_ENDPOINT }, RESET_SLOT_ID, listSectionOf, listColumnsOf, listColumnsFor, listHeadersOf, listGridTemplateOf, listTitleShareOf, listStatusPlacementOf, LIST_STATUS_COLLAPSE_MAX_PX, LIST_INLINE_FULL_LABEL_MIN_PX, inlineFullLabelOf, LIST_COLUMN_SETS, LIST_GAP_PX, LIST_COLUMN_PX, listLayoutOf };
		Object.assign(exports.__test, { MOSS_ATTACHMENT_TAGS_CSS, MOSS_ATTACHMENT_MARKDOWN_CSS, MOSS_MARKDOWN_LABELS, hostMarkdownTextOf, attachmentMarkdownAssetPathOf, attachmentMarkdownAssetOriginOf, attachmentMarkdownAssetUrlOf, attachmentDisplayFileNameOf, normalizedAttachmentPathKeyOf, attachmentRefsDisplayLabelsOf, attachmentDisplayModelOf, ATTACHMENT_TAG_BUILTINS, attachmentTagStringListOf, attachmentTagLibraryViewOf, attachmentTagLibraryMetaOf, attachmentTagInputErrorOf, attachmentTagChipOf, attachmentReadonlyTagsOf, menuPlacementOf, menuOwnsEventTarget, liveMenuAnchorOf, restoreMenuTriggerFocus, PanelPortalContext, CONFIG_MANAGED_SECTIONS, configDirtyOf, configBuiltinDraftOf, fetchAttachments, SESSION_PRESET_ICON_SLOT, SESSION_PRESET_ICON_ID, SESSION_ROW_BRIDGE_SLOT, SESSION_ROW_BRIDGE_ID, SESSION_ROW_BRIDGE_ORDER, SESSION_PRESET_ICON_LABEL, SESSION_PRESET_ICON_STYLE, SESSION_BRIDGE_ICON_STYLE, SESSION_BRIDGE_SVG_STYLE, MOSS_SESSION_ICON_CSS, MOSS_GLYPH_PATH_D, MOSS_TEAM_WORDMARK_TEXT, MOSS_TEAM_WORDMARK_SOLID_LIGHT, MOSS_TEAM_WORDMARK_SOLID_DARK, MOSS_TEAM_WORDMARK_GRADIENT_LIGHT, MOSS_TEAM_WORDMARK_GRADIENT_LIGHT_HOVER, MOSS_TEAM_WORDMARK_GRADIENT_DARK, MOSS_TEAM_WORDMARK_GRADIENT_DARK_HOVER, MOSS_TEAM_WORDMARK_CSS, MOSS_RESET_CSS, MOSS_COOPERATIVE_FEEDBACK_CSS, COOPERATIVE_FEEDBACK_MS, COOPERATIVE_FEEDBACK_ON_TEXT, COOPERATIVE_FEEDBACK_OFF_TEXT, cooperativeFeedbackOf, COOPERATIVE_SNAPSHOT_SOURCE_KIND, COOPERATIVE_SNAPSHOT_NODE_KIND, COOPERATIVE_SNAPSHOT_CONTEXT_ID, COOPERATIVE_SNAPSHOT_DEFINITION, cooperativeSnapshotSurfaceKindOf, cooperativeSnapshotFormOf, cooperativeSnapshotStateOfEvent, cooperativeSnapshotReplacementOf, cooperativeSnapshotOf, cooperativeViewNodeOf, cooperativeConversationServiceOf, registerCooperativeSnapshotConversation, cooperativeSnapshotRegistrationOf, RESET_REASON_LABELS, RESET_MEMBER_FALLBACK, resetStyles, resetShortIdOf, resetMemberOf, resetArchiveFailureOf, resetResultScrollTopOf, resetPartialOf, mossTeamSessionIdKeyOf, mossTeamSessionIdsOf, createMossSessionBridgeIcon, createMossTeamWordmark, isBridgeSessionWordmark, createMossSessionRowController, SessionRowPresetBridge, SessionRowPresetBridgeWithSessions, MossSessionPresetIcon, MossSessionPresetIconWithSessions, MossSessionPresetIconMark });
		Object.assign(exports.__test, { COMMANDER_ENDPOINT, LEADER_MODE_ENDPOINT, COMMANDER_REFRESH_MIN_MS, COMMANDER_WHITELIST_FALLBACK, HERO_BLACKLIST_FALLBACK, TEAM_MODEL_TRIGGER_ATTR, MOSS_COMMANDER_CSS, commanderErrorOf, commanderEmptyStateOf, commanderStateIsOnOf, commanderStateIsHeroOf, leaderModeOf, commanderStateRequestOf, leaderModeStateRequestOf, heroBlacklistTextOf, createCommanderStore, commanderStore, useCommanderStateOf, commanderWhitelistTextOf, CommanderModePanel, LeaderModePanel });
		Object.assign(exports.__test, { TaskList, SummaryView, taskUserErrorTextOf, TASK_ERROR_TEXT, DISCUSSION_ACTION_HINTS, discussionActionHintOf, discussionOtherDescriptionOf, discussionDraftAnswerTextOf, discussionDraftAutoCollapseOf, discussionDraftUpdatePlanOf });
		return module.exports;
	}
});
