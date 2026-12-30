window.__ModuleLoader__.load({
	id: "@moss-team/dsh-adapter",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const inject = ["conversation", "sessions", "slots", "sidebarRightTabs"];
		const DEFAULT_REASON = "MOSS 服务不可用或未就绪，已暂停 leader 输入；正在重试…";
		const TIMEOUT_REASON = "MOSS 服务健康检查超时，已暂停 leader 输入；正在重试…";
		const VERIFY_REASON = "MOSS 正在校验授权状态，已暂停 leader 输入…";
		const AUTHORITY_REASON = "MOSS 授权状态尚未确认，已暂停 leader 输入；正在重新校验…";
		const OWN_REASONS = new Set([DEFAULT_REASON, TIMEOUT_REASON, VERIFY_REASON, AUTHORITY_REASON]);
		const num = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
		function mossRequestCurrent(alive, requestId, latestId, epoch, currentEpoch) {
			return alive === true && requestId === latestId && epoch === currentEpoch;
		}

		function createGate({ sessionId, blocks, config, getFetch = () => globalThis.fetch }) {
			sessionId = typeof sessionId === "string" ? sessionId : String(sessionId);
			const healthUrl = typeof config.healthUrl === "string" && config.healthUrl ? config.healthUrl : "/moss-team/client/health";
			const authorityUrl = typeof config.authorityUrl === "string" && config.authorityUrl ? config.authorityUrl : "/moss-team/client/authority";
			const intervalMs = num(config.intervalMs, 5000);
			const failureIntervalMs = num(config.failureIntervalMs, 1000);
			const maxBackoffMs = num(config.maxBackoffMs, 30000);
			const fetchTimeoutMs = num(config.fetchTimeoutMs, 2000);
			const stableSuccesses = Math.max(1, Math.floor(num(config.stableSuccesses, 2)));
			const expectedRole = typeof config.expectedRole === "string" && config.expectedRole ? config.expectedRole : "leader";
			const state = { sessionId, healthUrl, authorityUrl, expectedRole, lastAuthorityRole: null, blocked: false, blockedCode: "verifying", successes: 0, failures: 0, timer: null, stopped: false, lastCheckAtMs: null, lastCode: "verifying", checks: 0, lastError: null, ownsBlock: false, foreignBlock: false };
			const readCurrentBlock = () => {
				try {
					if (blocks && typeof blocks.storeFor === "function") {
						const store = blocks.storeFor(sessionId);
						if (store && typeof store.getSnapshot === "function") return { observable: true, block: store.getSnapshot() };
					}
				} catch { /* registry shape may be unavailable */ }
				return { observable: false, block: undefined };
			};
			const ours = (block) => Boolean(block && typeof block.reason === "string" && OWN_REASONS.has(block.reason));
			const setBlocked = (code, reason) => {
				state.blocked = true;
				state.blockedCode = code;
				state.lastCode = code;
				const current = readCurrentBlock();
				if (current.observable && current.block && !ours(current.block)) {
					state.foreignBlock = true;
					return;
				}
				try {
					blocks.set(sessionId, { reason });
					state.ownsBlock = true;
					state.foreignBlock = false;
				} catch { /* reported through state */ }
			};
			const clearBlocked = () => {
				state.blocked = false;
				state.blockedCode = null;
				state.lastCode = "ready";
				const current = readCurrentBlock();
				if (current.observable) {
					if (!current.block) { state.ownsBlock = false; state.foreignBlock = false; return; }
					if (!ours(current.block)) { state.foreignBlock = true; return; }
					try {
						blocks.set(sessionId, undefined);
						state.ownsBlock = false;
						state.foreignBlock = false;
					} catch { /* reported through state */ }
					return;
				}
				if (!state.ownsBlock) return;
				try { blocks.set(sessionId, undefined); } catch { /* reported through state */ }
				state.ownsBlock = false;
			};
			const schedule = (delay) => {
				if (state.stopped) return;
				if (state.timer) clearTimeout(state.timer);
				state.timer = setTimeout(() => { state.timer = null; void check(); }, Math.max(10, delay));
			};
			const scheduleFailure = () => schedule(Math.min(maxBackoffMs, failureIntervalMs * (2 ** Math.min(6, Math.max(0, state.failures - 1)))));
			const fetchWithTimeout = async (url) => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
				try { return await getFetch()(url, { method: "GET", headers: { accept: "application/json" }, signal: controller.signal, credentials: "same-origin" }); }
				finally { clearTimeout(timer); }
			};
			const check = async () => {
				if (state.stopped) return;
				state.checks += 1;
				state.lastCheckAtMs = Date.now();
				let healthReady = false;
				let healthCode = "health_unreachable";
				try {
					const response = await fetchWithTimeout(state.healthUrl);
					let body = null;
					try { body = await response.json(); } catch { body = null; }
					healthReady = response.status === 200 && body && body.status === "ready";
					if (!healthReady) healthCode = (body && body.code) || "health_http_" + response.status;
				} catch (error) {
					healthCode = error && error.name === "AbortError" ? "health_timeout" : "health_unreachable";
					state.lastError = String(error && error.message || error);
				}
				if (state.stopped) return;
				if (!healthReady) {
					state.successes = 0;
					state.failures += 1;
					setBlocked(healthCode, healthCode === "health_timeout" ? TIMEOUT_REASON : DEFAULT_REASON);
					scheduleFailure();
					return;
				}
				let verified = false;
				let verifyCode = "authority_unverified";
				try {
					const response = await fetchWithTimeout(state.authorityUrl + "?sessionId=" + encodeURIComponent(sessionId));
					let body = null;
					try { body = await response.json(); } catch { body = null; }
					state.lastAuthorityRole = body && body.role != null ? String(body.role) : null;
					if (!(response.status === 200 && body)) verifyCode = "authority_http_" + response.status;
					else if (body.sessionId !== sessionId) verifyCode = "binding_session_mismatch";
					else if (body.role !== expectedRole) verifyCode = "binding_role_mismatch";
					else if (body.initialized !== true || body.authorizable !== true) verifyCode = body.code || "authority_not_authorizable";
					else if (!Number.isInteger(body.authoritySeq) || body.authoritySeq <= 0 || !Number.isInteger(body.leaderEpoch) || body.leaderEpoch <= 0) verifyCode = "authority_snapshot_incomplete";
					else if (typeof body.leaderSessionId !== "string" || !body.leaderSessionId) verifyCode = "authority_unbound";
					else if (expectedRole === "leader" && body.leaderSessionId !== sessionId) verifyCode = "leader_session_changed";
					else verified = true;
				} catch (error) {
					verifyCode = error && error.name === "AbortError" ? "authority_timeout" : "authority_unreachable";
					state.lastError = String(error && error.message || error);
				}
				if (state.stopped) return;
				if (!verified) {
					state.successes = 0;
					state.failures += 1;
					setBlocked(verifyCode, AUTHORITY_REASON);
					scheduleFailure();
					return;
				}
				state.failures = 0;
				state.successes += 1;
				if (state.successes >= stableSuccesses) clearBlocked();
				else if (!state.blocked) setBlocked("verifying", VERIFY_REASON);
				schedule(intervalMs);
			};
			const start = () => {
				if (!state.blocked) setBlocked("verifying", VERIFY_REASON);
				void check();
			};
			const refresh = () => { void check(); };
			const stop = () => {
				const active = !state.stopped;
				state.stopped = true;
				if (state.timer) clearTimeout(state.timer);
				state.timer = null;
				if (active && (state.blocked || state.ownsBlock)) clearBlocked();
			};
			return { state, start, refresh, stop };
		}

		function apply(ctx, config = {}) {
			const conversation = ctx.conversation || (typeof ctx.get === "function" ? ctx.get("conversation") : undefined);
			const blocks = conversation && conversation.blocks;
			if (!blocks || typeof blocks.set !== "function") throw new Error("MOSS client gate: ctx.conversation.blocks.set unavailable");
			const sessions = ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : undefined);
			const gates = new Map();
			const leadersUrl = typeof config.leadersUrl === "string" && config.leadersUrl ? config.leadersUrl : "/moss-team/client/leader-sessions";
			const leaderPollMs = num(config.leaderPollMs, 1000);
			const fetchTimeoutMs = num(config.fetchTimeoutMs, 2000);
			let remoteIds = null;
			let scanBusy = false;
			const explicitIds = () => {
				const ids = new Set();
				if (typeof config.leaderSessionId === "string" && config.leaderSessionId) ids.add(config.leaderSessionId);
				if (Array.isArray(config.leaderSessionIds)) for (const id of config.leaderSessionIds) if (typeof id === "string" && id) ids.add(id);
				return ids;
			};
			const listedIds = () => {
				try {
					const snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === "function" ? sessions.list.getSnapshot() : null;
					if (snapshot && Array.isArray(snapshot.ids)) {
						const ids = new Set();
						for (const id of snapshot.ids) { const value = String(id ?? ""); if (value) ids.add(value); }
						return ids;
					}
				} catch { /* list unavailable until boot completes */ }
				return null;
			};
			const fetchRemoteLeaders = async () => {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
				try {
					const response = await globalThis.fetch(leadersUrl, { method: "GET", headers: { accept: "application/json" }, signal: controller.signal, credentials: "same-origin" });
					if (response.status !== 200) return null;
					let body = null;
					try { body = await response.json(); } catch { return null; }
					const raw = body && Array.isArray(body.leaders) ? body.leaders : body && Array.isArray(body.leaderSessionIds) ? body.leaderSessionIds : null;
					if (!raw) return null;
					const ids = new Set();
					for (const id of raw) if (typeof id === "string" && id) ids.add(id);
					return ids;
				} catch { return null; }
				finally { clearTimeout(timer); }
			};
			const scan = async () => {
				if (scanBusy) return;
				scanBusy = true;
				try {
					const remote = await fetchRemoteLeaders();
					if (remote !== null) remoteIds = remote;
					const trusted = explicitIds();
					if (remoteIds !== null) for (const id of remoteIds) trusted.add(id);
					const listed = listedIds();
					const desired = new Set();
					for (const id of trusted) if (!listed || listed.has(id)) desired.add(id);
					for (const [id, gate] of [...gates.entries()]) {
						if (desired.has(id)) continue;
						gates.delete(id);
						gate.stop();
					}
					for (const id of desired) {
						if (gates.has(id)) continue;
						const gate = createGate({ sessionId: id, blocks, config });
						gates.set(id, gate);
						gate.start();
					}
				} finally { scanBusy = false; }
			};
			const poll = setInterval(() => { void scan(); }, Math.max(100, leaderPollMs));
			void scan();
			let unsubscribe = null;
			try {
				if (sessions && sessions.list && typeof sessions.list.subscribe === "function") {
					unsubscribe = sessions.list.subscribe(() => { void scan(); });
					if (typeof unsubscribe !== "function") unsubscribe = null;
				}
			} catch { unsubscribe = null; }
			const refreshVisible = () => {
				void scan();
				for (const gate of gates.values()) gate.refresh();
			};
			const cleanup = () => {
				clearInterval(poll);
				try { unsubscribe?.(); } catch { /* best effort */ }
				for (const gate of gates.values()) gate.stop();
				gates.clear();
			};
			if (typeof ctx.effect === "function") ctx.effect(() => cleanup, "moss-team:s1b-client-gate");
			else ctx.on?.("dispose", cleanup);
			try {
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
					window.addEventListener("focus", refreshVisible);
					document?.addEventListener?.("visibilitychange", () => { if (!document.hidden) refreshVisible(); });
				}
			} catch { /* optional browser hooks */ }
			const api = { gates, scan, configKeys: Object.keys(config || {}), currentLeaderIds: () => [...gates.keys()] };
			try { globalThis.__MOSS_CLIENT_GATE__ = api; } catch { /* diagnostics only */ }
			try { mountDshUi(ctx); } catch { /* optional DSH UI slots */ }
			return api;
		}

		const MOSS_UI_CSS = ".moss-leader-glyph{display:inline-flex;align-items:center;justify-content:center;line-height:0;flex:none}\n.moss-leader-glyph svg{display:block;overflow:visible}\n.moss-leader-glyph .moss-glyph-burn{display:none}\n.moss-leader-glyph-commander .moss-glyph-burn{display:block;stroke-linecap:round;opacity:0}\n.moss-leader-glyph-commander .moss-glyph-burn-trail{stroke:#A78BFA;stroke-width:2.4;opacity:.55;stroke-dasharray:18 82;animation:moss-glyph-burn 2.4s linear infinite}\n.moss-leader-glyph-commander .moss-glyph-burn-head{stroke:#67E8F9;stroke-width:2.6;stroke-dasharray:6 94;animation:moss-glyph-burn 2.4s linear infinite}\n.moss-leader-glyph-hero .moss-glyph-ink{display:none}\n.moss-leader-glyph-hero .moss-glyph-hero-fill{fill-opacity:1}\n.moss-leader-glyph-hero .moss-glyph-hero-edge{stroke-width:2.2;stroke-linecap:round;stroke-dasharray:26 74;animation:moss-glyph-hero-edge 4.8s linear infinite;filter:none}\n.moss-team-wordmark{display:inline-flex;align-items:center;justify-content:center;flex:none;max-width:100%;overflow:hidden;font-style:italic;font-weight:700;letter-spacing:.02em;white-space:nowrap}\n.moss-team-wordmark-ink{display:inline-block;white-space:nowrap;line-height:1}\n.moss-team-wordmark-normal .moss-team-wordmark-ink{color:#4C1D95}\n.moss-team-wordmark-commander .moss-team-wordmark-ink{color:#7C3AED}\n.moss-team-wordmark-hero .moss-team-wordmark-ink{color:#0E7490}\n@media (prefers-reduced-motion: reduce){.moss-glyph-burn,.moss-glyph-hero-edge{animation:none !important}.moss-leader-glyph-hero .moss-glyph-hero-edge{stroke-dasharray:none}}\n@media (forced-colors: active){.moss-glyph-burn,.moss-glyph-hero-edge,.moss-glyph-hero-fill{display:none !important}.moss-leader-glyph-hero .moss-glyph-ink{display:inline !important}}\n@keyframes moss-glyph-hero-edge{to{stroke-dashoffset:-100}}\n@keyframes moss-glyph-burn{to{stroke-dashoffset:-100}}\n.moss-dsh-row-mark{display:inline-flex;align-items:center;gap:4px;margin-right:4px;vertical-align:middle;flex:none}\n.moss-team-wordmark.moss-dsh-wordmark{font-size:10px;line-height:16px;letter-spacing:.04em;overflow:visible}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-normal .moss-team-wordmark-ink{color:#C4B5FD}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-commander .moss-team-wordmark-ink{color:#A78BFA}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-hero .moss-team-wordmark-ink{color:#67E8F9}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-leader-glyph-normal{color:#A78BFA}";
		const MOSS_PATH_D = "M37.009 24.9146 C37.009 24.2557 37.5431 23.7217 38.2019 23.7217 H49.9385 C50.5974 23.7217 51.1315 24.2557 51.1315 24.9146 V32.2003 C51.1315 32.8043 51.621 33.2938 52.225 33.2938 H61.8469 C62.4757 33.2938 62.9855 33.8037 62.9855 34.4325 V41.7576 C62.9855 41.9965 62.8769 42.2225 62.6903 42.3717 L51.0601 51.6708 C50.7279 51.9364 50.5998 52.3828 50.7405 52.7841 C50.8812 53.1854 51.2601 53.454 51.6853 53.454 H61.8378 C62.4717 53.454 62.9855 53.9679 62.9855 54.6017 V61.7738 C62.9855 62.0081 62.8786 62.2295 62.6952 62.3752 L45.4652 76.0649 C45.2941 76.2008 45.0821 76.2747 44.8636 76.2747 H38.1875 C37.5366 76.2747 37.009 75.7471 37.009 75.0963 V67.82 C37.009 67.5742 37.1202 67.3416 37.3114 67.1872 L48.8144 57.8985 C49.1406 57.6351 49.2653 57.1947 49.1256 56.7994 C48.986 56.4042 48.6123 56.1399 48.193 56.1399 H38.2417 C37.5609 56.1399 37.009 55.588 37.009 54.9072 V47.8015 C37.009 47.5588 37.1199 47.3294 37.31 47.1786 L47.5558 39.0479 C47.9359 38.7463 48.0836 38.2371 47.9239 37.7788 C47.7641 37.3206 47.3319 37.0136 46.8466 37.0136 H41.7536 C39.1332 37.0136 37.009 34.8894 37.009 32.269 Z";
		const MOSS_LABELS = { normal: "TEAM", commander: "COMMANDER", hero: "HERO" };
		const MOSS_UI_ALIGN_CSS = ".moss-dsh-row-mark{gap:0;margin-right:4px}\n.moss-dsh-row-mark .moss-leader-glyph{margin-left:5px;margin-right:4px}\n.moss-dsh-row-mark .moss-leader-glyph-normal{color:#7C3AED}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-leader-glyph-normal{color:#A78BFA}\n.moss-dsh-row-mark .moss-leader-glyph-commander{color:#7C3AED}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-leader-glyph-commander{color:#A78BFA}\n.moss-dsh-row-mark .moss-leader-glyph-hero{color:#0E7490}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-leader-glyph-hero{color:#67E8F9}\n.moss-team-wordmark.moss-dsh-wordmark{font-family:\"Bahnschrift\",\"Segoe UI Variable Display\",\"Segoe UI\",system-ui,sans-serif;font-size:14px;font-weight:700;font-stretch:87.5%;font-style:normal;font-synthesis:none;font-optical-sizing:none;line-height:1;letter-spacing:.07em;text-transform:uppercase;white-space:nowrap;overflow:visible;max-width:none}\n.moss-dsh-row-mark .moss-team-wordmark-normal .moss-team-wordmark-ink{color:#4C1D95;-webkit-text-fill-color:#4C1D95}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-normal .moss-team-wordmark-ink{color:#C4B5FD;-webkit-text-fill-color:#C4B5FD}\n.moss-dsh-row-mark .moss-team-wordmark-commander .moss-team-wordmark-ink{background:linear-gradient(118deg,#4C1D95 0%,#5B21B6 26%,#6D28D9 56%,#7C3AED 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-commander .moss-team-wordmark-ink{background:linear-gradient(118deg,#A78BFA 0%,#C4B5FD 48%,#DDD6FE 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}\n.moss-dsh-row-mark .moss-team-wordmark-hero .moss-team-wordmark-ink{background:linear-gradient(118deg,#0E7490 0%,#0891B2 45%,#22D3EE 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}\nbody[data-ds-dark-theme] .moss-dsh-row-mark .moss-team-wordmark-hero .moss-team-wordmark-ink{background:linear-gradient(118deg,#67E8F9 0%,#A5F3FC 50%,#E0F2FE 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;color:transparent}\n.moss-dsh-row-mark:hover .moss-team-wordmark-ink{filter:brightness(1.10)}[data-row-key^='session:']:has(.moss-dsh-row-mark)>span:first-child{width:auto!important;min-width:52px!important;max-width:none!important;flex:0 0 auto!important;overflow:visible!important;display:inline-flex!important;align-items:center!important;gap:0!important}[data-row-key^='session:']:has(.moss-dsh-row-mark) .moss-dsh-row-mark{margin-right:0!important;flex:0 0 auto!important}[data-row-key^='session:']:has(.moss-dsh-row-mark)>span:not(:first-child){min-width:0}";
		const MOSS_OLD_PANEL_CSS = "[data-moss-leader-mode-panel]{display:grid;gap:10px;padding:12px 12px 13px;border-radius:10px;border:1px solid color-mix(in srgb,#7C3AED 18%,var(--dsw-alias-border-l1,#e2e8f0));background:linear-gradient(180deg,rgba(124,58,237,.055),rgba(124,58,237,.025)),var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);box-sizing:border-box;min-width:0}\nbody[data-ds-dark-theme] [data-moss-leader-mode-panel]{border-color:rgba(167,139,250,.26);background:linear-gradient(180deg,rgba(167,139,250,.10),rgba(139,92,246,.045)),var(--dsw-alias-bg-layer-2,#232324)}\n[data-moss-leader-mode-panel][data-moss-leader-mode-panel-status=\"unavailable\"]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 24%,var(--dsw-alias-border-l1,#e2e8f0))}\n[data-moss-leader-mode-panel-head]{display:flex;align-items:center;gap:8px;min-width:0}\n[data-moss-leader-mode-panel-mark]{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:20px;height:20px;border-radius:50%;background:radial-gradient(circle at 50% 42%,rgba(124,58,237,.20),rgba(124,58,237,.08));box-shadow:inset 0 0 0 1px rgba(124,58,237,.32)}\n[data-moss-leader-mode-panel-mark]::before{content:\"\";display:block;width:6px;height:6px;border-radius:50%;background:#7C3AED}\nbody[data-ds-dark-theme] [data-moss-leader-mode-panel-mark]{background:radial-gradient(circle at 50% 42%,rgba(167,139,250,.26),rgba(139,92,246,.10));box-shadow:inset 0 0 0 1px rgba(196,181,253,.40)}\nbody[data-ds-dark-theme] [data-moss-leader-mode-panel-mark]::before{background:#C4B5FD}\n[data-moss-leader-mode-panel-title]{margin:0;font-size:14px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e)}\n[data-moss-leader-mode-panel-badge]{margin-left:auto;display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;border:1px solid rgba(127,127,127,.24);font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-bg-layer-2,#fff);white-space:nowrap}\n[data-moss-leader-mode-panel-badge][data-moss-leader-mode-badge-on=\"true\"]{border-color:rgba(124,58,237,.36);background:rgba(124,58,237,.10);color:#5B21B6}\nbody[data-ds-dark-theme] [data-moss-leader-mode-panel-badge][data-moss-leader-mode-badge-on=\"true\"]{border-color:rgba(196,181,253,.42);background:rgba(139,92,246,.20);color:#DDD6FE}\n[data-moss-leader-mode-panel-desc]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}\n[data-moss-leader-mode-options]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}\n[data-moss-leader-mode-option]{appearance:none;display:grid;gap:3px;justify-items:start;text-align:left;min-width:0;padding:9px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:transparent;color:var(--dsw-alias-label-primary,#1a1a2e);font:inherit;cursor:pointer;transition:border-color 160ms ease,background-color 160ms ease}\nbody[data-ds-dark-theme] [data-moss-leader-mode-option]{border-color:rgba(255,255,255,.14)}\n[data-moss-leader-mode-option]:hover:not(:disabled){border-color:rgba(124,58,237,.48)}\n[data-moss-leader-mode-option]:focus-visible{outline:2px solid #7C3AED;outline-offset:2px}\nbody[data-ds-dark-theme] [data-moss-leader-mode-option]:focus-visible{outline-color:#A78BFA}\n[data-moss-leader-mode-option]:disabled{opacity:.58;cursor:default}\n[data-moss-leader-mode-option][aria-pressed=\"true\"]{border-color:rgba(124,58,237,.58);background:rgba(124,58,237,.10);box-shadow:inset 0 0 0 1px rgba(124,58,237,.12)}\nbody[data-ds-dark-theme] [data-moss-leader-mode-option][aria-pressed=\"true\"]{border-color:rgba(196,181,253,.6);background:rgba(139,92,246,.20)}\n[data-moss-leader-mode-option][data-mode=\"hero\"][aria-pressed=\"true\"]{border-color:rgba(14,165,233,.58);background:linear-gradient(135deg,rgba(14,165,233,.12),rgba(139,92,246,.12))}\nbody[data-ds-dark-theme] [data-moss-leader-mode-option][data-mode=\"hero\"][aria-pressed=\"true\"]{border-color:rgba(125,211,252,.6);background:linear-gradient(135deg,rgba(56,189,248,.18),rgba(139,92,246,.20))}\n[data-moss-leader-mode-options] [data-moss-leader-mode-option][data-moss-commander-switch]{position:static;display:grid;width:auto;height:auto;min-width:0;min-height:0;max-width:none;flex:1 1 auto;gap:3px;justify-content:flex-start;justify-items:start;align-items:start;padding:9px 10px;border-radius:8px;box-sizing:border-box;white-space:normal;text-align:left;font:inherit;cursor:pointer}\n[data-moss-leader-mode-option-label]{font-size:13px;font-weight:600;line-height:18px}\n[data-moss-leader-mode-option-desc]{font-size:11px;line-height:15px;font-weight:400;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}\n[data-moss-leader-mode-panel-meta]{display:grid;gap:2px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-label-primary,#1a1a2e) 3%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}\n[data-moss-leader-mode-panel-meta] strong{color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}\n[data-moss-leader-mode-panel-feedback]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555);overflow-wrap:anywhere}\n[data-moss-leader-mode-panel-feedback][data-moss-leader-mode-feedback-kind=\"error\"]{color:var(--dsw-alias-state-error-primary,#c0392b);font-weight:500}\n[data-moss-leader-mode-retry]{height:26px;padding:0 10px;border-radius:6px;border:1px solid rgba(127,127,127,.30);background:transparent;color:var(--dsw-alias-label-primary,#1a1a2e);font-size:12px;cursor:pointer;font-family:inherit}\n[data-moss-leader-mode-retry]:focus-visible{outline:2px solid #7C3AED;outline-offset:1px}\n@media (max-width:420px){[data-moss-leader-mode-options]{grid-template-columns:1fr}[data-moss-leader-mode-option]{grid-template-columns:auto 1fr;align-items:center;gap:8px}[data-moss-leader-mode-option-desc]{grid-column:2}}";
		const MOSS_WORKBENCH_CSS = ".moss-wb{--wb-bg:var(--dsw-alias-bg-layer-1,#fff);--wb-panel:var(--dsw-alias-bg-layer-2,#fff);--wb-border:var(--dsw-alias-border-l1,#e5e7eb);--wb-text:var(--dsw-alias-label-primary,#111827);--wb-muted:var(--dsw-alias-label-secondary,#6b7280);display:flex;flex-direction:column;height:100%;min-height:0;background:var(--wb-bg);color:var(--wb-text);font-family:var(--dsw-font-family,system-ui,-apple-system,\"Segoe UI\",sans-serif);font-size:13px;line-height:1.45;box-sizing:border-box}\nbody[data-ds-dark-theme] .moss-wb{--wb-bg:var(--dsw-alias-bg-layer-1,#1f2023);--wb-panel:var(--dsw-alias-bg-layer-2,#282a2e);--wb-border:var(--dsw-alias-border-l1,#3a3d42);--wb-text:var(--dsw-alias-label-primary,#f3f4f6);--wb-muted:var(--dsw-alias-label-secondary,#a1a1aa)}\n.moss-wb *,.moss-wb *::before,.moss-wb *::after{box-sizing:border-box}\n.moss-wb button,.moss-wb input,.moss-wb textarea{font:inherit}\n.moss-wb button:focus-visible,.moss-wb input:focus-visible,.moss-wb textarea:focus-visible,.moss-wb [role=button]:focus-visible{outline:2px solid #7c3aed;outline-offset:1px}\nbody[data-ds-dark-theme] .moss-wb button:focus-visible,body[data-ds-dark-theme] .moss-wb input:focus-visible,body[data-ds-dark-theme] .moss-wb textarea:focus-visible,body[data-ds-dark-theme] .moss-wb [role=button]:focus-visible{outline-color:#a78bfa}\n.moss-wb-top{display:flex;align-items:center;gap:8px;padding:10px 14px 6px;flex-wrap:wrap;flex:none}\n.moss-wb-coop{height:28px;padding:0 12px;border-radius:6px;border:1px solid color-mix(in srgb,#7c3aed 35%,var(--wb-border));background:color-mix(in srgb,#7c3aed 7%,transparent);color:var(--wb-text);cursor:pointer;font-size:12px}\n.moss-wb-coop:hover{background:color-mix(in srgb,#7c3aed 13%,transparent)}\n.moss-wb-tabs{margin-left:auto;display:flex;gap:4px;align-items:center}\n.moss-wb-tab{height:30px;padding:0 11px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--wb-text);cursor:pointer;font-size:12px;white-space:nowrap}\n.moss-wb-tab:hover{background:color-mix(in srgb,var(--wb-text) 6%,transparent)}\n.moss-wb-tab[aria-selected=true]{background:var(--wb-text);color:var(--wb-bg);font-weight:600}\n.moss-wb-refresh{height:28px;padding:0 9px;border-radius:6px;border:1px solid var(--wb-border);background:transparent;color:var(--wb-text);cursor:pointer;font-size:12px}\n.moss-wb-refresh:hover{background:color-mix(in srgb,var(--wb-text) 5%,transparent)}\n.moss-wb-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;padding:0 14px 12px}\n.moss-wb-stats{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:8px;margin:8px 0 16px}\n.moss-wb-stat{border:1px solid var(--wb-border);border-radius:4px;padding:9px 11px;min-width:0;background:var(--wb-bg)}\n.moss-wb-stat-label{font-size:11px;line-height:16px;color:var(--wb-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}\n.moss-wb-stat-value{font-size:22px;font-weight:700;line-height:28px;margin-top:2px}\n.moss-wb-toolbar{display:flex;align-items:center;gap:5px;margin:2px 0 8px;flex-wrap:wrap}\n.moss-wb-icon{width:30px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--wb-text);cursor:pointer;font-size:15px;line-height:1;padding:0}\n.moss-wb-icon:hover:not(:disabled){background:color-mix(in srgb,var(--wb-text) 7%,transparent)}\n.moss-wb-icon[aria-pressed=true]{background:var(--wb-text);color:var(--wb-bg)}\n.moss-wb-icon:disabled{opacity:.35;cursor:default}\n.moss-wb-seg{margin-left:auto;display:flex;gap:4px;align-items:center;flex-wrap:wrap}\n.moss-wb-segbtn{height:28px;padding:0 9px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--wb-text);cursor:pointer;font-size:12px;white-space:nowrap}\n.moss-wb-segbtn:hover{background:color-mix(in srgb,var(--wb-text) 6%,transparent)}\n.moss-wb-segbtn[aria-pressed=true]{background:var(--wb-text);color:var(--wb-bg)}\n.moss-wb-activity-menu{position:relative;display:flex;flex-direction:column;gap:2px;margin:0 0 8px auto;width:max-content;min-width:130px;padding:4px;border:1px solid var(--wb-border);border-radius:8px;background:var(--wb-panel);box-shadow:0 6px 18px rgba(0,0,0,.12);z-index:15}\n.moss-wb-tablehead,.moss-wb-row{display:grid;grid-template-columns:minmax(64px,96px) minmax(0,1fr);align-items:center}\n.moss-wb-tablehead{padding:7px 4px;color:var(--wb-muted);font-size:11px;border-bottom:1px solid var(--wb-border)}\n.moss-wb-row{min-height:42px;border-bottom:1px solid var(--wb-border);padding:0 4px;gap:4px;position:relative}\n.moss-wb-row:hover{background:color-mix(in srgb,var(--wb-text) 4%,transparent)}\n.moss-wb-id{font-size:12px;color:var(--wb-muted);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;white-space:nowrap}\n.moss-wb-main{display:flex;align-items:center;gap:5px;min-width:0;width:100%}\n.moss-wb-caret{width:18px;height:28px;border:0;background:transparent;color:var(--wb-muted);cursor:pointer;flex:none;padding:0;font-size:12px;line-height:1}\n.moss-wb-titlewrap{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:4px;cursor:pointer;overflow:hidden;border-radius:4px;padding:4px 0}\n.moss-wb-meta{font-size:11px;color:var(--wb-muted);white-space:nowrap;flex:none}\n.moss-wb-title{font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}\n.moss-wb-blocked{color:#c2410c;font-size:12px;font-weight:700;flex:none;line-height:1}\nbody[data-ds-dark-theme] .moss-wb-blocked{color:#fdba74}\n.moss-wb-chip{font-size:11px;line-height:18px;padding:1px 7px;border-radius:4px;border:1px solid var(--wb-border);white-space:nowrap;flex:none}\n.moss-wb-chip-todo{color:#52525b;background:#f4f4f5;border-color:#e4e4e7}\n.moss-wb-chip-inprocess{color:#1d4ed8;background:#eff6ff;border-color:#bfdbfe}\n.moss-wb-chip-completed{color:#047857;background:#ecfdf5;border-color:#a7f3d0}\n.moss-wb-chip-blocked{color:#c2410c;background:#fff7ed;border-color:#fdba74}\nbody[data-ds-dark-theme] .moss-wb-chip-todo{color:#d4d4d8;background:#3f3f46;border-color:#52525b}\nbody[data-ds-dark-theme] .moss-wb-chip-inprocess{color:#93c5fd;background:#1e3a8a55;border-color:#3b82f688}\nbody[data-ds-dark-theme] .moss-wb-chip-completed{color:#86efac;background:#14532d55;border-color:#22c55e66}\nbody[data-ds-dark-theme] .moss-wb-chip-blocked{color:#fdba74;background:#7c2d1255;border-color:#fb923c66}\n.moss-wb-agent{font-size:11px;color:var(--wb-muted);flex:none;max-width:92px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.moss-wb-more{width:26px;height:26px;border:0;background:transparent;color:var(--wb-muted);cursor:pointer;flex:none;border-radius:4px;padding:0;font-size:16px;line-height:1}\n.moss-wb-more:hover{background:color-mix(in srgb,var(--wb-text) 8%,transparent);color:var(--wb-text)}\n.moss-wb-menu{position:absolute;right:4px;top:34px;z-index:30;min-width:112px;background:var(--wb-panel);border:1px solid var(--wb-border);border-radius:8px;box-shadow:0 8px 22px rgba(0,0,0,.16);padding:4px;display:flex;flex-direction:column}\n.moss-wb-menuitem{appearance:none;border:0;background:transparent;color:var(--wb-text);text-align:left;padding:7px 10px;border-radius:5px;font-size:12px;cursor:pointer;display:block;width:100%}\n.moss-wb-menuitem:hover{background:color-mix(in srgb,var(--wb-text) 7%,transparent)}\n.moss-wb-danger{color:#dc2626}\nbody[data-ds-dark-theme] .moss-wb-danger{color:#f87171}\n.moss-wb-create{display:flex;gap:6px;align-items:center;margin:0 0 8px}\n.moss-wb-create input{flex:1 1 auto;min-width:0;height:30px;padding:0 9px;border:1px solid var(--wb-border);border-radius:6px;background:var(--wb-panel);color:var(--wb-text)}\n.moss-wb-create button{height:30px;padding:0 11px;border-radius:6px;border:1px solid color-mix(in srgb,#7c3aed 45%,var(--wb-border));background:color-mix(in srgb,#7c3aed 8%,transparent);color:var(--wb-text);cursor:pointer}\n.moss-wb-create button:disabled{opacity:.5;cursor:default}\n.moss-wb-empty{padding:24px 8px;color:var(--wb-muted);font-size:12px;text-align:left}\n.moss-wb-error{margin:6px 0;padding:8px 10px;border:1px solid color-mix(in srgb,#dc2626 35%,var(--wb-border));border-radius:6px;background:color-mix(in srgb,#dc2626 6%,transparent);color:#b91c1c;font-size:12px;overflow-wrap:anywhere}\nbody[data-ds-dark-theme] .moss-wb-error{color:#fca5a5}\n.moss-wb-success{margin:6px 0;padding:8px 10px;border:1px solid color-mix(in srgb,#16a34a 35%,var(--wb-border));border-radius:6px;background:color-mix(in srgb,#16a34a 6%,transparent);color:#15803d;font-size:12px;overflow-wrap:anywhere}\nbody[data-ds-dark-theme] .moss-wb-success{color:#86efac}\n.moss-wb-footer{display:flex;align-items:center;gap:8px;padding:8px 14px;border-top:1px solid var(--wb-border);color:var(--wb-muted);font-size:11px;flex:none;background:var(--wb-bg)}\n.moss-wb-gear{margin-left:auto;width:30px;height:30px;border:0;border-radius:6px;background:transparent;color:var(--wb-muted);cursor:pointer;font-size:17px;line-height:1;padding:0}\n.moss-wb-gear:hover{background:color-mix(in srgb,var(--wb-text) 8%,transparent);color:var(--wb-text)}\n.moss-wb-detail-head{display:flex;align-items:flex-start;gap:8px;padding:12px 0 10px;border-bottom:1px solid var(--wb-border);margin-bottom:12px}\n.moss-wb-detail-title{font-size:15px;font-weight:600;line-height:22px;margin-top:2px;overflow-wrap:anywhere}\n.moss-wb-back{flex:none;border:0;background:transparent;color:var(--wb-muted);cursor:pointer;font-size:12px;padding:4px 0 4px 8px;border-radius:4px}\n.moss-wb-back:hover{color:var(--wb-text)}\n.moss-wb-detail-card{border:1px solid var(--wb-border);border-radius:6px;padding:12px 14px;background:var(--wb-panel);margin-bottom:12px}\n.moss-wb-detail-label{font-size:11px;color:var(--wb-muted);margin:9px 0 4px}\n.moss-wb-detail-card .moss-wb-detail-label:first-child{margin-top:0}\n.moss-wb-detail-ops{flex:none;border-top:1px solid var(--wb-border);padding:10px 14px 12px;background:var(--wb-panel);max-height:38%;overflow:auto}\n.moss-wb-block-btn{height:28px;padding:0 11px;border:1px solid #dc2626;border-radius:5px;background:var(--wb-panel);color:#b91c1c;font-size:12px;cursor:pointer}\nbody[data-ds-dark-theme] .moss-wb-block-btn{color:#fca5a5;border-color:#ef4444}\n.moss-wb-block-btn:disabled{opacity:.5}\n.moss-wb-detail-ops textarea{display:block;width:100%;min-height:78px;margin-top:4px;border:1px solid var(--wb-border);border-radius:4px;background:var(--wb-bg);color:var(--wb-text);padding:8px 10px;font-size:12px;resize:vertical}\n.moss-wb-events-head{display:flex;align-items:center;gap:8px;justify-content:space-between;margin:8px 0 10px}\n.moss-wb-events-head h3{margin:0;font-size:13px;font-weight:600}\n.moss-wb-events-filter{font-size:11px;color:var(--wb-muted);border:1px solid var(--wb-border);border-radius:5px;padding:3px 8px;white-space:nowrap}\n.moss-wb-event-row{display:grid;grid-template-columns:126px minmax(0,1fr);gap:2px 8px;padding:8px 4px;border-bottom:1px solid var(--wb-border);align-items:center;font-size:12px}\n.moss-wb-event-node{color:var(--wb-muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.moss-wb-event-title{grid-column:1/-1;overflow-wrap:anywhere}\n.moss-wb-settings{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px 16px 20px}\n.moss-wb-settings-head{display:flex;align-items:flex-start;gap:10px;margin-bottom:6px}\n.moss-wb-settings-head h2{margin:0 0 2px;font-size:17px;font-weight:600;line-height:24px}\n.moss-wb-settings-note{font-size:11px;line-height:17px;color:var(--wb-muted);overflow-wrap:anywhere}\n.moss-wb-settings-card{border:1px solid var(--wb-border);border-radius:6px;padding:12px 14px;margin-bottom:10px;background:var(--wb-bg)}\n.moss-wb-settings-card h3{margin:0 0 10px;font-size:13px;font-weight:600}\n.moss-wb-field{display:flex;flex-direction:column;gap:4px;margin-bottom:11px;font-size:12px}\n.moss-wb-field:last-child{margin-bottom:0}\n.moss-wb-field-label{color:var(--wb-text);display:flex;align-items:center;gap:6px;font-size:12px}\n.moss-wb-field-default{font-size:10px;line-height:15px;border:1px solid var(--wb-border);border-radius:4px;padding:0 5px;color:var(--wb-muted);font-weight:400}\n.moss-wb-field input{width:100%;max-width:420px;height:30px;border:1px solid var(--wb-border);border-radius:4px;background:var(--wb-bg);color:var(--wb-text);padding:0 8px;font-size:12px}\n.moss-wb-field-help{font-size:11px;line-height:16px;color:var(--wb-muted);overflow-wrap:anywhere}\n.moss-wb-settings-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;position:sticky;bottom:0;background:var(--wb-bg);padding:10px 0;border-top:1px solid var(--wb-border)}\n.moss-wb-settings-actions button{height:30px;padding:0 12px;border:1px solid var(--wb-border);border-radius:6px;background:var(--wb-bg);color:var(--wb-text);cursor:pointer;font-size:12px}\n.moss-wb-settings-actions button[data-moss-settings-save]{background:var(--wb-text);color:var(--wb-bg);border-color:var(--wb-text);font-weight:600}\n.moss-wb-settings-actions button:disabled{opacity:.5;cursor:default}\n@media (max-width:640px){.moss-wb-top{padding:8px 10px 4px}.moss-wb-tabs{gap:2px}.moss-wb-tab{padding:0 7px;font-size:11px}.moss-wb-scroll{padding:0 10px 10px}.moss-wb-stats{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:6px 0 12px}.moss-wb-stat{padding:7px 8px}.moss-wb-stat-value{font-size:20px;line-height:26px}.moss-wb-tablehead,.moss-wb-row{grid-template-columns:minmax(48px,64px) minmax(0,1fr)}.moss-wb-meta{font-size:10px}.moss-wb-title{font-size:12px}.moss-wb-agent{max-width:58px}.moss-wb-seg{gap:2px}.moss-wb-segbtn{font-size:11px;padding:0 6px}.moss-wb-footer{padding:7px 10px}.moss-wb-settings{padding:12px 11px 16px}.moss-wb-field input{max-width:none}}\n@media (prefers-reduced-motion:reduce){.moss-wb *{transition:none!important;animation:none!important}}\n";
		const MOSS_WB_EXTRA_CSS = ".moss-wb-events-filter select{height:26px;max-width:190px;border:1px solid var(--wb-border,#e5e7eb);border-radius:5px;background:var(--wb-bg,#fff);color:var(--wb-text,#111827);font-size:11px;padding:0 4px;margin-left:4px}.moss-wb-events-filter button{height:24px;margin-left:4px;border:1px solid var(--wb-border,#e5e7eb);border-radius:4px;background:transparent;color:var(--wb-text,#111827);font-size:11px;cursor:pointer}.moss-wb-comment{padding:8px 0;border-bottom:1px solid var(--wb-border,#e5e7eb);overflow-wrap:anywhere}.moss-wb-event-row[role=button]{cursor:pointer}.moss-wb-event-row[role=button]:hover{background:color-mix(in srgb,var(--wb-text,#111827) 4%,transparent)}";
		const MOSS_BRIDGE_CSS = `
[data-moss-session-icon="moss-team"] .moss-session-glyph-base{fill:#7C3AED;fill:light-dark(#7C3AED,#A78BFA)}
body[data-ds-dark-theme] [data-moss-session-icon="moss-team"] .moss-session-glyph-base{fill:#A78BFA}
[data-moss-glyph] path{fill:#7C3AED;fill:light-dark(#7C3AED,#A78BFA)}
body[data-ds-dark-theme] [data-moss-glyph] path{fill:#A78BFA}
html[data-moss-session-bridge="active"] [data-row-key^='session:'][data-moss-team-row="moss-team"]>[data-moss-team-title="moss-team"]{flex:0 1 auto!important;margin-right:0!important;min-width:0!important;overflow:hidden!important;text-overflow:ellipsis!important;white-space:nowrap!important}
[data-moss-team-wordmark-mode="bridge"]{display:inline-flex;align-items:center;justify-content:flex-start;flex:1 0 auto;min-width:0;height:20px;margin:0;padding:0 6px 0 5px;box-sizing:border-box;overflow:visible;pointer-events:none;user-select:none;-webkit-user-select:none;cursor:inherit}
[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{display:inline-block;flex:none;padding-top:.5px;font-family:"Bahnschrift","Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;font-size:14px;font-weight:700;font-stretch:87.5%;font-style:normal;font-synthesis:none;font-optical-sizing:none;line-height:1;letter-spacing:.07em;text-transform:uppercase;white-space:nowrap;color:#4C1D95;-webkit-text-fill-color:#4C1D95;transform:skewX(-9deg);transform-origin:50% 50%}
body[data-ds-dark-theme] [data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{color:#C4B5FD;-webkit-text-fill-color:#C4B5FD}
@supports ((-webkit-background-clip:text) or (background-clip:text)){
[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{background-image:linear-gradient(118deg,#4C1D95 0%,#5B21B6 26%,#6D28D9 56%,#7C3AED 100%);-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent}
body[data-ds-dark-theme] [data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{background-image:linear-gradient(118deg,#A78BFA 0%,#C4B5FD 48%,#DDD6FE 100%);color:transparent;-webkit-text-fill-color:transparent}
[data-moss-team-row="moss-team"]:hover>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink],[data-moss-team-row="moss-team"][aria-selected="true"]>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{background-image:linear-gradient(118deg,#3B0764 0%,#4C1D95 30%,#5B21B6 65%,#6D28D9 100%)}
body[data-ds-dark-theme] [data-moss-team-row="moss-team"]:hover>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink],body[data-ds-dark-theme] [data-moss-team-row="moss-team"][aria-selected="true"]>[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{background-image:linear-gradient(118deg,#C4B5FD 0%,#DDD6FE 50%,#F5F3FF 100%)}
}
@media (forced-colors:active){[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{background-image:none!important;-webkit-background-clip:border-box!important;background-clip:border-box!important;color:CanvasText!important;-webkit-text-fill-color:CanvasText!important}}
@media (hover: none), (pointer: coarse), (max-width: 480px){[data-moss-team-wordmark-mode="bridge"]>[data-moss-team-wordmark-ink]{font-family:inherit;line-height:20px;padding-top:0}}
.moss-commander-burn-layer{display:none;pointer-events:none}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-layer{display:inline}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-trail{fill:#4A2630!important;animation:moss-commander-m-burn-trail 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-flame{fill:#E58A45!important;animation:moss-commander-m-burn-flame 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-core{fill:#F5E3B0!important;animation:moss-commander-m-burn-core 3.2s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-rekindle{fill:#EAD9FF!important;animation:moss-commander-m-burn-rekindle 3.2s linear infinite}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-trail{fill:#6B3A46!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-flame{fill:#E8924C!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-core{fill:#F0DFAD!important}
body[data-ds-dark-theme] [data-moss-session-icon-mode="bridge"][data-moss-commander-on="true"] > svg .moss-commander-burn-rekindle{fill:#F5D9B8!important}
@keyframes moss-commander-m-burn-trail{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:.82}10%{opacity:.9}72%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:1}86%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:1}100%{clip-path:inset(0 0 0 0);-webkit-clip-path:inset(0 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-flame{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:1}10%{clip-path:inset(0 0 86% 0);-webkit-clip-path:inset(0 0 86% 0);opacity:1}72%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:1}77%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:0}100%{clip-path:inset(86% 0 0 0);-webkit-clip-path:inset(86% 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-core{0%{clip-path:inset(0 0 100% 0);-webkit-clip-path:inset(0 0 100% 0);opacity:1}4%{clip-path:inset(0 0 95% 0);-webkit-clip-path:inset(0 0 95% 0);opacity:1}72%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:1}75%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:0}100%{clip-path:inset(95% 0 0 0);-webkit-clip-path:inset(95% 0 0 0);opacity:0}}
@keyframes moss-commander-m-burn-rekindle{0%,84%{opacity:0}90%{opacity:.9}96%{opacity:.6}100%{opacity:0}}
.moss-hero-layer{display:none;pointer-events:none}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-layer{display:inline}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-fill{fill:url(#mossHeroFillGrad)!important;opacity:1}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg > path:not(.moss-commander-burn-layer):not(.moss-hero-layer){fill:transparent!important}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-glow{display:none!important}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge{fill:none!important;stroke:url(#mossHeroEdgeGrad)!important;stroke-width:6;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:28 72;opacity:.98;animation:moss-hero-trace 4.8s linear infinite}
[data-moss-session-icon-mode="bridge"][data-moss-hero-on="true"] > svg .moss-hero-edge-accent{display:none!important}
@keyframes moss-hero-trace{from{stroke-dashoffset:0}to{stroke-dashoffset:-100}}
@media (prefers-reduced-motion: reduce){.moss-commander-burn-layer,.moss-hero-layer{display:none!important;animation:none!important}[data-moss-team-wordmark-mode="bridge"]>*{transition:none!important;animation:none!important}}
@media (forced-colors: active){.moss-commander-burn-layer,.moss-hero-layer{display:none!important}}
.moss-wb-discussion{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.moss-wb-discussion-head{display:flex;align-items:center;gap:8px;padding:12px 14px 8px;border-bottom:1px solid var(--wb-border,#e5e7eb)}
.moss-wb-discussion-head h2{margin:0;font-size:15px;font-weight:600;line-height:22px}
.moss-wb-discussion-mode{font-size:11px;line-height:18px;padding:1px 7px;border:1px solid var(--wb-border,#e5e7eb);border-radius:4px;color:var(--wb-muted,#6b7280)}
.moss-wb-discussion-close{margin-left:auto;width:28px;height:28px;border:0;border-radius:5px;background:transparent;color:var(--wb-muted,#6b7280);cursor:pointer;font-size:15px}
.moss-wb-discussion-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:10px 14px 16px;display:flex;flex-direction:column;gap:10px}
.moss-wb-discussion-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-wb-discussion-toolbar button,.moss-wb-discussion-form button,.moss-wb-discussion-item button{height:28px;padding:0 10px;border:1px solid var(--wb-border,#e5e7eb);border-radius:5px;background:var(--wb-bg,#fff);color:var(--wb-text,#111827);cursor:pointer;font-size:12px}

.moss-wb-discussion-form{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--wb-border,#e5e7eb);border-radius:6px;background:var(--wb-panel,#fff)}
.moss-wb-discussion-form label,.moss-wb-discussion-item label{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--wb-muted,#6b7280)}
.moss-wb-discussion-form input,.moss-wb-discussion-form textarea,.moss-wb-discussion-form select,.moss-wb-discussion-item input[type=text],.moss-wb-discussion-item select{min-height:28px;border:1px solid var(--wb-border,#e5e7eb);border-radius:4px;background:var(--wb-bg,#fff);color:var(--wb-text,#111827);padding:4px 6px;font-size:12px}
.moss-wb-discussion-form textarea{min-height:54px;resize:vertical}
.moss-wb-discussion-scope,.moss-wb-discussion-progress{font-size:11px;line-height:17px;color:var(--wb-muted,#6b7280);overflow-wrap:anywhere}
.moss-wb-discussion-intro{font-size:12px;line-height:18px;margin:0;overflow-wrap:anywhere}
.moss-wb-discussion-items{display:flex;flex-direction:column;gap:8px}
.moss-wb-discussion-item{border:1px solid var(--wb-border,#e5e7eb);border-radius:6px;padding:10px 12px;background:var(--wb-bg,#fff);display:flex;flex-direction:column;gap:6px}
.moss-wb-discussion-item-head{display:flex;align-items:flex-start;gap:6px;flex-wrap:wrap}
.moss-wb-discussion-item-order{font-size:11px;color:var(--wb-muted,#6b7280)}
.moss-wb-discussion-item-title{margin:0;font-size:13px;font-weight:600;flex:1 1 auto;min-width:0}
.moss-wb-discussion-item-state{font-size:11px;line-height:18px;padding:1px 6px;border:1px solid var(--wb-border,#e5e7eb);border-radius:4px;color:var(--wb-muted,#6b7280)}
.moss-wb-discussion-context{font-size:12px;line-height:18px;color:var(--wb-muted,#6b7280);overflow-wrap:anywhere}
.moss-wb-discussion-options{display:flex;flex-direction:column;gap:4px}
.moss-wb-discussion-option{flex-direction:row!important;align-items:center;gap:6px!important;font-size:12px!important;color:var(--wb-text,#111827)!important}
.moss-wb-discussion-answer{font-size:12px;line-height:18px;padding:5px 7px;border-radius:4px;background:color-mix(in srgb,#7C3AED 8%,transparent);overflow-wrap:anywhere}
.moss-wb-discussion-item textarea{width:100%;min-height:32px;border:1px solid var(--wb-border,#e5e7eb);border-radius:4px;background:var(--wb-bg,#fff);color:var(--wb-text,#111827);padding:4px 6px;font:inherit;resize:vertical}
.moss-wb-discussion-item label[data-moss-discussion-note-wrap]{display:flex;flex-direction:column;align-items:stretch;gap:3px;font-size:11px;color:var(--wb-muted,#6b7280)}
.moss-wb-discussion-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.moss-wb-settings-actions button,.moss-wb-gear{color:var(--wb-muted,#6b7280)}
.moss-wb-gear{width:32px!important;height:32px!important;margin-right:-7px!important;display:inline-flex;align-items:center;justify-content:center;padding:0!important;border:1px solid transparent!important;border-radius:4px!important;background:transparent!important;cursor:pointer;line-height:0}
.moss-wb-gear:hover{background:color-mix(in srgb,var(--wb-text,#111827) 6%,transparent)!important;color:var(--wb-text,#111827)!important}
`;
		const MOSS_CONTROL_ICON_CSS = `
.moss-wb,[data-moss-discussion-dialog],[data-moss-team-model-dialog]{--wb-ctl-border:var(--dsw-alias-border-l1,#e2e8f0);--wb-ctl-bg:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#ffffff) 55%,transparent);--wb-ctl-fg:var(--dsw-alias-label-secondary,#61666b);--wb-ctl-active-bg:color-mix(in srgb,#7C3AED 12%,var(--dsw-alias-bg-layer-2,#fff));--wb-ctl-active-fg:color-mix(in srgb,#7C3AED 68%,var(--dsw-alias-label-primary,#111827));--wb-ctl-halo:0 0 0 2px color-mix(in srgb,#7C3AED 14%,transparent),0 0 10px color-mix(in srgb,#7C3AED 20%,transparent)}
body[data-ds-dark-theme] .moss-wb,body[data-ds-dark-theme] [data-moss-discussion-dialog],body[data-ds-dark-theme] [data-moss-team-model-dialog]{--wb-ctl-border:var(--dsw-alias-border-l1,#3a3d42);--wb-ctl-bg:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#1f2023) 55%,transparent);--wb-ctl-fg:var(--dsw-alias-label-secondary,#a1a1aa);--wb-ctl-active-bg:color-mix(in srgb,#A78BFA 20%,var(--dsw-alias-bg-layer-2,#282a2e));--wb-ctl-active-fg:#DDD6FE;--wb-ctl-halo:0 0 0 2px rgba(167,139,250,.18),0 0 12px rgba(167,139,250,.26)}
:where(.moss-wb button:not([role="menuitem"]):not([role="menuitemcheckbox"]),[data-moss-discussion-dialog] button,[data-moss-team-model-dialog] button){border:1px solid var(--wb-ctl-border)!important;border-radius:4px!important;background-color:var(--wb-ctl-bg)!important;background-image:none!important;color:var(--wb-ctl-fg)!important;box-shadow:none!important;font-weight:500!important;transition:background-color 160ms ease,color 160ms ease,border-color 160ms ease,box-shadow 160ms ease}
:where(.moss-wb button:not([role="menuitem"]):not([role="menuitemcheckbox"]):not(:disabled),[data-moss-discussion-dialog] button:not(:disabled),[data-moss-team-model-dialog] button:not(:disabled)):hover{background-color:color-mix(in srgb,var(--wb-ctl-fg) 8%,transparent)!important}
:where(.moss-wb button:disabled,[data-moss-discussion-dialog] button:disabled,[data-moss-team-model-dialog] button:disabled){opacity:.5!important;box-shadow:none!important;cursor:default!important}
.moss-wb-tab[aria-selected="true"],.moss-wb-segbtn[aria-pressed="true"],.moss-wb-icon[aria-pressed="true"],.moss-wb-coop[aria-pressed="true"],.moss-wb [aria-pressed="true"][data-moss-leader-mode-option],.moss-wb [data-moss-commander-switch][aria-checked="true"],.moss-wb [data-moss-settings-save]:not(:disabled),[data-moss-discussion-item] [data-moss-discussion-action][aria-pressed="true"],[data-moss-discussion-submit-all]:not(:disabled){background-color:var(--wb-ctl-active-bg)!important;background-image:none!important;color:var(--wb-ctl-active-fg)!important;border-color:var(--wb-ctl-border)!important;box-shadow:var(--wb-ctl-halo)!important;font-weight:600!important}
[data-moss-team-model-trigger]{border:1px solid var(--dsw-alias-border-l1,#e2e8f0)!important;border-radius:4px!important;background-color:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#ffffff) 55%,transparent)!important;color:var(--dsw-alias-label-secondary,#61666b)!important;box-shadow:none!important}
body[data-ds-dark-theme] [data-moss-team-model-trigger]{border-color:var(--dsw-alias-border-l1,#3a3d42)!important;background-color:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#1f2023) 55%,transparent)!important;color:var(--dsw-alias-label-secondary,#a1a1aa)!important}
[data-moss-team-model-trigger][data-moss-commander-on="true"],[data-moss-team-model-trigger][data-moss-hero-on="true"]{background-color:color-mix(in srgb,#7C3AED 12%,var(--dsw-alias-bg-layer-2,#fff))!important;color:color-mix(in srgb,#7C3AED 68%,var(--dsw-alias-label-primary,#111827))!important;box-shadow:0 0 0 2px color-mix(in srgb,#7C3AED 14%,transparent),0 0 10px color-mix(in srgb,#7C3AED 20%,transparent)!important}
body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-commander-on="true"],body[data-ds-dark-theme] [data-moss-team-model-trigger][data-moss-hero-on="true"]{background-color:color-mix(in srgb,#A78BFA 20%,var(--dsw-alias-bg-layer-2,#282a2e))!important;color:#DDD6FE!important;box-shadow:0 0 0 2px rgba(167,139,250,.18),0 0 12px rgba(167,139,250,.26)!important}
.moss-wb button.moss-wb-gear{border:1px solid var(--wb-ctl-border)!important;border-radius:4px!important;background-color:var(--wb-ctl-bg)!important;color:var(--wb-ctl-fg)!important;box-shadow:none!important}
.moss-wb button.moss-wb-gear:hover:not(:disabled){background-color:color-mix(in srgb,var(--wb-ctl-fg) 8%,transparent)!important}
.moss-wb-block-btn[data-moss-detail-block]{border-color:color-mix(in srgb,#dc2626 50%,transparent)!important;background-color:color-mix(in srgb,#dc2626 6%,transparent)!important;color:#b91c1c!important;border-radius:4px!important;box-shadow:none!important}
body[data-ds-dark-theme] .moss-wb-block-btn[data-moss-detail-block]{color:#fca5a5!important;border-color:#ef4444!important;background-color:color-mix(in srgb,#dc2626 10%,transparent)!important}
.moss-wb-status-cell{display:inline-flex;align-items:center;justify-content:center;flex:none;min-width:72px;font-size:12px;line-height:16px}
.moss-wb-status-cell-blocked{color:#8c2f1e}
.moss-wb-status-cell svg{display:inline-block;vertical-align:middle;flex:none}
.moss-wb-agent{font-size:12px;line-height:16px;display:inline-flex;align-items:center;gap:3px;min-height:16px}
.moss-wb-agent svg{display:inline-block;vertical-align:middle;flex:none}
.moss-wb-agent-user{color:#a16207}
.moss-wb-agent-text{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.moss-wb-detail-status-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.moss-wb-block-mark,.moss-wb-chip-blocked{display:inline-flex;align-items:center;gap:3px;color:#8c2f1e!important;background:#fdecea!important;border:1px solid rgba(140,47,30,.22)!important}
.moss-wb-user-mark{display:inline-flex;align-items:center;gap:3px;color:#a16207!important;background:#fefce8!important;border:1px solid rgba(161,98,7,.24)!important}
.moss-wb-chip svg,.moss-wb-event-badge svg,.moss-wb-block-mark svg,.moss-wb-user-mark svg{width:1em!important;height:1em!important;display:inline-block;vertical-align:middle;flex:none}
.moss-wb-event-badge{display:inline-flex;align-items:center;gap:3px;color:#8c2f1e;background:#fdecea;border:1px solid rgba(140,47,30,.22);border-radius:4px;padding:0 5px;margin-right:5px;font-size:11px;line-height:16px;vertical-align:middle}
.moss-wb-mailbox-mark{box-sizing:border-box;width:18px;height:18px;flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:4px;background:#475569;color:#ffffff;margin-right:4px;vertical-align:middle}
body[data-ds-dark-theme] .moss-wb-mailbox-mark{background:transparent}
.moss-wb-mailbox-mark svg{width:1em!important;height:1em!important;display:inline-block;vertical-align:middle;flex:none}
@media (max-width:640px){.moss-wb-status-cell{min-width:0}}
`;
		const MOSS_LIFECYCLE_CSS = `
.moss-wb-detail-ops{max-height:56%}
.moss-wb-op-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin:6px 0}
.moss-wb-op-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 10px;margin:6px 0}
.moss-wb-op-field{display:flex;flex-direction:column;gap:3px;min-width:0;font-size:11px;color:var(--wb-muted,#61666b)}
.moss-wb-op-field input,.moss-wb-op-field textarea{box-sizing:border-box;width:100%;min-height:30px;border:1px solid var(--wb-border,#e2e8f0);border-radius:4px;background:var(--wb-bg,#fff);color:var(--wb-text,#111827);padding:4px 6px;font:inherit;font-size:12px;line-height:18px;resize:vertical}
.moss-wb-op-field textarea{min-height:44px}
.moss-wb-block-reason{margin:4px 0 8px;padding:6px 8px;border-radius:4px;background:color-mix(in srgb,#8c2f1e 6%,transparent);color:#8c2f1e;font-size:12px;line-height:18px;overflow-wrap:anywhere;white-space:pre-wrap}
body[data-ds-dark-theme] .moss-wb-block-reason{color:#fca5a5}
.moss-wb-detail-rev{font-size:10px;color:var(--wb-muted,#6b7280);margin-top:2px}
.moss-wb-modal-overlay{position:fixed;inset:0;z-index:10090;background:rgba(15,17,21,.42);display:flex;align-items:center;justify-content:center;padding:20px;box-sizing:border-box}
.moss-wb-modal{--wb-ctl-border:var(--dsw-alias-border-l1,#e2e8f0);--wb-ctl-bg:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 55%,transparent);--wb-ctl-fg:var(--dsw-alias-label-secondary,#61666b);--wb-ctl-active-bg:color-mix(in srgb,#7C3AED 12%,var(--dsw-alias-bg-layer-2,#fff));--wb-ctl-active-fg:color-mix(in srgb,#7C3AED 68%,var(--dsw-alias-label-primary,#111827));--wb-ctl-halo:0 0 0 2px color-mix(in srgb,#7C3AED 14%,transparent),0 0 10px color-mix(in srgb,#7C3AED 20%,transparent);width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 40px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:10px;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#111827);box-shadow:0 16px 48px rgba(15,17,21,.24);outline:none}
body[data-ds-dark-theme] .moss-wb-modal{--wb-ctl-border:var(--dsw-alias-border-l1,#3a3d42);--wb-ctl-bg:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#1f2023) 55%,transparent);--wb-ctl-fg:var(--dsw-alias-label-secondary,#a1a1aa);--wb-ctl-active-bg:color-mix(in srgb,#A78BFA 20%,var(--dsw-alias-bg-layer-2,#282a2e));--wb-ctl-active-fg:#DDD6FE;--wb-ctl-halo:0 0 0 2px rgba(167,139,250,.18),0 0 12px rgba(167,139,250,.26);background:var(--dsw-alias-bg-layer-2,#282a2e);color:var(--dsw-alias-label-primary,#f4f4f5);border-color:var(--dsw-alias-border-l1,#3a3d42)}
.moss-wb-modal-head{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l1,#e2e8f0)}
.moss-wb-modal-title{margin:0;font-size:15px;font-weight:600;flex:1 1 auto}
.moss-wb-modal-close{width:28px;min-width:28px;height:28px;padding:0!important}
.moss-wb-modal-body{padding:12px 16px;display:flex;flex-direction:column;gap:8px;overflow:auto;min-height:0}
.moss-wb-modal-target{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px}
.moss-wb-modal-task-title{font-weight:500;overflow-wrap:anywhere}
.moss-wb-modal-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-wb-modal-foot{display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;padding:10px 16px;border-top:1px solid var(--dsw-alias-border-l1,#e2e8f0)}
.moss-wb-modal .moss-wb-op-field{color:var(--dsw-alias-label-secondary,#61666b)}
.moss-wb-modal .moss-wb-op-field textarea{min-height:88px;border-color:var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111827)}
body[data-ds-dark-theme] .moss-wb-modal .moss-wb-op-field textarea{background:var(--dsw-alias-bg-layer-1,#1f2023);color:var(--dsw-alias-label-primary,#f4f4f5)}
.moss-wb-modal button:not([role="menuitem"]):not([role="menuitemcheckbox"]){border:1px solid var(--wb-ctl-border)!important;border-radius:4px!important;background-color:var(--wb-ctl-bg)!important;background-image:none!important;color:var(--wb-ctl-fg)!important;box-shadow:none!important;font-weight:500!important;height:28px;padding:0 12px;font-size:13px;cursor:pointer}
.moss-wb-modal button:not(:disabled):hover{background-color:color-mix(in srgb,var(--wb-ctl-fg) 8%,transparent)!important}
.moss-wb-modal button:disabled{opacity:.5!important;box-shadow:none!important;cursor:default!important}
.moss-wb-modal button.moss-wb-btn-primary:not(:disabled){background-color:var(--wb-ctl-active-bg)!important;color:var(--wb-ctl-active-fg)!important;border-color:var(--wb-ctl-border)!important;box-shadow:var(--wb-ctl-halo)!important;font-weight:600!important}
.moss-wb-modal button.moss-wb-btn-danger:not(:disabled){border-color:color-mix(in srgb,#dc2626 50%,transparent)!important;background-color:color-mix(in srgb,#dc2626 6%,transparent)!important;color:#b91c1c!important}
body[data-ds-dark-theme] .moss-wb-modal button.moss-wb-btn-danger:not(:disabled){color:#fca5a5!important;border-color:#ef4444!important;background-color:color-mix(in srgb,#dc2626 10%,transparent)!important}
@media(max-width:640px){.moss-wb-op-grid{grid-template-columns:1fr}.moss-wb-modal-overlay{padding:10px}.moss-wb-modal{width:calc(100vw - 20px);max-height:calc(100vh - 20px)}}
`;
		const MOSS_MODEL_CONFIG_CSS = `
[data-moss-team-model-overlay]{position:fixed;inset:0;z-index:10080;display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;background:rgba(0,0,0,.32)}
[data-moss-team-model-dialog]{width:min(720px,calc(100vw - 24px));max-height:calc(100dvh - 24px);box-sizing:border-box;display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.24),0 2px 8px rgba(0,0,0,.12);overflow:hidden;font-size:14px;line-height:22px;outline:none}
.moss-team-model-header{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,#e2e8f0)}
.moss-team-model-title{flex:1 1 auto;min-width:0;margin:0;font-size:16px;line-height:22px;font-weight:600}
.moss-team-model-close{width:36px;height:36px;min-width:36px;min-height:36px;padding:0!important;flex:0 0 auto;font-size:16px}
.moss-team-model-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:12px 16px 16px;display:flex;flex-direction:column;gap:12px}
.moss-team-model-section{display:flex;flex-direction:column;gap:8px;min-width:0}
.moss-team-model-section-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0}
.moss-team-model-section-title{margin:0;font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-team-model-section-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-team-model-notice{display:grid;gap:4px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-team-model-notice-strong{color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}
.moss-team-model-policy{display:grid;gap:4px;padding:8px 12px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-team-model-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
.moss-team-model-caption{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption,#888);overflow-wrap:anywhere}
.moss-team-model-notice-line{font-size:11px;line-height:16px;color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 60%,var(--dsw-alias-label-primary,#1a1a2e));overflow-wrap:anywhere}
.moss-team-model-unavailable{font-size:11px;line-height:16px;color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 60%,var(--dsw-alias-label-primary,#1a1a2e));overflow-wrap:anywhere}
.moss-team-model-modes{display:flex;flex-wrap:wrap;gap:6px}
.moss-team-model-mode{height:32px;padding:0 14px;font-size:13px;border-radius:4px}
[data-moss-team-model-dialog] .moss-team-model-mode[aria-selected="true"]{background-color:var(--wb-ctl-active-bg)!important;color:var(--wb-ctl-active-fg)!important;border-color:var(--wb-ctl-border)!important;box-shadow:var(--wb-ctl-halo)!important;font-weight:600!important}
.moss-team-model-rows{display:flex;flex-direction:column;gap:8px;min-width:0}
.moss-team-model-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa)}
.moss-team-model-row-main{flex:1 1 180px;min-width:0;display:grid;gap:2px}
.moss-team-model-row-name{font-weight:600;overflow-wrap:anywhere;min-width:0}
.moss-team-model-row-name-nested{font-weight:500;overflow-wrap:anywhere;min-width:0}
.moss-team-model-controls{display:flex;flex-wrap:wrap;align-items:center;gap:6px;flex:0 1 auto;min-width:0;max-width:100%}
.moss-team-model-select{flex:0 1 260px;width:260px;max-width:100%;min-width:0;height:34px;box-sizing:border-box;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-label-tertiary,#81858c);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:13px;line-height:1;font-family:inherit}
.moss-team-model-effort{flex:0 1 132px;width:132px;max-width:100%;min-width:0;height:34px;box-sizing:border-box;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-label-tertiary,#81858c);background:var(--dsw-alias-bg-layer-2,#fff);color:var(--dsw-alias-label-primary,#1a1a2e);font-size:13px;line-height:1;font-family:inherit}
body[data-ds-dark-theme] .moss-team-model-select,body[data-ds-dark-theme] .moss-team-model-effort{background:var(--dsw-alias-bg-layer-2,#232324);color:var(--dsw-alias-label-primary,#f4f4f5)}
.moss-team-model-select:focus-visible,.moss-team-model-effort:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary,#2563eb);outline-offset:1px}
.moss-team-model-select:disabled,.moss-team-model-effort:disabled{opacity:.55;cursor:not-allowed}
.moss-team-model-error{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 35%,var(--dsw-alias-border-l1,#e2e8f0));border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#c0392b) 4%,var(--dsw-alias-bg-layer-2,#fff));font-size:12px;line-height:18px;overflow-wrap:anywhere}
.moss-team-model-result{display:grid;gap:4px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-team-model-result-success{color:var(--dsw-alias-label-primary,#1a1a2e);font-weight:600}
.moss-team-model-result-failure{color:var(--dsw-alias-state-error-primary,#c0392b);overflow-wrap:anywhere}
.moss-team-model-unsupported-box{display:grid;gap:4px;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-team-model-footer{flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:flex-end;padding:10px 16px calc(10px + env(safe-area-inset-bottom,0px));border-top:1px solid var(--dsw-alias-border-l1,#e2e8f0);background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-team-model-footer-hint{flex:1 1 180px;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
[data-moss-team-model-dialog] .moss-team-model-footer button{height:34px;padding:0 14px;font-size:13px}
[data-moss-team-model-dialog] button.moss-team-model-primary:not(:disabled){background-color:var(--wb-ctl-active-bg)!important;color:var(--wb-ctl-active-fg)!important;border-color:var(--wb-ctl-border)!important;box-shadow:var(--wb-ctl-halo)!important;font-weight:600!important}
[data-moss-team-model-dialog] button.moss-team-model-primary:disabled{opacity:.5;cursor:not-allowed}
.moss-team-model-runtime{display:grid;gap:6px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fa);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#61666b);overflow-wrap:anywhere}
.moss-team-model-runtime-applied,.moss-team-model-runtime-cleared{border-color:color-mix(in srgb,#16a34a 35%,var(--dsw-alias-border-l1,#e2e8f0));background:color-mix(in srgb,#16a34a 5%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-team-model-runtime-partial{border-color:color-mix(in srgb,#d97706 45%,var(--dsw-alias-border-l1,#e2e8f0));background:color-mix(in srgb,#d97706 6%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-team-model-runtime-failed,.moss-team-model-runtime-error{border-color:color-mix(in srgb,#dc2626 42%,var(--dsw-alias-border-l1,#e2e8f0));background:color-mix(in srgb,#dc2626 5%,var(--dsw-alias-bg-layer-2,#fff))}
.moss-team-model-runtime-unknown,.moss-team-model-runtime-missing,.moss-team-model-runtime-none{border-style:dashed}
.moss-team-model-runtime-summary{font-weight:600;color:var(--dsw-alias-label-primary,#1a1a2e)}
.moss-team-model-runtime-counts,.moss-team-model-runtime-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-team-model-runtime-targets{display:grid;gap:4px}
.moss-team-model-runtime-target{display:grid;gap:1px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,#e2e8f0);border-radius:6px;background:var(--dsw-alias-bg-layer-2,#fff)}
.moss-team-model-runtime-target-applied .moss-team-model-runtime-target-heading,.moss-team-model-runtime-target-cached .moss-team-model-runtime-target-heading{color:#15803d;font-weight:600}
.moss-team-model-runtime-target-failed .moss-team-model-runtime-target-heading{color:#b91c1c;font-weight:600}
.moss-team-model-runtime-target-detail{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
.moss-team-model-runtime-note{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#61666b)}
body[data-ds-dark-theme] .moss-team-model-runtime-target-applied .moss-team-model-runtime-target-heading,body[data-ds-dark-theme] .moss-team-model-runtime-target-cached .moss-team-model-runtime-target-heading{color:#86efac}
body[data-ds-dark-theme] .moss-team-model-runtime-target-failed .moss-team-model-runtime-target-heading{color:#fca5a5}
@media(max-width:640px){[data-moss-team-model-overlay]{padding:6px}[data-moss-team-model-dialog]{width:calc(100vw - 12px);max-height:calc(100dvh - 12px)}.moss-team-model-select{flex:1 1 180px;width:auto}.moss-team-model-effort{flex:0 1 110px;width:110px}}
`;
		let mossUiCssInjected = false;
		function mossInjectCss() {
			if (mossUiCssInjected) return;
			try {
				if (typeof document === "undefined" || !document.head) return;
				if (document.getElementById("moss-team-visuals-css")) { mossUiCssInjected = true; return; }
				const style = document.createElement("style");
				style.id = "moss-team-visuals-css";
			style.textContent = MOSS_UI_CSS + "\n" + MOSS_UI_ALIGN_CSS + "\n" + MOSS_OLD_PANEL_CSS + "\n" + MOSS_WORKBENCH_CSS + "\n" + MOSS_WB_EXTRA_CSS + "\n" + MOSS_BRIDGE_CSS + "\n" + MOSS_CONTROL_ICON_CSS + "\n" + MOSS_LIFECYCLE_CSS + "\n" + MOSS_MODEL_CONFIG_CSS;
				document.head.appendChild(style);
				mossUiCssInjected = true;
			} catch { /* optional */ }
		}
		function mossFetchMode(sessionId) {
			return fetch("/moss-team/client/authority?sessionId=" + encodeURIComponent(sessionId), { credentials: "same-origin" })
				.then(function (r) { return r.ok ? r.json() : null; })
				.then(function (a) { return a && a.role === "leader" && a.authorizable !== false && MOSS_LABELS[a.leaderMode] ? a.leaderMode : null; })
				.catch(function () { return null; });
		}
		function mossRuntimeSelectionText(raw) {
			if (!raw || typeof raw !== "object") return "";
			const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
			const model = typeof raw.model === "string" ? raw.model.trim() : "";
			if (!provider || !model) return "";
			const effort = typeof raw.reasoningEffort === "string" ? raw.reasoningEffort.trim() : "";
			return provider + " / " + model + (effort ? "（" + effort + "）" : "");
		}
		function mossRuntimeTargetLabel(target) {
			const type = target && typeof target.target === "string" ? target.target : "";
			if (type === "leader") return "Leader";
			if (type === "member_discovery") return "成员发现";
			if (type === "member") {
				const sessionId = target && typeof target.sessionId === "string" ? target.sessionId : "";
				return sessionId ? "成员 " + sessionId : "成员";
			}
			return type || "未知目标";
		}
		function mossRuntimeReceiptView(envelope, options) {
			const opts = options || {};
			const env = envelope && typeof envelope === "object" ? envelope : null;
			const receipt = env && env.runtimeApply && typeof env.runtimeApply === "object" ? env.runtimeApply : null;
			const policy = opts.policy && typeof opts.policy === "object" ? opts.policy : null;
			const base = { ok: false, status: "none", tone: "neutral", summary: "", counts: { applied: 0, cached: 0, failed: 0, targets: 0 }, countsText: null, targets: [], notes: [], source: env && env.source ? String(env.source) : null, receivedAt: env && Number.isFinite(env.receivedAt) ? env.receivedAt : null, trigger: null, revision: null, replayed: false, cleared: false, missing: false, sourceNote: null, error: null };
			if (!env) {
				if (policy) return Object.assign(base, { status: "unknown", summary: "策略已持久化；运行时应用状态未知：当前读取未包含 runtimeApply 回执，以最近一次保存回执为准，不推定已应用。" });
				return Object.assign(base, { status: "none", summary: "尚未保存团队策略，暂无运行时应用回执。" });
			}
			if (!receipt) {
				const received = base.receivedAt ? new Date(base.receivedAt).toISOString() : null;
				return Object.assign(base, { status: "missing", missing: true, summary: "团队策略已持久化；本次保存响应未包含 runtimeApply 回执，运行时应用状态未知，未推定已应用。", sourceNote: "回执来源：保存响应未提供 runtimeApply" + (received ? "（响应收到时间 " + received + "）" : "") + "。" });
			}
			const rawTargets = Array.isArray(receipt.targets) ? receipt.targets : [];
			const targetViews = rawTargets.filter(function (t) { return t && typeof t === "object"; }).map(function (t, index) {
				const target = typeof t.target === "string" ? t.target : "unknown";
				const status = typeof t.status === "string" ? t.status : "unknown";
				const label = mossRuntimeTargetLabel(t);
				const sessionId = typeof t.sessionId === "string" ? t.sessionId : "";
				const selectionText = mossRuntimeSelectionText(t.selected || t.selection) || "未指定模型";
				const hasSelection = !!(t.selected || t.selection);
				const code = typeof t.code === "string" ? t.code : "";
				const message = typeof t.message === "string" ? t.message : "";
				const reasonText = code || message ? [code, message].filter(Boolean).join("：") : "回执未提供原因";
				let heading = "";
				let detail = "";
				if (status === "applied") { heading = "已应用到 " + label; detail = "模型：" + selectionText; }
				else if (status === "cached") { heading = "已缓存（此前已应用） " + label; detail = "模型：" + selectionText + "；本次未重复切换。"; }
				else if (status === "failed") { heading = "未应用 " + label; detail = (hasSelection ? "模型：" + selectionText + "；" : "") + "原因：" + reasonText; }
				else { heading = label + "：" + status; detail = (hasSelection ? "模型：" + selectionText : "") + (code || message ? "；原因：" + reasonText : ""); }
				return { key: target + ":" + sessionId + ":" + index, target: target, role: typeof t.role === "string" ? t.role : "", sessionId: sessionId, status: status, statusLabel: status === "applied" ? "已应用" : status === "cached" ? "已缓存" : status === "failed" ? "失败" : status, label: label, selectionText: selectionText, code: code, message: message, reasonText: reasonText, heading: heading, detail: detail, text: heading + "：" + detail };
			});
			const countOf = function (name, status) { const n = Number(receipt[name]); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : targetViews.filter(function (t) { return t.status === status; }).length; };
			const counts = { applied: countOf("applied", "applied"), cached: countOf("cached", "cached"), failed: countOf("failed", "failed"), targets: targetViews.length };
			const countsText = "回执计数：applied " + counts.applied + " · cached " + counts.cached + " · failed " + counts.failed + " · targets " + counts.targets;
			const revision = Number.isFinite(receipt.revision) ? receipt.revision : (Number.isFinite(opts.revision) ? opts.revision : null);
			const revText = revision == null ? "" : "（revision " + revision + "）";
			const rawError = receipt.error && typeof receipt.error === "object" ? { code: typeof receipt.error.code === "string" ? receipt.error.code : "runtime_apply_error", message: typeof receipt.error.message === "string" ? receipt.error.message : "runtime model policy application failed" } : null;
			const cleared = receipt.cleared === true;
			const replayed = receipt.replayed === true;
			const trigger = typeof receipt.trigger === "string" ? receipt.trigger : null;
			const policyMode = typeof receipt.policyMode === "string" ? receipt.policyMode : null;
			const received = base.receivedAt ? new Date(base.receivedAt).toISOString() : null;
			const sourceNote = env.source === "get" ? "回执来源：当前读取的 runtimeApply（trigger=" + (trigger || "unknown") + (received ? "，收到时间 " + received : "") + "）；仅代表该回执的 targets。" : "回执来源：最近一次保存响应 runtimeApply（trigger=" + (trigger || "policy-save") + (received ? "，收到时间 " + received : "") + "）；作用范围：该 revision 的 targets 逐项目标，不代表未列出的会话、成员或后续新成员。";
			const notes = [];
			if (replayed) notes.push("runtimeApply.replayed=true：同一 revision/策略摘要的成功应用已重放，运行时未重复切换目标。");
			if (!cleared && policyMode === "role") notes.push("新成员创建时由运行时按 roles.member 默认注入；该注入不在本次 targets 逐项回执内，实际以创建时校验为准。");
			else if (!cleared && policyMode === "member") notes.push("逐成员模式：本次回执只覆盖 targets 列出的成员目标；未列出的新成员不在本次回执范围。");
			let status = "no-targets";
			let tone = "neutral";
			let summary = "";
			if (rawError && targetViews.length === 0 && !cleared) {
				status = "error"; tone = "error"; summary = "策略已持久化，但运行时应用失败：" + rawError.code + "：" + rawError.message + "；未收到逐项目标回执，运行时应用状态未知。";
			} else if (cleared) {
				status = "cleared"; tone = "success"; summary = "策略已清除并持久化" + revText + "；运行时回执 cleared=true、applied " + counts.applied + "、cached " + counts.cached + "、failed " + counts.failed + "、targets " + counts.targets + "；清除不回滚既有会话或成员的当前模型。";
			} else if (counts.failed > 0) {
				status = counts.applied > 0 || counts.cached > 0 ? "partial" : "failed"; tone = status === "partial" ? "warning" : "error";
				summary = status === "partial" ? "策略已持久化，但部分目标未应用" + revText + "：已应用 " + counts.applied + "、缓存 " + counts.cached + "、失败 " + counts.failed + "、targets " + counts.targets + "。" : "策略已持久化，但运行时应用失败" + revText + "：已应用 " + counts.applied + "、缓存 " + counts.cached + "、失败 " + counts.failed + "、targets " + counts.targets + "。";
			} else if (receipt.ok === true && counts.applied > 0) {
				status = "applied"; tone = "success"; summary = "策略已持久化" + revText + "：已应用到以下目标（applied " + counts.applied + "、cached " + counts.cached + "、failed 0、targets " + counts.targets + "）。";
			} else if (receipt.ok === true && counts.cached > 0) {
				status = "cached"; tone = "success"; summary = "策略已持久化" + revText + "：applied 0、cached " + counts.cached + "、failed 0、targets " + counts.targets + "；缓存目标此前已应用，本次未重复切换。";
			} else if (receipt.ok === true) {
				status = "no-targets"; tone = "neutral"; summary = "策略已持久化" + revText + "；运行时回执没有可应用目标：applied " + counts.applied + "、cached " + counts.cached + "、failed " + counts.failed + "、targets " + counts.targets + "。";
			} else {
				status = "failed"; tone = "error"; summary = "策略已持久化，但运行时应用失败" + revText + "：已应用 " + counts.applied + "、缓存 " + counts.cached + "、失败 " + counts.failed + "、targets " + counts.targets + "。";
			}
			return Object.assign(base, { ok: receipt.ok === true, status: status, tone: tone, summary: summary, counts: counts, countsText: countsText, targets: targetViews, notes: notes, sourceNote: sourceNote, trigger: trigger, revision: revision, replayed: replayed, cleared: cleared, missing: false, error: rawError });
		}
		function mountDshUi(ctx) {
			let React = null;
			try { React = require("react"); } catch { React = null; }
			if (!React || typeof React.createElement !== "function" || typeof React.useState !== "function") return;
			let slots = null;
			try { slots = typeof ctx.get === "function" ? ctx.get("slots") : null; } catch { slots = null; }
			if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
			const h = React.createElement;
			let createPortal = null;
			try { createPortal = require("react-dom").createPortal; } catch { createPortal = null; }
			function portalToBody(node) { return createPortal && typeof document !== "undefined" && document.body ? createPortal(node, document.body) : node; }
			mossInjectCss();
			const mossModelRuntime = { modelDirectories: null, remote: null, sessions: null };
			const mossReadRuntimeService = function (scope, name) {
				if (!scope) return null;
				let value = null;
				try { value = scope[name]; } catch (e) { value = null; }
				if (value == null && typeof scope.get === "function") { try { value = scope.get(name); } catch (e) { value = null; } }
				return value == null ? null : value;
			};
			const mossCaptureModelRuntime = function (scope) {
				if (!scope) return;
				const modelDirectories = mossReadRuntimeService(scope, "modelDirectories"); if (modelDirectories) mossModelRuntime.modelDirectories = modelDirectories;
				const remote = mossReadRuntimeService(scope, "remote"); if (remote) mossModelRuntime.remote = remote;
				const sessions = mossReadRuntimeService(scope, "sessions"); if (sessions) mossModelRuntime.sessions = sessions;
			};
			try {
				mossCaptureModelRuntime(ctx);
				if (ctx && typeof ctx.inject === "function") ctx.inject(["modelDirectories", "remote", "remote.models", "remote.session", "remote.subagents", "sessions"], mossCaptureModelRuntime);
			} catch (e) { /* runtime services remain optional */ }
			function mossSelectionClean(raw) {
				if (!raw || typeof raw !== "object") return null;
				const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
				const model = typeof raw.model === "string" ? raw.model.trim() : "";
				if (!provider || !model) return null;
				const out = { provider: provider, model: model };
				const effort = typeof raw.reasoningEffort === "string" ? raw.reasoningEffort.trim() : "";
				if (effort) out.reasoningEffort = effort;
				return out;
			}
			async function mossLoadRuntimeModelCatalog(sessionId) {
				if (!mossModelRuntime.modelDirectories && !mossModelRuntime.remote) mossCaptureModelRuntime(ctx);
				const runtime = mossModelRuntime;
				let primaryError = null;
				if (runtime.modelDirectories && typeof runtime.modelDirectories.directoryFor === "function" && sessionId) {
					try {
						const directory = runtime.modelDirectories.directoryFor(sessionId);
						let snapshot = directory && typeof directory.load === "function" ? await directory.load() : undefined;
						if (directory && directory.store && typeof directory.store.getSnapshot === "function") {
							const stored = directory.store.getSnapshot();
							const returnedGroups = snapshot && Array.isArray(snapshot.groups) ? snapshot.groups.length : -1;
							const storedGroups = stored && Array.isArray(stored.groups) ? stored.groups.length : -1;
							if (!snapshot || returnedGroups < 0 || (returnedGroups === 0 && storedGroups > 0)) snapshot = stored || snapshot;
						}
						if (!snapshot || typeof snapshot !== "object") throw new Error("model directory snapshot unavailable");
						const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
						if (snapshot.status === "error" && groups.length === 0) throw new Error(snapshot.error || "model directory load failed");
						return { source: "dsh-model-directory", groups: groups, default: mossSelectionClean(snapshot.current !== undefined && snapshot.current !== null ? snapshot.current : snapshot.default) };
					} catch (e) { primaryError = e; }
				}
				if (runtime.remote && runtime.remote.models && typeof runtime.remote.models.catalog === "function") {
					try {
						const response = await runtime.remote.models.catalog();
						if (!response || response.ok !== true) throw new Error((response && response.error && (response.error.message || response.error.code)) || "model catalog unavailable");
						const value = response.value && typeof response.value === "object" ? response.value : null;
						if (!value || !Array.isArray(value.groups)) throw new Error("model catalog result invalid");
						return { source: "dsh-model-catalog", groups: value.groups, default: mossSelectionClean(value.default) };
					} catch (e) {
						const err = new Error(String(e && e.message || e) || "model catalog unavailable"); err.code = "catalog_unavailable"; err.phase = "catalog"; throw err;
					}
				}
				const err = new Error(String(primaryError && primaryError.message || primaryError) || "model catalog unavailable"); err.code = "catalog_unavailable"; err.phase = "catalog"; throw err;
			}
			function mossModelPolicyFetch(teamId, sid, method, suffix, body) {
				const url = "/moss-team/client/settings/model-policy" + (suffix || "") + "?teamId=" + encodeURIComponent(teamId);
				const headers = { accept: "application/json", "x-moss-leader-session-id": sid };
				if (body !== undefined) headers["content-type"] = "application/json";
				return fetch(url, { method: method, credentials: "same-origin", cache: "no-store", headers: headers, body: body === undefined ? undefined : JSON.stringify(body) }).then(function (response) {
					return response.text().then(function (text) {
						let parsed = null;
						try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = null; }
						const ok = response.ok && parsed && parsed.ok !== false;
						const plain = typeof text === "string" ? text.trim() : "";
						const plainError = !parsed && plain && plain.charAt(0) !== "{" && plain.charAt(0) !== "[" && plain.charAt(0) !== "<";
						const error = ok ? null : (parsed && parsed.error && typeof parsed.error === "object" ? { code: typeof parsed.error.code === "string" ? parsed.error.code : ("http_" + response.status), message: typeof parsed.error.message === "string" ? parsed.error.message : ("HTTP " + response.status), retryable: parsed.error.retryable === true } : plainError ? { code: response.status === 401 ? "unauthorized" : response.status === 403 ? "forbidden" : ("http_" + response.status), message: plain.slice(0, 160), retryable: false } : { code: "http_" + response.status, message: "HTTP " + response.status, retryable: response.status >= 500 });
						return { status: response.status, ok: !!ok, body: parsed, error: error };
					});
				}).catch(function (e) { return { status: 0, ok: false, body: null, error: { code: "network_error", message: String(e && e.message || e), retryable: true } }; });
			}
			function mossModelPolicyErrorFrom(res, phase) {
				const e = new Error(res && res.error && res.error.message || ("HTTP " + (res && res.status || 0)));
				e.code = res && res.error && res.error.code || "model_policy_unavailable"; e.status = res && res.status || 0; e.phase = phase || "policy"; return e;
			}
			function mossModelChoices(data) {
				const list = []; const byKey = {}; const grouped = {}; const groupOrder = [];
				const add = function (provider, model, meta, groupName) {
					if (!provider || !model) return; const key = provider + "\u0000" + model; if (byKey[key]) return;
					const entry = { key: key, routeKey: JSON.stringify([provider, model]), provider: provider, model: model, name: meta.name || model, label: meta.label || ((groupName || provider) + " / " + (meta.name || model)), description: typeof meta.description === "string" ? meta.description : "", defaultEffort: typeof meta.defaultEffort === "string" ? meta.defaultEffort : "", efforts: Array.isArray(meta.allowedEfforts) ? meta.allowedEfforts.filter(function (x) { return typeof x === "string" && x; }) : (Array.isArray(meta.efforts) ? meta.efforts.filter(function (x) { return typeof x === "string" && x; }) : []) };
					byKey[key] = entry; list.push(entry);
					if (!grouped[provider]) { grouped[provider] = { id: provider, name: groupName || provider, models: [] }; groupOrder.push(provider); }
					grouped[provider].models.push(entry);
				};
				const catalogGroups = data && data.catalog && Array.isArray(data.catalog.groups) ? data.catalog.groups : [];
				const available = data && Array.isArray(data.availableModels) ? data.availableModels : [];
				catalogGroups.forEach(function (group) {
					if (!group || typeof group.id !== "string" || !group.id) return;
					const gname = typeof group.name === "string" && group.name ? group.name : group.id;
					(Array.isArray(group.models) ? group.models : []).forEach(function (model) {
						if (!model || typeof model.id !== "string" || !model.id) return;
						const reasoning = model.reasoning && typeof model.reasoning === "object" ? model.reasoning : {};
						const effortIds = (Array.isArray(reasoning.efforts) ? reasoning.efforts : []).map(function (e) { return typeof e === "string" ? e : (e && typeof e.id === "string" ? e.id : ""); }).filter(Boolean);
						const avail = available.find(function (a) { return a && a.provider === group.id && a.model === model.id; }) || {};
						add(group.id, model.id, { name: avail.name || model.name || model.id, description: avail.description || model.description || "", defaultEffort: avail.defaultEffort || reasoning.defaultEffort || "", efforts: (Array.isArray(avail.allowedEfforts) && avail.allowedEfforts.length ? avail.allowedEfforts : effortIds) }, gname);
					});
				});
				available.forEach(function (m) {
					if (!m || typeof m.provider !== "string" || typeof m.model !== "string") return;
					const group = catalogGroups.find(function (g) { return g && g.id === m.provider; });
					add(m.provider, m.model, { name: m.name || m.model, label: m.label || "", description: m.description || "", defaultEffort: m.defaultEffort || "", efforts: m.allowedEfforts || [] }, group && group.name || m.provider);
				});
				return { list: list, byKey: byKey, groups: groupOrder.map(function (id) { return grouped[id]; }) };
			}
			function mossSelectionFromSaved(raw, choices) {
				const clean = mossSelectionClean(raw); if (!clean) return null;
				const entry = choices.byKey[clean.provider + "\u0000" + clean.model];
				if (!clean.reasoningEffort && entry) { const effort = entry.defaultEffort || (entry.efforts.length ? entry.efforts[0] : ""); if (effort) clean.reasoningEffort = effort; }
				return clean;
			}
			function mossSelectionEqual(a, b) {
				if (!a || !b) return (!a && !b);
				return a.provider === b.provider && a.model === b.model && (a.reasoningEffort || "") === (b.reasoningEffort || "");
			}
			function mossSelectionPayload(sel) { const clean = mossSelectionClean(sel); if (!clean) return null; return clean; }
			function mossPolicyStateFromData(data) {
				const choices = mossModelChoices(data || {});
				const policy = data && data.policy && typeof data.policy === "object" ? data.policy : null;
				const roles = policy && policy.roles && typeof policy.roles === "object" ? policy.roles : {};
				const leader = mossSelectionFromSaved(roles.leader || (policy && policy.leader) || null, choices);
				const member = mossSelectionFromSaved(roles.member || (policy && policy.member) || null, choices);
				const members = {};
				if (policy && policy.members && typeof policy.members === "object") Object.keys(policy.members).forEach(function (id) { const s = mossSelectionFromSaved(policy.members[id], choices); if (s) members[id] = s; });
				const mode = policy && policy.mode === "member" ? "member" : "role";
				return { choices: choices, policy: policy, mode: mode, leader: leader, member: member, members: members, baseline: { mode: mode, leader: leader, member: member, members: members } };
			}
			function mossTeamMembersForModelUi(rootId, savedMembers) {
				const members = []; const seen = {}; const added = {};
				try {
					const sessions = mossModelRuntime.sessions;
					const snap = sessions && sessions.list && typeof sessions.list.getSnapshot === "function" ? sessions.list.getSnapshot() : null;
					const rows = snap && snap.byId && typeof snap.byId === "object" ? snap.byId : {};
					const order = snap && Array.isArray(snap.ids) ? snap.ids : Object.keys(rows);
					const byParent = {};
					Object.keys(rows).forEach(function (id) { const row = rows[id]; if (!row || !row.parentId) return; if (!byParent[row.parentId]) byParent[row.parentId] = []; byParent[row.parentId].push({ id: id, row: row }); });
					const indexOf = function (id) { const i = order.indexOf(id); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
					Object.keys(byParent).forEach(function (k) { byParent[k].sort(function (a, b) { return (indexOf(a.id) - indexOf(b.id)) || String(a.id).localeCompare(String(b.id)); }); });
					const visit = function (parentId, depth, path) {
						(byParent[parentId] || []).forEach(function (item) {
							if (!rootId || seen[item.id]) return; seen[item.id] = true;
							const row = item.row || {}; const mode = typeof row.subagentMode === "string" ? row.subagentMode : (typeof row.mode === "string" ? row.mode : "unknown");
							const name = String(row.subagentName || row.name || row.title || row.displayTitle || item.id);
							const pathNames = path.concat([name]);
							if (mode === "continuable") { added[item.id] = true; members.push({ sessionId: item.id, displayName: name, depth: depth, mode: mode, switchable: true, running: row.running === true, path: pathNames.join(" / ") }); }
							visit(item.id, depth + 1, pathNames);
						});
					};
					if (rootId && rows[rootId]) visit(rootId, 1, []); else if (rootId) visit(rootId, 1, []);
					else Object.keys(rows).forEach(function (id) { const row = rows[id]; if (!row || row.parentId) return; const mode = typeof row.subagentMode === "string" ? row.subagentMode : (typeof row.mode === "string" ? row.mode : "unknown"); if (mode === "continuable") { seen[id] = true; added[id] = true; members.push({ sessionId: id, displayName: String(row.name || row.title || id), depth: 1, mode: mode, switchable: true, running: row.running === true, path: String(row.name || id) }); } });
				} catch (e) { /* sessions optional */ }
				Object.keys(savedMembers || {}).forEach(function (id) {
					if (added[id]) return; added[id] = true;
					const row = (mossModelRuntime.sessions && mossModelRuntime.sessions.list && typeof mossModelRuntime.sessions.list.getSnapshot === "function" ? ((mossModelRuntime.sessions.list.getSnapshot() || {}).byId || {})[id] : null) || {};
					members.push({ sessionId: id, displayName: String(row.name || row.title || id), depth: 1, mode: "saved", switchable: true, savedOverride: true, running: row.running === true, path: String(row.name || id) });
				});
				return members;
			}
			const MOSS_BURN_LAYERS = ["moss-commander-burn-layer moss-commander-burn-trail", "moss-commander-burn-layer moss-commander-burn-flame", "moss-commander-burn-layer moss-commander-burn-core", "moss-commander-burn-layer moss-commander-burn-rekindle"];
			const MOSS_HERO_LAYERS = ["moss-hero-layer moss-hero-fill", "moss-hero-layer moss-hero-glow", "moss-hero-layer moss-hero-edge", "moss-hero-layer moss-hero-edge-accent"];
			function mossHeroDefsOf(key) {
				return h("defs", { key: key || "moss-hero-defs", "data-moss-hero-defs": "true" },
					h("linearGradient", { id: "mossHeroFillGrad", x1: "0", y1: "0", x2: "0.8", y2: "1" }, h("stop", { offset: "0", stopColor: "#E0E7FF", stopOpacity: ".52" }), h("stop", { offset: ".42", stopColor: "#C4B5FD", stopOpacity: ".34" }), h("stop", { offset: "1", stopColor: "#7DD3FC", stopOpacity: ".18" })),
					h("linearGradient", { id: "mossHeroEdgeGrad", x1: "0", y1: "0", x2: "1", y2: "1" }, h("stop", { offset: "0", stopColor: "#67E8F9" }), h("stop", { offset: ".34", stopColor: "#A78BFA" }), h("stop", { offset: ".68", stopColor: "#F0ABFC" }), h("stop", { offset: "1", stopColor: "#FDE68A" })),
					h("linearGradient", { id: "mossHeroEdgeBackGrad", x1: "1", y1: "1", x2: "0", y2: "0" }, h("stop", { offset: "0", stopColor: "#FDE68A" }), h("stop", { offset: ".45", stopColor: "#F0ABFC" }), h("stop", { offset: "1", stopColor: "#67E8F9" })));
			}
			function MossGlyph(props) {
				const size = props.size || 16;
				const parts = [h("path", { key: "base", fill: "#7C3AED", d: MOSS_PATH_D })];
				if (props.burn === true) for (const layerClass of MOSS_BURN_LAYERS) parts.push(h("path", { key: layerClass, className: layerClass, d: MOSS_PATH_D }));
				if (props.hero === true) { parts.push(mossHeroDefsOf("moss-hero-defs")); for (const layerClass of MOSS_HERO_LAYERS) parts.push(h("path", { key: layerClass, className: layerClass, d: MOSS_PATH_D, pathLength: 100 })); }
				return h("svg", { width: size, height: size, viewBox: "29 14 42 72", "aria-hidden": "true", focusable: "false", className: props.className, "data-moss-glyph": "entry" }, ...parts);
			}
			function MossSettingsGearIcon() {
				return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", "data-moss-gear-icon": true },
					h("circle", { cx: 12, cy: 12, r: 3.2 }),
					h("path", { d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" }));
			}
			function LegacyBlockIcon(props) {
				const style = Object.assign({ width: "1em", height: "1em", display: "inline-block", verticalAlign: "middle", flexShrink: 0 }, props && props.style || {});
				return h("svg", { "aria-hidden": "true", focusable: "false", viewBox: "0 0 24 24", fill: "currentColor", style: style, "data-moss-icon": "block" },
					h("path", { d: "M18.35 8.3A4.9 4.9 0 0 0 12.6 13Q10.8 14.1 10.8 16.65v3q0 1 .5 2H5.2a2.6 2.6 0 0 1-2.6-2.6V5a2.6 2.6 0 0 1 2.6-2.6h10.55a2.6 2.6 0 0 1 2.6 2.6ZM6.8000 6.3000L13.0000 6.3000a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 8.0000a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.8000 10.3500L9.3500 10.3500a0.85 0.85 0 0 1 -0.0000 1.7000L6.8000 12.0500a0.85 0.85 0 0 1 0.0000 -1.7000Z", fillRule: "evenodd" }),
					h("rect", { x: "12.4", y: "14.45", width: "9.95", height: "7.55", rx: "2" }),
					h("path", { d: "M14 14.6v-1.85a3.375 3.375 0 0 1 6.75 0v1.85h-1.8v-1.85a1.575 1.575 0 0 0-3.15 0v1.85Z" }));
			}
			function LegacyUserIcon(props) {
				const style = Object.assign({ width: "1em", height: "1em", display: "inline-block", verticalAlign: "middle", flexShrink: 0 }, props && props.style || {});
				return h("svg", { "aria-hidden": "true", focusable: "false", viewBox: "0 0 24 24", fill: "currentColor", style: style, "data-moss-icon": "user" },
					h("path", { d: "M2.05 20.85V5.4a2.65 2.65 0 0 1 2.65-2.65h14.6a2.65 2.65 0 0 1 2.65 2.65v5.15a5.4 5.4 0 0 0-9.05 5.9q-2.1 1.1-2.7 3.15H8l-4.32 2.25q-1.63.84-1.63-1ZM6.6500 6.5500L12.1500 6.5500a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 8.2500a0.85 0.85 0 0 1 0.0000 -1.7000ZM6.6500 10.5000L9.1000 10.5000a0.85 0.85 0 0 1 -0.0000 1.7000L6.6500 12.2000a0.85 0.85 0 0 1 0.0000 -1.7000Z", fillRule: "evenodd" }),
					h("circle", { cx: "17.15", cy: "13.3", r: "3.12" }),
					h("path", { d: "M12.05 20.92c.4-1.86 2.45-2.95 5.1-2.95s4.7 1.09 5.1 2.95a.9.9 0 0 1-.88 1.08h-8.44a.9.9 0 0 1-.88-1.08Z" }));
			}
			function LegacyMailboxIcon(props) {
				const style = Object.assign({ width: "1em", height: "1em", display: "inline-block", verticalAlign: "middle", flexShrink: 0 }, props && props.style || {});
				return h("svg", { "aria-hidden": "true", focusable: "false", viewBox: "0 0 24 24", fill: "none", style: style, "data-moss-icon": "mailbox" },
					h("path", { d: "M10.5571 13.423C11.017 13.6907 11.5069 13.823 12.005 13.823C12.5023 13.823 12.9921 13.6906 13.4231 13.4405L22.15 7.88288V18C22.15 19.1874 21.1874 20.15 20 20.15H3.99998C2.81258 20.15 1.84998 19.1874 1.84998 18V7.88198L10.5571 13.423ZM22.1464 5.92908L12.5658 12.0312C12.4151 12.1178 12.2108 12.173 12.005 12.173C11.7983 12.173 11.594 12.1179 11.4141 12.0135L1.85358 5.92858C1.88918 4.77388 2.83668 3.84998 3.99998 3.84998H20C21.1635 3.84998 22.1111 4.77418 22.1464 5.92908Z", fill: "currentColor" }));
			}
			const MOSS_BRIDGE_ICON_STYLE_TEXT = "flex:none;display:inline-flex;align-items:center;justify-content:center;width:9.333px;height:16px;min-width:9.333px;max-width:9.333px;margin-left:5px;margin-right:calc(4px - var(--dsh-sidebar-label-gap, 6px));box-sizing:border-box;line-height:0;overflow:visible;pointer-events:none;user-select:none;";
			const MOSS_BRIDGE_SVG_STYLE_TEXT = "display:block;width:9.333px;height:16px;max-width:none;flex:none;overflow:visible;";
			function createMossBridgeIcon(doc, mode) {
				const ns = "http://www.w3.org/2000/svg";
				const icon = doc.createElement("span");
				icon.setAttribute("data-moss-session-icon", "moss-team");
				icon.setAttribute("data-moss-session-icon-mode", "bridge");
				icon.setAttribute("data-moss-session-icon-state", "idle");
				icon.setAttribute("data-moss-leader-mode", mode);
				icon.setAttribute("aria-hidden", "true");
				icon.setAttribute("title", "MOSS 团队模式会话");
				icon.style.cssText = MOSS_BRIDGE_ICON_STYLE_TEXT;
				if (mode === "commander") icon.setAttribute("data-moss-commander-on", "true");
				if (mode === "hero") icon.setAttribute("data-moss-hero-on", "true");
				const svg = doc.createElementNS(ns, "svg");
				svg.setAttribute("viewBox", "29 14 42 72"); svg.setAttribute("width", "9.333"); svg.setAttribute("height", "16");
				svg.setAttribute("preserveAspectRatio", "xMidYMid meet"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("focusable", "false");
				svg.setAttribute("data-moss-glyph", "session"); svg.style.cssText = MOSS_BRIDGE_SVG_STYLE_TEXT;
				const addPath = function (className, fill) { const p = doc.createElementNS(ns, "path"); p.setAttribute("d", MOSS_PATH_D); if (className) p.setAttribute("class", className); p.setAttribute("fill", fill || "light-dark(#7C3AED, #A78BFA)"); svg.appendChild(p); return p; };
				addPath("moss-session-glyph-base", "light-dark(#7C3AED, #A78BFA)");
				for (const layerClass of MOSS_BURN_LAYERS) addPath(layerClass, "#000");
				if (mode === "hero") {
					const addStops = function (grad, stops) { for (const s of stops) { const stop = doc.createElementNS(ns, "stop"); stop.setAttribute("offset", s[0]); stop.setAttribute("stop-color", s[1]); if (s[2] !== undefined) stop.setAttribute("stop-opacity", s[2]); grad.appendChild(stop); } };
					const defs = doc.createElementNS(ns, "defs"); defs.setAttribute("data-moss-hero-defs", "true");
					const fillGrad = doc.createElementNS(ns, "linearGradient"); fillGrad.setAttribute("id", "mossHeroFillGrad"); fillGrad.setAttribute("x1", "0"); fillGrad.setAttribute("y1", "0"); fillGrad.setAttribute("x2", "0.8"); fillGrad.setAttribute("y2", "1"); addStops(fillGrad, [["0", "#E0E7FF", ".52"], [".42", "#C4B5FD", ".34"], ["1", "#7DD3FC", ".18"]]);
					const edgeGrad = doc.createElementNS(ns, "linearGradient"); edgeGrad.setAttribute("id", "mossHeroEdgeGrad"); edgeGrad.setAttribute("x1", "0"); edgeGrad.setAttribute("y1", "0"); edgeGrad.setAttribute("x2", "1"); edgeGrad.setAttribute("y2", "1"); addStops(edgeGrad, [["0", "#67E8F9"], [".34", "#A78BFA"], [".68", "#F0ABFC"], ["1", "#FDE68A"]]);
					const backGrad = doc.createElementNS(ns, "linearGradient"); backGrad.setAttribute("id", "mossHeroEdgeBackGrad"); backGrad.setAttribute("x1", "1"); backGrad.setAttribute("y1", "1"); backGrad.setAttribute("x2", "0"); backGrad.setAttribute("y2", "0"); addStops(backGrad, [["0", "#FDE68A", undefined], [".45", "#F0ABFC", undefined], ["1", "#67E8F9", undefined]]);
					defs.appendChild(fillGrad); defs.appendChild(edgeGrad); defs.appendChild(backGrad); svg.insertBefore(defs, svg.firstChild);
					for (const layerClass of MOSS_HERO_LAYERS) { const p = addPath(layerClass, "#000"); p.setAttribute("pathLength", "100"); }
				}
				icon.appendChild(svg); return icon;
			}
			function createMossBridgeWordmark(doc, mode) {
				const label = MOSS_LABELS[mode] || "TEAM";
				const mark = doc.createElement("span");
				mark.setAttribute("data-moss-team-wordmark", label);
				mark.setAttribute("data-moss-team-wordmark-mode", "bridge");
				mark.setAttribute("data-moss-leader-mode", mode);
				mark.setAttribute("aria-hidden", "true");
				const ink = doc.createElement("span");
				ink.setAttribute("data-moss-team-wordmark-ink", label);
				ink.setAttribute("aria-hidden", "true");
				ink.textContent = label;
				mark.appendChild(ink); return mark;
			}
			function mountMossSessionRowBridge() {
				try { globalThis.__MOSS_SESSION_BRIDGE_STOP__?.(); } catch {}
				const doc = typeof document !== "undefined" ? document : null;
				if (!doc) return;
				const modes = new Map();
				const fetching = new Set();
				let alive = true; let timer = null; let frame = 0; let observer = null;
				const sync = function () {
					if (!alive) return;
					if (doc.documentElement) doc.documentElement.setAttribute("data-moss-session-bridge", "active");
					const now = Date.now();
					for (const row of Array.from(doc.querySelectorAll('[data-row-key^="session:"]'))) {
						for (const old of Array.from(row.querySelectorAll(".moss-dsh-row-mark"))) old.remove();
						const key = row.getAttribute("data-row-key") || "";
						const sid = key.slice("session:".length);
						if (!sid) continue;
						const entry = modes.get(sid);
						if (!entry || now - entry.at > 700) {
							if (!fetching.has(sid)) {
								fetching.add(sid);
								mossFetchMode(sid).then(function (m) { fetching.delete(sid); if (alive) { modes.set(sid, { mode: m, at: Date.now() }); schedule(); } });
							}
						}
						const mode = entry ? entry.mode : null;
						const hostChildren = Array.from(row.children).filter(function (c) { return !c.hasAttribute("data-moss-session-icon-mode") && !c.hasAttribute("data-moss-team-wordmark-mode"); });
						const title = hostChildren.length > 1 ? hostChildren[1] : null;
						let icon = Array.from(row.children).find(function (c) { return c.getAttribute("data-moss-session-icon-mode") === "bridge"; }) || null;
						let mark = Array.from(row.children).find(function (c) { return c.getAttribute("data-moss-team-wordmark-mode") === "bridge"; }) || null;
						if (!mode || !title || title.tagName !== "SPAN") {
							if (icon) icon.remove(); if (mark) mark.remove();
							if (title) title.removeAttribute("data-moss-team-title");
							row.removeAttribute("data-moss-team-row");
							continue;
						}
						title.setAttribute("data-moss-team-title", "moss-team");
						row.setAttribute("data-moss-team-row", "moss-team");
						if (!icon || icon.getAttribute("data-moss-leader-mode") !== mode) { if (icon) icon.remove(); icon = createMossBridgeIcon(doc, mode); }
						if (icon.parentNode !== row || icon.nextElementSibling !== title) row.insertBefore(icon, title);
						const label = MOSS_LABELS[mode] || "TEAM";
						if (!mark || mark.getAttribute("data-moss-team-wordmark") !== label || mark.getAttribute("data-moss-leader-mode") !== mode) { if (mark) mark.remove(); mark = createMossBridgeWordmark(doc, mode); }
						if (mark.parentNode !== row || title.nextElementSibling !== mark) row.insertBefore(mark, title.nextSibling);
					}
				};
				const schedule = function () {
					if (!alive || frame) return;
					const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : function (cb) { return setTimeout(cb, 16); };
					frame = raf(function () { frame = 0; sync(); });
				};
				try {
					if (typeof MutationObserver === "function") {
						observer = new MutationObserver(function (mutations) {
							for (const m of mutations) {
								const t = m.target;
								if (t && t.nodeType === 1 && typeof t.closest === "function" && t.closest('[data-moss-session-icon-mode="bridge"], [data-moss-team-wordmark-mode="bridge"]')) continue;
								schedule(); break;
							}
						});
						observer.observe(doc.body || doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-row-key", "data-state", "aria-selected"] });
					}
				} catch {}
				timer = setInterval(sync, 600);
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("focus", sync);
				globalThis.__MOSS_SESSION_BRIDGE_STOP__ = function () { alive = false; try { observer?.disconnect(); } catch {} clearInterval(timer); try { window.removeEventListener("focus", sync); } catch {} };
				sync();
			}
			const register = function (slotName, id, order, component) {
				try {
					const keyed = slotName.indexOf(".pane.tab") >= 0;
					const options = keyed ? { name: slotName, key: id, order: order } : { name: slotName, id: id, order: order };
					slots.inject(slotName, function* () {
						yield slots.register(options, component);
					});
					return true;
				} catch (e) { try { (globalThis.__MOSS_SLOT_ERRORS__ = globalThis.__MOSS_SLOT_ERRORS__ || []).push(id + ": " + String(e && e.message || e)); } catch {} return false; }
			};
			const marks = [];
			mountMossSessionRowBridge();
			marks.push("sidebar.session.row.suffix-bridge");
			if (register("conversation.input.activity", "moss-team-model-settings", 40, TeamModelSettingsTrigger)) marks.push("conversation.input.activity");

			const MODE_META = [
				{ id: "normal", label: "普通模式", short: "普通", desc: "自行决定亲自或与成员协作" },
				{ id: "commander", label: "指挥官模式", short: "指挥官", desc: "只做指挥，白名单工具" },
				{ id: "hero", label: "英雄模式", short: "英雄", desc: "亲自处理所有事宜，记事本" },
			];
			function MossModePanel(props) {
				const sid = typeof props.sessionId === "string" ? props.sessionId.trim() : "";
				const st = React.useState(null), view = st[0], setView = st[1];
				const sb = React.useState(false), busy = sb[0], setBusy = sb[1];
				const sp = React.useState(null), pending = sp[0], setPending = sp[1];
				const se = React.useState(null), error = se[0], setError = se[1];
				const ss = React.useState(null), saved = ss[0], setSaved = ss[1];
				const load = function () {
					if (!sid) return;
					fetch("/moss-team/client/authority?sessionId=" + encodeURIComponent(sid), { credentials: "same-origin" })
						.then(function (r) { return r.ok ? r.json() : null; })
						.then(function (a) { if (a) setView(a); })
						.catch(function () {});
				};
				React.useEffect(function () {
					load();
					const timer = setInterval(function () { if (!busy) load(); }, 1500);
					return function () { clearInterval(timer); };
				}, [sid, busy]);
				const save = function (mode) {
					if (busy || !view || !sid) return;
					setBusy(true); setError(null); setSaved(null); setPending(mode);
					fetch("/moss-team/client/settings/leader-mode?teamId=" + encodeURIComponent(view.teamId || "team-a"), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-moss-leader-session-id": sid }, body: JSON.stringify({ mode: mode, expectedLeaderEpoch: view.leaderEpoch, commandId: "dsh-ui-mode-" + mode + "-" + Date.now() }) })
						.then(function (r) { return r.text().then(function (t) { return { ok: r.ok, status: r.status, text: t }; }); })
						.then(function (res) {
							if (!res.ok) { setError("切换失败：" + res.text.replace(/^.*"message":"([^"]*)".*$/, "$1").slice(0, 90) + "（" + res.status + "）"); return; }
							const label = mode === "hero" ? "英雄模式已开启" : (mode === "commander" ? "指挥官模式已开启" : "已切换为普通模式");
							setSaved(label);
							setTimeout(load, 250);
						})
						.catch(function (e) { setError("切换失败：" + String(e && e.message || e)); })
						.then(function () { setBusy(false); setPending(null); });
				};
				const mark = h("span", { "data-moss-leader-mode-panel-mark": true, "aria-hidden": "true" });
				const titleNode = h("h3", { id: "moss-team-leader-mode-title", "data-moss-leader-mode-panel-title": true }, "Leader 模式");
				if (!sid) return null;
				if (!view) {
					return h("section", { "data-moss-leader-mode-panel": true, "data-moss-leader-mode-panel-status": "loading" },
						h("div", { "data-moss-leader-mode-panel-head": true }, mark, titleNode),
						h("div", { "data-moss-leader-mode-panel-desc": true }, "正在读取 Leader 模式状态…"));
				}
				const mode = view.leaderMode === "hero" || view.leaderMode === "commander" ? view.leaderMode : "normal";
				const labels = { normal: "普通模式", commander: "指挥官模式", hero: "英雄模式" };
				const pendingLabel = pending ? (labels[pending] || pending) : "";
				const whitelistText = Array.isArray(view.commanderWhitelist) ? view.commanderWhitelist.join(" ") : "";
				const blacklistText = Array.isArray(view.heroToolBlacklist) ? view.heroToolBlacklist.join(" ") : "";
				const effectiveOn = mode !== "normal";
				return h("section", { "data-moss-leader-mode-panel": true, "data-moss-leader-mode-panel-status": "ready", "data-moss-leader-mode": mode, "data-current-mode": mode, "data-moss-commander-panel": true, "aria-labelledby": "moss-team-leader-mode-title" },
					h("div", { "data-moss-leader-mode-panel-head": true }, mark, titleNode,
						h("span", { "data-moss-leader-mode-panel-badge": true, "data-moss-leader-mode-badge-on": mode === "normal" ? "false" : "true" }, labels[mode])),
					h("div", { "data-moss-leader-mode-panel-desc": true }, "普通模式由 leader 自行决定协作方式；指挥官模式只保留白名单工具与分派验收；英雄模式由 leader 负责所有事宜，任务板作为记事本，成员协作工具不可用。"),
					h("div", { "data-moss-leader-mode-options": true, role: "group", "aria-label": "Leader 模式" },
						...MODE_META.map(function (item) {
							const active = mode === item.id;
							const opt = { key: item.id, type: "button", "data-moss-leader-mode-option": item.id, "data-moss-mode-option": item.id, "data-mode": item.id, "aria-pressed": active ? "true" : "false", "aria-busy": busy ? "true" : undefined, disabled: busy || !view, title: busy ? ("正在保存" + pendingLabel + "…") : ("切换到" + item.label), onClick: function () { if (!busy && mode !== item.id) save(item.id); } };
							if (item.id === "commander") { opt.role = "switch"; opt["aria-checked"] = active ? "true" : "false"; opt["aria-label"] = "指挥官模式"; opt["data-moss-commander-switch"] = true; opt["data-moss-commander-switch-on"] = active ? "true" : "false"; }
							return h("button", opt, h("span", { "data-moss-leader-mode-option-label": true }, item.short), h("span", { "data-moss-leader-mode-option-desc": true }, item.desc));
						})),
					h("div", { "data-moss-leader-mode-panel-meta": true },
						h("div", null, "当前模式：", h("strong", null, labels[mode])),
						...(mode === "hero" ? [] : [h("div", { key: "whitelist" }, "当前白名单：", h("strong", null, whitelistText))]),
						h("div", null, "生效状态：", h("strong", null, effectiveOn ? "已开启" : "已关闭")),
						h("div", null, mode === "hero" ? "已禁用团队工具：" : "英雄黑名单：", h("strong", null, blacklistText))),
					(busy || error || saved) ? h("div", { "data-moss-leader-mode-panel-feedback": true, "data-moss-leader-mode-feedback-kind": (error && !busy) ? "error" : "status", "data-moss-mode-error": (error && !busy) ? "true" : undefined, "data-moss-mode-saved": saved && !busy && !error ? "true" : undefined }, busy ? ("正在保存" + pendingLabel + "…") : (error || saved)) : null);
			}

			const WB_KIND = { scenario: "场景", impl: "实现", research: "调研", module: "模块", bug: "问题", delivery: "交付", analysis: "分析", report: "报告", task: "任务", project: "场景", iteration: "场景" };
			const WB_STATUS = { todo: "待办", inprocess: "进行中", completed: "已完成" };
			const WB_STATUS_CLASS = { todo: "todo", inprocess: "inprocess", completed: "completed" };
			const WB_EVENTS_EMPTY = "最近 24 小时没有事件；更早的历史请打开具体节点看它的时间线。";
			const WB_SETTINGS_FIELDS = [
				["coop.ttlMinutes", "协同模式 TTL（分钟）", "60", "内建默认：60；保存后需重启 DSH 生效（范围 1–1440 分钟）"],
				["team.assetsDir", "团队资产目录（相对工作区）", "", "留空 = 按工作区探测预选，内置默认 Copilots/prompts"],
				["thresholds.stallTurns", "连续干活判定间隔（轮）", "5", "内建默认：连续多轮无进展才判定停滞"],
				["thresholds.reminderCooldown", "提醒冷却（轮）", "3", "内建默认：两次提醒之间的最小轮数"],
				["thresholds.auditWindow", "审计窗口（轮）", "10", "内建默认：巡检/审计观察窗口"],
				["thresholds.maxReminders", "窗口内最多提醒次数", "3", "内建默认：同一窗口内提醒上限"],
				["thresholds.squeezeAfterMiss", "错过几窗后放宽压缩（0=不补）", "0", "内建默认：0 表示不自动放宽"],
				["patrol.prompt", "巡检提示词", "", "留空使用内置巡检提示词"],
				["constraints.text", "约束/纪律文案补充", "", "留空使用内置团队纪律"],
				["attachments.tagLibrary", "附件标签库", "", "逗号分隔标签，留空使用内建标签库"],
				["issues.destination", "插件问题落点", "", "例如 问题/插件问题；留空使用默认落点"],
			];
			function wbIso(ms) {
				const n = Number(ms);
				if (!Number.isFinite(n) || n <= 0) return "-";
				const d = new Date(n);
				const p = function (x) { return String(x).padStart(2, "0"); };
				return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
			}
			function wbMs(value) { if (typeof value === "number") return value; if (typeof value === "string" && value) { if (/^\d+$/.test(value)) return Number(value); const parsed = Date.parse(value); return Number.isFinite(parsed) ? parsed : 0; } return 0; }
			function wbEventType(ev) { return String(ev && (ev.eventType || ev.type || ev.kind) || "event"); }
			function wbEventTimeMs(ev) { return wbMs(ev && (ev.occurredAtMs || ev.createdAtMs || ev.timestampMs || ev.atMs || ev.at || 0)); }
			function wbEventNode(ev) { return String(ev && (ev.nodeId || ev.taskId || ev.aggregateId) || ""); }
			function wbEventTitle(ev) { return String(ev && (ev.preview || ev.title || ev.message || ev.summary) || ""); }
			function wbStatusOf(item) { return item && item.status === "inprocess" ? "inprocess" : item && item.status === "completed" ? "completed" : "todo"; }
			function wbParentOf(item) {
				const d = item && item.treeDigest;
				return item && (item.parentId || (d && d.parentId)) || null;
			}
			function wbChildrenCount(item) {
				const d = item && item.treeDigest;
				return d && Number.isFinite(Number(d.childrenCount)) ? Number(d.childrenCount) : 0;
			}
			function wbOpenChildren(item) {
				const d = item && item.treeDigest;
				return d && Number.isFinite(Number(d.openChildrenCount)) ? Number(d.openChildrenCount) : 0;
			}
			function wbKindLabel(kind) { return WB_KIND[kind] || (kind ? String(kind) : "任务"); }
			function wbToolName(name) { return "/moss-team/client/tools/" + encodeURIComponent(name) + "?teamId="; }

			function wbParseDiscussionItem(title, context, optionsText, selection, allowOther) {
				const options = String(optionsText || "").split(/\r?\n/).map(function (line, idx) {
					const trimmed = line.trim(); if (!trimmed) return null;
					const sep = trimmed.indexOf("|");
					const id = (sep >= 0 ? trimmed.slice(0, sep) : ("opt" + (idx + 1))).trim();
					const label = (sep >= 0 ? trimmed.slice(sep + 1) : trimmed).trim();
					return id && label ? { id: id, label: label } : null;
				}).filter(Boolean);
				const item = { title: String(title || "").trim() };
				if (context && String(context).trim()) item.context = String(context).trim();
				item.selection = selection === "multi" ? "multi" : "single";
				item.allowOther = allowOther !== false;
				if (options.length) item.options = options;
				return item;
			}
			const WB_DISC_STATE = { pending: "待决定", answered: "已答", explained: "已解释", excluded: "已剔除", shelved: "已搁置", resolved: "已收口", awaiting_leader: "待 leader", open: "待决定", removed: "已移除" };
			function wbDiscBaseDraft(item) {
				const a = item && item.answerDetail;
				const kind = a && (a.kind === "exclude" || a.kind === "shelve" || a.kind === "explain") ? a.kind : "choose";
				return { kind: kind, selected: a && Array.isArray(a.selected) ? a.selected.slice() : [], note: a && typeof a.note === "string" ? a.note : "" };
			}
			function wbDiscPayload(draft) {
				const note = String(draft && draft.note || "").trim();
				if (draft && draft.kind && draft.kind !== "choose") return { kind: draft.kind, selected: [], note: note || null };
				return { kind: "choose", selected: draft && Array.isArray(draft.selected) ? draft.selected.slice() : [], note: note || null };
			}
			function wbDiscSignature(draft) { return JSON.stringify(wbDiscPayload(draft)); }
			function wbDiscValidate(item, draft) {
				const note = String(draft && draft.note || "").trim();
				if (note.length > 500) return "补充说明最多 500 字";
				if (draft && draft.kind && draft.kind !== "choose") return "";
				const selected = draft && Array.isArray(draft.selected) ? draft.selected : [];
				const validIds = new Set((Array.isArray(item && item.options) ? item.options : []).map(function (o) { return o.id; }));
				if (selected.some(function (id) { return !validIds.has(id); })) return "所选选项已不在当前题目中，请刷新后重选";
				if (item && item.selection === "multi") return selected.length >= 1 ? "" : "请至少选择一项";
				return selected.length === 1 ? "" : "请选择一个选项";
			}
			function useMossDialogFocus(options) {
				const opts = options || {};
				const dialogRef = opts.dialogRef || null;
				const triggerRef = opts.triggerRef || null;
				const open = opts.open !== false;
				const busyRef = React.useRef(false); busyRef.current = opts.busy === true;
				const closeRef = React.useRef(null); closeRef.current = opts.onClose || null;
				const wasOpenRef = React.useRef(false);
				React.useEffect(function () {
					if (!open) return undefined;
					wasOpenRef.current = true;
					const el = dialogRef && dialogRef.current;
					if (el) {
						const input = el.querySelector ? el.querySelector('textarea:not([disabled]), input:not([disabled])') : null;
						const target = input || el;
						if (target && typeof target.focus === "function") { try { target.focus({ preventScroll: true }); } catch (e) {} }
					}
					const onKey = function (e) {
						const current = dialogRef && dialogRef.current; if (!current) return;
						if (e.key === "Escape") {
							e.preventDefault(); e.stopPropagation();
							if (!busyRef.current && typeof closeRef.current === "function") closeRef.current();
							return;
						}
						if (e.key === "Tab") {
							const nodes = Array.prototype.slice.call(current.querySelectorAll('button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')).filter(function (n) { return !!(n.offsetWidth || n.offsetHeight || n.getClientRects().length); });
							if (!nodes.length) { e.preventDefault(); if (typeof current.focus === "function") current.focus(); return; }
							const first = nodes[0], last = nodes[nodes.length - 1], active = document.activeElement;
							if (!current.contains(active) || active === current || nodes.indexOf(active) < 0) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
							if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
							else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
						}
					};
					document.addEventListener("keydown", onKey, true);
					return function () {
						document.removeEventListener("keydown", onKey, true);
						if (wasOpenRef.current) {
							wasOpenRef.current = false;
							const trigger = triggerRef && triggerRef.current;
							let fallback = null;
							if (trigger && trigger.getAttribute) {
								const moreId = trigger.getAttribute('data-moss-task-more');
								if (moreId) fallback = document.querySelector('[data-moss-task-more="' + moreId + '"]');
								if (!fallback && trigger.hasAttribute('data-moss-discussion-entry')) fallback = document.querySelector('[data-moss-discussion-entry]');
								if (!fallback && trigger.hasAttribute('data-moss-team-model-trigger')) fallback = document.querySelector('[data-moss-team-model-trigger]');
							}
							if (!fallback) fallback = document.querySelector('[data-moss-wb-refresh]') || document.querySelector('[data-moss-detail-back]') || document.querySelector('[data-moss-wb-tab="tasks"]') || document.querySelector('[data-moss-discussion-entry]') || document.querySelector('[data-moss-team-model-trigger]');
							const target = trigger && document.contains(trigger) && typeof trigger.focus === "function" ? trigger : fallback;
							if (target && typeof target.focus === "function") { try { target.focus({ preventScroll: true }); } catch (e) {} }
						}
					};
				}, [open]);
				React.useEffect(function () {
					if (!open) return undefined;
					const el = dialogRef && dialogRef.current; if (!el) return undefined;
					const syncFocus = function () {
						const current = dialogRef && dialogRef.current; if (!current) return;
						const active = document.activeElement;
						if (!current.contains(active) || active === document.body) {
							const input = current.querySelector('textarea:not([disabled]), input:not([disabled])');
							const target = input || current;
							if (target && typeof target.focus === "function") { try { target.focus({ preventScroll: true }); } catch (e) {} }
						}
					};
					syncFocus();
					const timer1 = setTimeout(syncFocus, 0);
					const timer2 = setTimeout(syncFocus, 60);
					return function () { clearTimeout(timer1); clearTimeout(timer2); };
				}, [open, opts.busy]);
				return undefined;
			}
			function MossDiscussionBoard(props) {
				const sid = props.sid || "";
				const teamId = props.teamId || "";
				const callTool = props.callTool;
				const alive = React.useRef(true);
				const dialogRef = React.useRef(null);
				React.useEffect(function () { return function () { alive.current = false; }; }, []);
				const [round, setRound] = React.useState(null);
				const [state, setState] = React.useState({ loading: true, error: null, data: null });
				const [busy, setBusy] = React.useState(false);
				const [msg, setMsg] = React.useState(null);
				const [drafts, setDrafts] = React.useState({});
				const [itemErrors, setItemErrors] = React.useState({});
				const readTokenRef = React.useRef(0);
				const read = function (targetRound) {
					if (!teamId) return Promise.resolve();
					const token = ++readTokenRef.current;
					setState(function (s) { return Object.assign({}, s, { loading: true, error: null }); });
					const args = { includeArchived: true, includeRequests: true };
					if (targetRound !== null && targetRound !== undefined) args.round = targetRound;
					return callTool(teamId, "dmt_discussion_read", args).then(function (res) {
						if (!alive.current || token !== readTokenRef.current) return;
						if (res.status === 200 && res.body && res.body.ok === true) {
							const rich = res.body.extensions && res.body.extensions["x-moss-discussion-ui"];
							setState({ loading: false, error: null, data: rich ? Object.assign({}, res.body.data || {}, rich) : (res.body.data || {}) });
						}
						else setState({ loading: false, error: (res.body && res.body.error && res.body.error.message) || ("dmt_discussion_read " + res.status), data: null });
					}).catch(function (e) { if (alive.current && token === readTokenRef.current) setState({ loading: false, error: String(e && e.message || e), data: null }); });
				};
				React.useEffect(function () { read(round); }, [teamId]);
				useMossDialogFocus({ dialogRef: dialogRef, busy: busy, onClose: props.onClose, triggerRef: props.triggerRef });
				const data = state.data || {};
				const items = Array.isArray(data.items) ? data.items : [];
				const counts = data.counts || {};
				const readOnly = data.readOnly === true || data.isArchived === true;
				const modeLabel = (data.mode || props.initialMode) === "review" ? "复核" : "讨论";
				const scopeTasks = data.scope && Array.isArray(data.scope.taskIds) ? data.scope.taskIds : [];
				const draftOf = function (item) { return drafts[item.id] || wbDiscBaseDraft(item); };
				const dirtyOf = function (item) { return !!drafts[item.id] && wbDiscSignature(drafts[item.id]) !== wbDiscSignature(wbDiscBaseDraft(item)); };
				const dirtyEntries = items.filter(dirtyOf);
				const invalidDirty = dirtyEntries.filter(function (item) { return !!wbDiscValidate(item, draftOf(item)); });
				const updateDraft = function (item, updater) {
					setDrafts(function (prev) {
						const current = prev[item.id] || wbDiscBaseDraft(item);
						const next = typeof updater === "function" ? updater(current) : Object.assign({}, current, updater);
						return Object.assign({}, prev, { [item.id]: next });
					});
					setItemErrors(function (e) { const n = Object.assign({}, e); delete n[item.id]; return n; });
					setMsg(null);
				};
				const submitAll = function () {
					if (busy || !dirtyEntries.length) return;
					if (invalidDirty.length > 0) {
						const errors = {};
						for (const item of invalidDirty) errors[item.id] = wbDiscValidate(item, draftOf(item));
						setItemErrors(errors); setMsg({ ok: false, text: "请先修正无效草稿" }); return;
					}
					if (data.revision === undefined || data.revision === null) { setMsg({ ok: false, text: "讨论板版本未知，全部草稿已保留，请先刷新讨论板" }); return; }
					const answers = dirtyEntries.map(function (item) { return Object.assign({ itemId: item.id }, wbDiscPayload(draftOf(item))); });
					setBusy(true); setMsg(null);
					callTool(teamId, "dmt_discussion_write", { commandId: "dsh-discussion-submit-" + Date.now(), action: "patch", baseRevision: Number(data.revision), answers: answers }).then(function (res) {
						if (!alive.current) return;
						if (res.status === 200 && res.body && res.body.ok === true) {
							setDrafts({}); setItemErrors({});
							setMsg({ ok: true, text: "决策已提交，已通知 leader（revision " + String(res.body.data && res.body.data.revision != null ? res.body.data.revision : "?") + "）" });
							return read();
						}
						const code = res.body && res.body.error && res.body.error.code || "";
						const message = res.body && res.body.error && res.body.error.message || ("dmt_discussion_write " + res.status);
						setMsg({ ok: false, text: (code === "revision-conflict" ? "讨论板已被更新，本次提交未保存；全部草稿已保留，请刷新核对后重新提交：" : "提交失败，全部草稿已保留：") + message });
					}).catch(function (e) { if (alive.current) setMsg({ ok: false, text: "提交失败，全部草稿已保留：" + String(e && e.message || e) }); }).then(function () { if (alive.current) setBusy(false); });
				};
				const draftStatusText = invalidDirty.length > 0 ? ("有 " + invalidDirty.length + " 项需要修正") : dirtyEntries.length > 0 ? ("待提交 " + dirtyEntries.length + " 项") : "没有待提交的更改";
				const dialog = h("div", { "data-moss-discussion-overlay": true, style: { position: "fixed", inset: 0, zIndex: 10080, display: "flex", alignItems: "center", justifyContent: "center", padding: "12px", boxSizing: "border-box", background: "rgba(0,0,0,.32)" }, onMouseDown: function (e) { if (e && e.target === e.currentTarget && !busy) props.onClose(); } },
					h("div", { "data-moss-discussion-dialog": true, role: "dialog", "aria-modal": "true", "aria-label": "讨论板", ref: dialogRef, tabIndex: -1, style: { width: "min(680px, calc(100vw - 24px))", maxHeight: "calc(100dvh - 24px)", boxSizing: "border-box", display: "flex", flexDirection: "column", minHeight: 0, background: "var(--dsw-alias-bg-layer-2,#fff)", color: "var(--dsw-alias-label-primary,#1a1a2e)", border: "1px solid var(--dsw-alias-border-l1,#e2e8f0)", borderRadius: "12px", boxShadow: "0 12px 32px rgba(0,0,0,.24), 0 2px 8px rgba(0,0,0,.12)", overflow: "hidden", fontSize: "14px", outline: "none" } },
						h("div", { "data-moss-discussion-header": true, style: { flex: "0 0 auto", display: "flex", alignItems: "center", gap: "8px", padding: "12px 14px", borderBottom: "1px solid var(--dsw-alias-border-l1,#e2e8f0)" } },
							h("div", { "data-moss-discussion-heading": true, style: { display: "inline-flex", alignItems: "center", gap: "8px", flex: "1 1 auto", minWidth: 0 } }, h(MossGlyph, { size: 20 }), h("h2", { "data-moss-discussion-title": true, style: { margin: 0, fontSize: "16px", fontWeight: 600 } }, "讨论板"), h("span", { "data-moss-discussion-mode": data.mode || props.initialMode || "discussion", "data-moss-discussion-mode-label": true, className: "moss-wb-discussion-mode" }, modeLabel)),
							h("button", { type: "button", "data-moss-discussion-close": true, "aria-label": "关闭讨论板", title: "关闭（Esc）", className: "moss-wb-discussion-close", onClick: props.onClose }, "✕")),
						h("div", { "data-moss-discussion-body": true, style: { flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", padding: "12px 16px 16px", display: "flex", flexDirection: "column", gap: "10px" } },
							state.loading && !data.hasBoard ? h("div", { "data-moss-discussion-loading": true, role: "status" }, "正在读取讨论板…") : null,
							state.error ? h("div", { "data-moss-discussion-error": true, role: "alert", className: "moss-wb-error" }, state.error, h("button", { type: "button", "data-moss-discussion-retry": true, style: { marginLeft: "8px" }, onClick: function () { read(round); } }, "重试读取")) : null,
							msg ? h("div", { className: msg.ok ? "moss-wb-success" : "moss-wb-error", "data-moss-discussion-submitted": msg.ok ? true : undefined, "data-moss-discussion-submit-error": !msg.ok ? true : undefined, role: msg.ok ? "status" : "alert" }, msg.text) : null,
							!state.error && Array.isArray(data.rounds) && data.rounds.length > 1 ? h("label", { className: "moss-wb-discussion-scope" }, "轮次 ", h("select", { "data-moss-discussion-round": true, value: round == null ? (data.round || 1) : round, onChange: function (e) { setRound(Number(e.target.value)); } }, data.rounds.map(function (r) { return h("option", { key: r.round, value: r.round }, "第" + r.round + "轮 · " + (r.title || "") + (r.archived ? "（只读）" : "")); }))) : null,
							!state.error && data.hasBoard ? h(React.Fragment, null,
								h("div", { "data-moss-discussion-scope": true, className: "moss-wb-discussion-scope" }, "范围：" + (scopeTasks.length ? scopeTasks.join("、") : "全板") + (data.expiresAt ? " · 截止 " + data.expiresAt : "")),
								h("div", { "data-moss-discussion-progress": true, className: "moss-wb-discussion-progress" }, "已决定 " + String(counts.resolved == null ? 0 : counts.resolved) + " / " + String(counts.total == null ? counts.items || items.length : counts.total) + " · 待决定 " + String(counts.pending == null ? data.pendingCount : counts.pending) + " · 已答 " + String(counts.answered == null ? 0 : counts.answered) + " · 剔除 " + String(counts.excluded == null ? 0 : counts.excluded) + " · 搁置 " + String(counts.shelved == null ? 0 : counts.shelved)),
								data.intro ? h("p", { "data-moss-discussion-intro": true, className: "moss-wb-discussion-intro" }, data.intro) : null,
								readOnly ? h("div", { "data-moss-discussion-readonly": true, role: "note" }, "这是历史轮次，只读查看；如需修改请切回当前轮。") : null,
								items.length === 0 ? h("div", { "data-moss-discussion-empty": true, role: "status" }, h("div", { "data-moss-discussion-empty-title": true }, "还没有讨论板"), h("div", { "data-moss-discussion-empty-hint": true }, "在任务行菜单选择「讨论」或「复核」，请 leader 整理当前任务范围后，问题会出现在这里。")) : h("div", { "data-moss-discussion-items": true, className: "moss-wb-discussion-items" }, items.map(function (item, index) {
									const draft = draftOf(item); const dirty = dirtyOf(item); const disabled = busy || readOnly; const validation = draft.kind === "choose" && selectedInvalid(item, draft);
									const kind = draft.kind || "choose"; const selected = Array.isArray(draft.selected) ? draft.selected : [];
									const savedLabel = item.answer ? ("已提交：" + String(item.answerSummary || item.answer)) : (item.disposition && item.disposition !== "open" ? ("处置：" + (WB_DISC_STATE[String(item.disposition).toLowerCase()] || item.disposition)) : "");
									const options = Array.isArray(item.options) ? item.options : [];
									const displayState = String(item.displayState || item.disposition || "pending").toLowerCase();
									return h("div", { key: item.id, "data-moss-discussion-item": item.id, "data-moss-discussion-item-state": displayState, "data-moss-discussion-selection": item.selection || "single", "data-moss-discussion-answered": item.answer ? "true" : "false", "data-moss-discussion-dirty": dirty ? "true" : "false", className: "moss-wb-discussion-item", style: { border: "1px solid var(--dsw-alias-border-l1,#e2e8f0)", borderRadius: "8px", padding: "10px 12px", display: "flex", flexDirection: "column", gap: "6px" } },
										h("div", { "data-moss-discussion-item-head": true, className: "moss-wb-discussion-item-head" }, h("span", { "data-moss-discussion-item-order": true, className: "moss-wb-discussion-item-order" }, "#" + String(item.order == null ? index + 1 : item.order)), h("h3", { "data-moss-discussion-item-title": true, className: "moss-wb-discussion-item-title" }, String(item.title || "")), h("span", { "data-moss-discussion-item-state-label": true, className: "moss-wb-discussion-item-state" }, WB_DISC_STATE[displayState] || displayState)),
										item.context ? h("div", { "data-moss-discussion-context": true, className: "moss-wb-discussion-context" }, String(item.context)) : null,
										savedLabel ? h("div", { "data-moss-discussion-saved": item.id, role: "note", className: "moss-wb-discussion-answer" }, h("span", { "data-moss-discussion-saved-text": true }, savedLabel), item.resolution ? h("span", { "data-moss-discussion-saved-disposition": true }, " · " + String(item.resolution)) : null) : null,
										options.length > 0 ? h("div", { "data-moss-discussion-choices": true, "data-moss-discussion-choices-disabled": disabled || kind !== "choose" ? "true" : "false", className: "moss-wb-discussion-options" }, options.map(function (option) {
											const checked = kind === "choose" && selected.indexOf(option.id) >= 0;
											return h("label", { key: option.id, "data-moss-discussion-option": option.id, className: "moss-wb-discussion-option" }, h("input", { type: item.selection === "multi" ? "checkbox" : "radio", name: item.selection === "single" ? ("moss-discussion-" + item.id) : undefined, value: option.id, checked: checked, disabled: disabled || kind !== "choose", onChange: function () { updateDraft(item, function (current) { if (item.selection === "multi") { const list = Array.isArray(current.selected) ? current.selected.slice() : []; const has = list.indexOf(option.id) >= 0; return Object.assign({}, current, { kind: "choose", selected: has ? list.filter(function (x) { return x !== option.id; }) : list.concat([option.id]) }); } return Object.assign({}, current, { kind: "choose", selected: [option.id] }); }); } }), h("span", { "data-moss-discussion-option-body": true }, h("span", { "data-moss-discussion-option-label": true }, String(option.label || option.id)), option.description ? h("span", { "data-moss-discussion-option-desc": true }, " " + String(option.description)) : null));
										})) : null,
										h("div", { "data-moss-discussion-actions": true, className: "moss-wb-discussion-actions" },
											h("button", { type: "button", "data-moss-discussion-action": "exclude", "aria-pressed": kind === "exclude" ? "true" : "false", disabled: disabled, onClick: function () { updateDraft(item, function (current) { return Object.assign({}, current, { kind: current.kind === "exclude" ? "choose" : "exclude", selected: [] }); }); } }, "剔除"),
											h("button", { type: "button", "data-moss-discussion-action": "shelve", "aria-pressed": kind === "shelve" ? "true" : "false", disabled: disabled, onClick: function () { updateDraft(item, function (current) { return Object.assign({}, current, { kind: current.kind === "shelve" ? "choose" : "shelve", selected: [] }); }); } }, "搁置"),
											h("button", { type: "button", "data-moss-discussion-action": "explain", "aria-pressed": kind === "explain" ? "true" : "false", title: "我不理解，请解释", disabled: disabled, onClick: function () { updateDraft(item, function (current) { return Object.assign({}, current, { kind: current.kind === "explain" ? "choose" : "explain", selected: [] }); }); } }, "解释"),
											h("span", { "data-moss-discussion-explain-hint": true, className: "moss-wb-discussion-progress" }, "解释：我不理解，请解释")),
										h("label", { "data-moss-discussion-note-wrap": true, className: "moss-wb-discussion-option", style: { flexDirection: "column", alignItems: "stretch" } }, h("span", { "data-moss-discussion-note-label": true }, "补充说明（选填，最多 500 字）"), h("textarea", { "data-moss-discussion-note": item.id, rows: 1, maxLength: 500, placeholder: "可补充你的判断依据或备注（解释时可写明哪里不理解）", value: draft.note || "", disabled: disabled, onChange: function (e) { updateDraft(item, { note: String(e.target.value || "") }); } })),
										itemErrors[item.id] ? h("div", { "data-moss-discussion-item-error": item.id, role: "alert", className: "moss-wb-error" }, itemErrors[item.id]) : null,
										h("div", { "data-moss-discussion-item-foot": true, className: "moss-wb-discussion-actions" }, h("span", { "data-moss-discussion-item-dirty": item.id, role: "status", className: "moss-wb-discussion-progress" }, dirty ? "有未提交更改" : item.answer ? "已提交" : "未作答")));
								}))) : (!state.error && !state.loading ? h("div", { "data-moss-discussion-empty": true, role: "status" }, h("div", { "data-moss-discussion-empty-title": true }, "还没有讨论板"), h("div", { "data-moss-discussion-empty-hint": true }, "在任务行菜单选择「讨论」或「复核」，请 leader 整理当前任务范围后，问题会出现在这里。")) : null)),
						h("div", { "data-moss-discussion-footer": true, style: { flex: "0 0 auto", display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", padding: "10px 16px", borderTop: "1px solid var(--dsw-alias-border-l1,#e2e8f0)" } },
							h("div", { "data-moss-discussion-footer-hint": true, style: { flex: "1 1 auto", minWidth: 0, fontSize: "11.5px", lineHeight: "17px", color: "var(--dsw-alias-label-tertiary,#81858c)" } }, "修改只保存在本地；点击「提交决策」一次提交全部待提交更改。"),
							h("span", { "data-moss-discussion-draft-status": true, role: "status", "data-moss-discussion-dirty-count": String(dirtyEntries.length), "data-moss-discussion-invalid-count": String(invalidDirty.length) }, draftStatusText),
							h("button", { type: "button", "data-moss-discussion-submit-all": true, disabled: busy || !dirtyEntries.length || invalidDirty.length > 0, "aria-busy": busy ? "true" : undefined, onClick: submitAll, style: { minHeight: "32px", padding: "0 14px", borderRadius: "8px", border: "none", background: "linear-gradient(135deg,#7C3AED,#6D28D9)", color: "#fff", cursor: busy || !dirtyEntries.length || invalidDirty.length > 0 ? "default" : "pointer", opacity: busy || !dirtyEntries.length || invalidDirty.length > 0 ? .55 : 1 } }, busy ? "提交中…" : "提交决策"),
							h("button", { type: "button", "data-moss-discussion-footer-close": true, onClick: props.onClose }, "关闭"))));
				return portalToBody(dialog);
			}
			function selectedInvalid(item, draft) { return !!wbDiscValidate(item, draft); }

			function TeamModelSettingsTrigger(props) {
				const sid = typeof props.sessionId === "string" ? props.sessionId.trim() : "";
				const state = React.useState(null), mode = state[0], setMode = state[1];
				const openState = React.useState(false), open = openState[0], setOpen = openState[1];
				const triggerRef = React.useRef(null);
				React.useEffect(function () {
					if (!sid) { setMode(null); return undefined; }
					let alive = true;
					const tick = function () { void mossFetchMode(sid).then(function (m) { if (alive) setMode(m); }); };
					tick(); const timer = setInterval(tick, 1000);
					return function () { alive = false; clearInterval(timer); };
				}, [sid]);
				if (!sid || !mode) return null;
				return h(React.Fragment, null,
					h("button", { type: "button", ref: triggerRef, "data-moss-team-model-trigger": true, "aria-label": "团队模型设置", title: "团队模型设置", "aria-haspopup": "dialog", "aria-expanded": open ? "true" : "false", "data-moss-commander-on": mode === "commander" ? "true" : undefined, "data-moss-hero-on": mode === "hero" ? "true" : undefined, style: { border: "none", background: "transparent", color: "inherit", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0, borderRadius: "6px" }, onClick: function () { setOpen(true); } }, h(MossGlyph, { size: 14, burn: true, hero: mode === "hero" })),
					open ? h(TeamModelSettingsDialog, { sid: sid, triggerRef: triggerRef, onClose: function () { setOpen(false); } }) : null);
			}
			function TeamModelSettingsDialog(props) {
				const dialogRef = React.useRef(null);
				const sid = typeof props.sid === "string" ? props.sid.trim() : "";
				const alive = React.useRef(true);
				const loadSeq = React.useRef(0);
				const teamIdRef = React.useRef("");
				const submittingRef = React.useRef(false);
				const [panel, setPanel] = React.useState({ status: "loading", data: null, error: null });
				const [mode, setMode] = React.useState("role");
				const [draft, setDraft] = React.useState({ leader: null, member: null, members: {} });
				const [baseline, setBaseline] = React.useState({ mode: "role", leader: null, member: null, members: {} });
				const [submitting, setSubmitting] = React.useState(false);
				const [submittingKind, setSubmittingKind] = React.useState("");
				const [saveError, setSaveError] = React.useState("");
				const [outcome, setOutcome] = React.useState(null);
				const [runtimeReceipt, setRuntimeReceipt] = React.useState(null);
				const [reloadRequest, setReloadRequest] = React.useState({ n: 0, force: false });
				submittingRef.current = submitting;
				const requestClose = function () { if (!submittingRef.current && typeof props.onClose === "function") props.onClose(); };
				useMossDialogFocus({ dialogRef: dialogRef, triggerRef: props.triggerRef, busy: submitting, onClose: requestClose });
				React.useEffect(function () { alive.current = true; return function () { alive.current = false; }; }, []);
				React.useEffect(function () {
					const seq = ++loadSeq.current; const forceSync = reloadRequest.force === true;
					const current = function () { return alive.current && seq === loadSeq.current; };
					(async function () {
						setPanel({ status: "loading", data: null, error: null }); setSaveError(""); setOutcome(null); setRuntimeReceipt(null);
						try {
							if (!sid) throw mossModelPolicyErrorFrom({ status: 0, error: { code: "session_unavailable", message: "缺少会话信息" } }, "policy");
							const authority = await fetch("/moss-team/client/authority?sessionId=" + encodeURIComponent(sid), { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json().catch(function () { return null; }) : null; }).catch(function () { return null; });
							if (!current()) return;
							const teamId = authority && typeof authority.teamId === "string" ? authority.teamId : "";
							if (!teamId) throw mossModelPolicyErrorFrom({ status: 0, error: { code: "team_unavailable", message: "无法确定团队" } }, "policy");
							teamIdRef.current = teamId;
							let res = await mossModelPolicyFetch(teamId, sid, "GET");
							if (!current()) return;
							if (!res.ok || !res.body) throw mossModelPolicyErrorFrom(res, "policy");
							if (res.body.supported === false) throw mossModelPolicyErrorFrom({ status: res.status, error: { code: "model_policy_unsupported", message: "模型配置后端不可用" } }, "policy");
							let data = res.body;
							const readOnly = data.readOnly === true || data.canEdit === false;
							const catalogEmptyNow = data.catalogEmpty === true || !!(data.catalog && (data.catalog.empty === true || data.catalog.modelCount === 0)) || !!(data.catalog && Array.isArray(data.catalog.groups) && data.catalog.groups.length === 0);
							if (!readOnly && (data.catalogStatus !== "ready" || (forceSync && catalogEmptyNow))) {
								setPanel({ status: "syncing", data: null, error: null });
								const loaded = await mossLoadRuntimeModelCatalog(sid);
								if (!current()) return;
								const catalog = { schemaVersion: 1, source: loaded.source, capturedAtMs: Date.now(), groups: loaded.groups };
								if (loaded.default) catalog.default = loaded.default;
								const syncRes = await mossModelPolicyFetch(teamId, sid, "POST", "/catalog", { catalog: catalog, expectedLeaderEpoch: data.leaderEpoch });
								if (!current()) return;
								if (!syncRes.ok || !syncRes.body) throw mossModelPolicyErrorFrom(syncRes, "catalog");
								res = await mossModelPolicyFetch(teamId, sid, "GET");
								if (!current()) return;
								if (!res.ok || !res.body) throw mossModelPolicyErrorFrom(res, "catalog");
								data = res.body;
							}
							if (!current()) return;
							const parsed = mossPolicyStateFromData(data);
							setPanel({ status: "ready", data: data, error: null });
							setBaseline(parsed.baseline);
							setDraft({ leader: parsed.leader, member: parsed.member, members: parsed.members });
							setMode(parsed.mode);
							const readReceipt = data && data.runtimeApply && typeof data.runtimeApply === "object" ? data.runtimeApply : null;
							setRuntimeReceipt(readReceipt ? { source: "get", receivedAt: Date.now(), runtimeApply: readReceipt } : null);
						} catch (err) {
							if (!current()) return;
							setPanel({ status: "error", data: null, error: { code: err && err.code || "model_policy_unavailable", message: String(err && err.message || err || "未知错误"), phase: err && err.phase || "policy", status: err && err.status || 0 } });
						}
					})();
					return function () { loadSeq.current += 1; };
				}, [sid, reloadRequest.n]);
				const retryLoad = function (forceSync) { if (submittingRef.current) return; setReloadRequest(function (prev) { return { n: prev.n + 1, force: forceSync === true }; }); };
				const data = panel.status === "ready" ? panel.data : null;
				const choices = mossModelChoices(data || {});
				const readOnly = !!(data && (data.readOnly === true || data.canEdit === false));
				const catalogReady = !!(data && data.catalogStatus === "ready" && data.catalogEmpty !== true && choices.list.length > 0);
				const catalogEmpty = !!(data && data.catalogStatus === "ready" && (data.catalogEmpty === true || choices.list.length === 0));
				const roster = mossTeamMembersForModelUi(sid, draft.members);
				const leaderKey = sid || "leader"; const memberDefaultKey = "role-members";
				const updateTarget = function (key, updater) {
					setDraft(function (prev) {
						const next = { leader: prev.leader, member: prev.member, members: Object.assign({}, prev.members) };
						if (key === leaderKey || key === "leader") next.leader = updater(prev.leader);
						else if (key === memberDefaultKey) next.member = updater(prev.member);
						else next.members[key] = updater(prev.members[key]);
						return next;
					});
					setSaveError(""); setOutcome(null);
				};
				const handleModelChange = function (key, optionValue) {
					let parsed = null; try { parsed = JSON.parse(String(optionValue || "")); } catch (e) { parsed = null; }
					if (!Array.isArray(parsed) || parsed.length < 2) return;
					const provider = String(parsed[0]); const model = String(parsed[1]);
					updateTarget(key, function (prev) {
						const entry = choices.byKey[provider + "\u0000" + model];
						const next = { provider: provider, model: model };
						let effort = "";
						if (prev && prev.provider === provider && prev.model === model && prev.reasoningEffort && (!entry || !entry.efforts.length || entry.efforts.indexOf(prev.reasoningEffort) >= 0)) effort = prev.reasoningEffort;
						if (!effort && entry) effort = entry.defaultEffort && (!entry.efforts.length || entry.efforts.indexOf(entry.defaultEffort) >= 0) ? entry.defaultEffort : (entry.efforts[0] || "");
						if (effort) next.reasoningEffort = effort;
						return next;
					});
				};
				const handleEffortChange = function (key, value) {
					updateTarget(key, function (prev) { if (!prev) return prev; const next = { provider: prev.provider, model: prev.model }; if (value) next.reasoningEffort = String(value); return next; });
				};
				const membersEqual = function (a, b) { const ka = Object.keys(a || {}).filter(function (k) { return !!a[k]; }); const kb = Object.keys(b || {}).filter(function (k) { return !!b[k]; }); if (ka.length !== kb.length) return false; return ka.every(function (k) { return !!b[k] && mossSelectionEqual(a[k], b[k]); }); };
				const roleReady = !!(draft.leader && draft.member);
				const memberEntries = Object.keys(draft.members || {}).filter(function (k) { return !!draft.members[k]; });
				const changed = mode === "role" ? !(baseline.mode === "role" && mossSelectionEqual(draft.leader, baseline.leader) && mossSelectionEqual(draft.member, baseline.member)) : !(baseline.mode === "member" && membersEqual(draft.members, baseline.members));
				const applyEnabled = !submitting && panel.status === "ready" && !readOnly && catalogReady && (mode === "role" ? roleReady && changed : memberEntries.length > 0 && changed);
				const clearEnabled = !submitting && panel.status === "ready" && !readOnly && !!(data && data.policy);
				const runSave = async function (kind) {
					if (submittingRef.current || !data || readOnly) return;
					const teamId = teamIdRef.current; if (!teamId) { setSaveError("策略保存失败：团队不可用；已中止，未保存策略。"); return; }
					let policy = null; let resultKind = "cleared";
					if (kind !== "clear") {
						if (mode === "role") {
							if (!draft.leader || !draft.member) { setSaveError("请先为 Leader 与成员默认选择模型。"); return; }
							policy = { schemaVersion: 1, mode: "role", roles: { leader: mossSelectionPayload(draft.leader), member: mossSelectionPayload(draft.member) } }; resultKind = "saved-role";
						} else {
							const members = {}; memberEntries.forEach(function (id) { const sel = mossSelectionPayload(draft.members[id]); if (sel) members[id] = sel; });
							if (!Object.keys(members).length) { setSaveError("请先为至少一名成员选择模型覆盖。"); return; }
							policy = { schemaVersion: 1, mode: "member", members: members }; resultKind = "saved-member";
						}
					}
					submittingRef.current = true; setSubmitting(true); setSubmittingKind(kind === "clear" ? "clear" : "apply"); setSaveError(""); setOutcome(null); setRuntimeReceipt(null);
					try {
						const commandId = "dsh-model-policy-" + (kind === "clear" ? "clear" : mode) + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
						const res = await mossModelPolicyFetch(teamId, sid, "POST", "", { expectedRevision: Number(data.revision) || 0, commandId: commandId, expectedLeaderEpoch: data.leaderEpoch, policy: policy });
						if (!alive.current) return;
						if (res.status === 409) {
							const code = res.error && res.error.code || "conflict"; const message = res.error && res.error.message || "revision conflict";
							const latest = await mossModelPolicyFetch(teamId, sid, "GET");
							if (!alive.current) return;
							if (latest.ok && latest.body) {
								const latestParsed = mossPolicyStateFromData(latest.body);
								setPanel({ status: "ready", data: latest.body, error: null }); setBaseline(latestParsed.baseline);
								const latestReceipt = latest.body.runtimeApply && typeof latest.body.runtimeApply === "object" ? latest.body.runtimeApply : null;
								setRuntimeReceipt(latestReceipt ? { source: "get", receivedAt: Date.now(), runtimeApply: latestReceipt } : null);
								setSaveError("策略保存失败：" + code + "：" + message + "；已重新读取最新策略（revision " + String(latest.body.revision == null ? "?" : latest.body.revision) + "），你的草稿仍保留，未自动覆盖。");
							} else setSaveError("策略保存失败：" + code + "：" + message + "；重新读取最新策略失败，请稍后重试。");
							return;
						}
						if (!res.ok || !res.body || res.body.ok !== true) {
							const code = res.error && res.error.code || ("http_" + res.status); const message = res.error && res.error.message || ("HTTP " + res.status);
							setSaveError("策略保存失败：" + code + "：" + message + "；已中止，未保存策略。"); return;
						}
						const nextData = Object.assign({}, data, res.body);
						const parsed = mossPolicyStateFromData(nextData);
						setPanel({ status: "ready", data: nextData, error: null });
						setBaseline(parsed.baseline); setDraft({ leader: parsed.leader, member: parsed.member, members: parsed.members }); setMode(parsed.mode);
						const applyReceipt = res.body.runtimeApply && typeof res.body.runtimeApply === "object" ? res.body.runtimeApply : null;
						setRuntimeReceipt({ source: "save", receivedAt: Date.now(), actionKind: resultKind, runtimeApply: applyReceipt });
						setOutcome({ kind: resultKind, revision: nextData.revision, membersCount: Object.keys(parsed.members).length });
					} catch (e) { if (alive.current) setSaveError("策略保存失败：" + String(e && e.message || e) + "；已中止，未保存策略。"); }
					finally { if (alive.current) { submittingRef.current = false; setSubmitting(false); setSubmittingKind(""); } }
				};
				const routeText = function (sel) { return sel ? sel.provider + " / " + sel.model + (sel.reasoningEffort ? "（" + sel.reasoningEffort + "）" : "") : "未设置"; };
				const policy = data && data.policy ? data.policy : null;
				const savedRoles = policy && policy.roles && typeof policy.roles === "object" ? policy.roles : {};
				const savedLeader = mossSelectionFromSaved(savedRoles.leader || (policy && policy.leader) || null, choices);
				const savedMember = mossSelectionFromSaved(savedRoles.member || (policy && policy.member) || null, choices);
				const savedMembers = {}; if (policy && policy.members && typeof policy.members === "object") Object.keys(policy.members).forEach(function (k) { const s = mossSelectionFromSaved(policy.members[k], choices); if (s) savedMembers[k] = s; });
				const savedSummary = !policy
					? "尚未保存团队模型策略：当前没有持久化的角色默认或逐成员覆盖。"
					: policy.mode === "member"
						? "已持久化逐成员模型策略：" + Object.keys(savedMembers).map(function (k) { return k + " " + routeText(savedMembers[k]); }).join(" · ") + "。"
						: "已持久化角色模型策略：Leader " + routeText(savedLeader) + " · 成员 " + routeText(savedMember) + "。";
				const policyInvalid = !!(data && data.policy && (data.policyValidAgainstCatalog === false || (Array.isArray(data.unavailable) && data.unavailable.length > 0)));
				const unavailableText = data && Array.isArray(data.unavailable) && data.unavailable.length ? data.unavailable.map(function (x) { return typeof x === "string" ? x : (x && (x.path || x.model || JSON.stringify(x)) || ""); }).join("、") : "";
				const policyBox = (panel.status === "loading" || panel.status === "syncing")
					? h("div", { className: "moss-team-model-policy", "data-moss-team-model-policy": true, "data-moss-team-model-policy-status": "loading" }, h("div", { className: "moss-team-model-hint", "data-moss-team-model-policy-loading": true, role: "status" }, "正在读取角色模型策略…"))
					: (panel.status === "error" && panel.error && panel.error.phase === "policy")
						? h("div", { className: "moss-team-model-policy", "data-moss-team-model-policy": true, "data-moss-team-model-policy-status": "error" },
							h("div", { className: "moss-team-model-notice-line", "data-moss-team-model-policy-error": true, role: "alert" }, "模型策略读取失败：" + panel.error.code + "：" + panel.error.message + "；为避免误改模式，应用已禁用。"),
							h("div", null, h("button", { type: "button", "data-moss-team-model-policy-retry": true, disabled: submitting, onClick: function () { retryLoad(false); } }, "重试")))
						: panel.status === "ready"
							? h("div", { className: "moss-team-model-policy", "data-moss-team-model-policy": true, "data-moss-team-model-policy-status": policy ? (policy.mode === "member" ? "member" : "role") : "none" },
								h("div", { className: "moss-team-model-hint", "data-moss-team-model-policy-summary": true }, savedSummary),
								h("div", { className: "moss-team-model-caption", "data-moss-team-model-revision": String(data.revision == null ? "" : data.revision), "data-moss-team-model-catalog-revision": String(data.catalogRevision == null ? "" : data.catalogRevision), "data-moss-team-model-model-count": String(choices.list.length) }, "策略修订 " + String(data.revision == null ? "?" : data.revision) + " · 目录修订 " + String(data.catalogRevision == null ? "?" : data.catalogRevision) + " · 可用模型 " + String(choices.list.length) + " 个 / 提供方 " + String(choices.groups.length) + " 个"),
								readOnly ? h("div", { className: "moss-team-model-notice-line", "data-moss-team-model-readonly": true }, "当前为只读：仅可查看模型目录与策略，不能保存/清除。") : null,
								policyInvalid ? h("div", { className: "moss-team-model-unavailable", "data-moss-team-model-policy-invalid": true }, "已持久化策略引用的模型不在可用目录中" + (unavailableText ? "：" + unavailableText : "") + "；不会自动替换，请重新选择后保存。") : null)
							: null;
				const renderModelSelect = function (key, name, selection, disabled) {
					const routeKey = selection ? JSON.stringify([selection.provider, selection.model]) : "";
					const unavailable = !!(selection && !choices.byKey[selection.provider + "\u0000" + selection.model]);
					return h("select", { className: "moss-team-model-select", "data-moss-team-model-select": key, value: routeKey, disabled: !!disabled, "aria-label": name + " 模型", onChange: function (e) { if (!submittingRef.current) handleModelChange(key, e.target.value); } },
						!selection ? h("option", { value: "", disabled: true }, "请选择模型（当前未知）") : null,
						unavailable ? h("option", { value: routeKey, disabled: true }, selection.provider + " / " + selection.model + "（不可用）") : null,
						...choices.groups.map(function (group) { return h("optgroup", { key: group.id, label: group.name }, group.models.map(function (entry) { return h("option", { key: entry.routeKey, value: entry.routeKey }, entry.name); })); }));
				};
				const renderEffortSelect = function (key, name, selection, disabled) {
					const entry = selection ? choices.byKey[selection.provider + "\u0000" + selection.model] : null;
					const efforts = entry && entry.efforts.length ? entry.efforts : [];
					const current = selection && selection.reasoningEffort ? selection.reasoningEffort : "";
					const extra = current && efforts.indexOf(current) < 0 ? current : "";
					const opts = efforts.length ? efforts.map(function (e) { return h("option", { key: e, value: e }, e === (entry && entry.defaultEffort) ? e + "（默认）" : e); }) : [h("option", { key: "__default", value: "" }, "默认")];
					if (extra) opts.push(h("option", { key: "__extra", value: extra }, extra + "（不可用）"));
					const effortDisabled = !!disabled || !selection || (!efforts.length && !extra);
					return h("select", { className: "moss-team-model-effort", "data-moss-team-model-effort": key, value: current, disabled: effortDisabled, "aria-label": name + " 推理档位", onChange: function (e) { if (!submittingRef.current) handleEffortChange(key, e.target.value); } }, ...opts);
				};
				const renderTargetRow = function (opts) {
					const key = opts.key; const current = opts.current || null; const draftSel = opts.draft || null; const disabled = opts.disabled === true;
					const currentUnavailable = !!(current && !choices.byKey[current.provider + "\u0000" + current.model]);
					return h("div", { key: key, className: "moss-team-model-row", "data-moss-team-model-row": key, ...(opts.dataAttrs || {}), style: opts.depth && opts.depth > 1 ? { marginLeft: ((opts.depth - 1) * 16) + "px" } : undefined },
						h("div", { className: "moss-team-model-row-main" },
							h("div", { className: opts.depth && opts.depth > 1 ? "moss-team-model-row-name-nested" : "moss-team-model-row-name" }, opts.name),
							h("div", { className: "moss-team-model-hint", "data-moss-team-model-current": true }, opts.currentLabel || ("已持久化策略：" + (current ? routeText(current) : "未设置"))),
							currentUnavailable ? h("div", { className: "moss-team-model-unavailable", "data-moss-team-model-unavailable": true }, "当前路由 " + routeText(current) + " 不在可用目录中（不可用），不会自动替换") : null,
							draftSel && !choices.byKey[draftSel.provider + "\u0000" + draftSel.model] ? h("div", { className: "moss-team-model-unavailable", "data-moss-team-model-draft-unavailable": true }, "草稿模型 " + routeText(draftSel) + " 不在可用目录中（不可用），请重新选择") : null,
							opts.caption ? h("div", { className: "moss-team-model-caption" }, opts.caption) : null,
							opts.hint ? h("div", { className: "moss-team-model-caption" }, opts.hint) : null),
						h("div", { className: "moss-team-model-controls" }, renderModelSelect(key, opts.name, draftSel, disabled), renderEffortSelect(key, opts.name, draftSel, disabled)));
				};
				const controlsDisabled = submitting || readOnly || !catalogReady || panel.status !== "ready";
				const modeTabs = h("div", { className: "moss-team-model-modes", role: "tablist", "aria-label": "团队模型设置方式" },
					h("button", { type: "button", role: "tab", id: "moss-team-model-tab-role", className: "moss-team-model-mode", "data-moss-team-model-mode": "role", "aria-selected": mode === "role" ? "true" : "false", "aria-controls": "moss-team-model-panel", tabIndex: mode === "role" ? 0 : -1, disabled: controlsDisabled, onClick: function () { if (!submittingRef.current) { setMode("role"); setSaveError(""); setOutcome(null); } }, onKeyDown: function (e) { if (e.key === "ArrowRight" && !submittingRef.current) setMode("member"); if (e.key === "ArrowLeft" && !submittingRef.current) setMode("role"); } }, "按角色"),
					h("button", { type: "button", role: "tab", id: "moss-team-model-tab-member", className: "moss-team-model-mode", "data-moss-team-model-mode": "member", "aria-selected": mode === "member" ? "true" : "false", "aria-controls": "moss-team-model-panel", tabIndex: mode === "member" ? 0 : -1, disabled: controlsDisabled, onClick: function () { if (!submittingRef.current) { setMode("member"); setSaveError(""); setOutcome(null); } }, onKeyDown: function (e) { if (e.key === "ArrowLeft" && !submittingRef.current) setMode("role"); if (e.key === "ArrowRight" && !submittingRef.current) setMode("member"); } }, "逐成员"));
				const leaderRow = renderTargetRow({ key: leaderKey, name: "Leader", current: baseline.leader, draft: draft.leader, disabled: controlsDisabled, dataAttrs: { "data-moss-team-model-leader": true }, currentLabel: "已持久化策略：" + (baseline.leader ? routeText(baseline.leader) : "未设置"), hint: "主会话（根）" });
				const roleMemberRow = renderTargetRow({ key: memberDefaultKey, name: "成员默认模型", current: baseline.member, draft: draft.member, disabled: controlsDisabled, dataAttrs: { "data-moss-team-model-role-members": true }, currentLabel: "已持久化策略：" + (baseline.member ? routeText(baseline.member) : "未设置"), hint: roster.length ? "当前团队 " + roster.length + " 名可覆盖成员" : "当前团队没有可切换成员；保存后运行时 targets 仅含 Leader 或现有可切换成员；新成员创建时由运行时按 roles.member 默认注入。", caption: "保存后由运行时应用到回执 targets 中的现有目标；新成员默认仅在创建时由运行时注入，不在保存回执 targets 内。" });
				const rolePanel = mode === "role"
					? h("div", { className: "moss-team-model-section", "data-moss-team-model-role-panel": true },
						h("div", { className: "moss-team-model-notice-line", "data-moss-team-model-role-copy": true }, "按角色：保存 Leader 与成员的角色模型默认到团队策略；保存后由运行时应用到回执 targets 中的现有目标，新成员默认仅在创建时由运行时注入（不在保存 targets 内）。"),
						h("div", { className: "moss-team-model-section-title" }, "Leader"),
						leaderRow,
						h("div", { className: "moss-team-model-section-title" }, "所有成员（" + String(roster.length) + " 人）"),
						!roleReady ? h("div", { className: "moss-team-model-notice-line", "data-moss-team-model-policy-incomplete": true }, "请先为 Leader 与成员默认选择可用模型，才能保存角色默认策略。") : null,
						roleMemberRow)
					: h("div", { className: "moss-team-model-section", "data-moss-team-model-member-panel": true },
						h("div", { className: "moss-team-model-notice-line", "data-moss-team-model-member-copy": true }, "逐成员：只为已选择的成员保存模型覆盖；保存后由运行时按回执 targets 应用到可切换成员，未列入 targets 的成员不在本次回执内。"),
						h("div", { className: "moss-team-model-section-title" }, "逐成员（" + String(roster.length) + " 名可覆盖）"),
						roster.length === 0 ? h("div", { className: "moss-team-model-hint", "data-moss-team-model-no-members": true }, "当前团队没有可切换的成员。") : null,
						h("div", { className: "moss-team-model-rows" }, roster.map(function (member) {
							const saved = baseline.members[member.sessionId] || null;
							const draftSel = draft.members[member.sessionId] || null;
							return renderTargetRow({ key: member.sessionId, name: member.displayName, depth: member.depth, current: saved, draft: draftSel, disabled: controlsDisabled, dataAttrs: { "data-moss-team-model-member-id": member.sessionId, "data-moss-team-model-depth": String(member.depth), "data-moss-team-model-member-mode": member.mode }, currentLabel: saved ? "已持久化策略：" + routeText(saved) : "尚未持久化覆盖", caption: member.path, hint: member.savedOverride ? "已持久化的逐成员覆盖" : (member.running ? "运行中" : "空闲") });
						})));
				const bodyContent = panel.status === "loading" || panel.status === "syncing"
					? h("div", { className: "moss-team-model-hint", "data-moss-team-model-loading": true, role: "status" }, panel.status === "syncing" ? "正在同步模型目录…" : "正在读取模型目录与团队名单…")
					: panel.status === "error" && panel.error && panel.error.phase === "catalog"
						? h("div", { className: "moss-team-model-error", "data-moss-team-model-error": true, role: "alert" },
							h("div", { className: "moss-team-model-notice-line" }, "模型目录加载失败：" + panel.error.code + "：" + panel.error.message),
							h("div", null, h("button", { type: "button", "data-moss-team-model-retry": true, disabled: submitting, onClick: function () { retryLoad(true); } }, "重试")))
						: catalogEmpty
							? h("div", { className: "moss-team-model-section", "data-moss-team-model-empty": true, role: "status" },
								h("div", { className: "moss-team-model-hint" }, "暂无可用模型：模型目录为空，请检查模型配置后重试。"),
								h("div", null, h("button", { type: "button", "data-moss-team-model-retry": true, disabled: submitting, onClick: function () { retryLoad(true); } }, "重试")))
							: catalogReady ? h("div", { className: "moss-team-model-section" }, modeTabs, h("div", { role: "tabpanel", id: "moss-team-model-panel", "aria-labelledby": mode === "role" ? "moss-team-model-tab-role" : "moss-team-model-tab-member", className: "moss-team-model-section" }, rolePanel)) : null;
				const outcomeText = outcome ? (outcome.kind === "saved-role" ? "已保存角色模型策略（revision " + String(outcome.revision) + "），团队策略已持久化。" : outcome.kind === "saved-member" ? "已保存逐成员模型策略（revision " + String(outcome.revision) + "，" + String(outcome.membersCount) + " 项覆盖），团队策略已持久化。" : "已清除模型策略（revision " + String(outcome.revision) + "），团队策略持久化状态已更新；已同步模型目录保留。") : null;
				const applyLabel = submitting ? (submittingKind === "clear" ? "正在清除策略…" : "正在保存策略…") : (mode === "role" ? "保存角色策略" : "保存逐成员策略");
				const progressText = submitting ? (submittingKind === "clear" ? "正在清除模型策略…" : (mode === "role" ? "正在保存角色模型策略…" : "正在保存逐成员模型策略…")) : null;
				const modeNoticeText = mode === "role" ? "按角色：保存 Leader 与成员的角色模型默认到团队策略；保存后由运行时应用到回执 targets 中的现有目标，新成员默认仅在创建时由运行时注入（不在保存 targets 内）。" : "逐成员：只为已选择的成员保存模型覆盖；保存后由运行时按回执 targets 应用到可切换成员，未列入 targets 的成员不在本次回执内。";
				const runtimeView = mossRuntimeReceiptView(runtimeReceipt, { policy: policy, revision: data && data.revision != null ? data.revision : null });
				const runtimeBox = panel.status === "ready" ? h("div", { className: "moss-team-model-runtime moss-team-model-runtime-" + runtimeView.status, "data-moss-team-model-runtime-apply": true, "data-moss-team-model-runtime-status": runtimeView.status, "data-moss-team-model-runtime-source": runtimeView.source || "none", "data-moss-team-model-runtime-trigger": runtimeView.trigger || "", "data-moss-team-model-runtime-revision": runtimeView.revision == null ? "" : String(runtimeView.revision), "data-moss-team-model-runtime-applied": String(runtimeView.counts.applied), "data-moss-team-model-runtime-cached": String(runtimeView.counts.cached), "data-moss-team-model-runtime-failed": String(runtimeView.counts.failed), "data-moss-team-model-runtime-targets": String(runtimeView.counts.targets), "data-moss-team-model-runtime-replayed": runtimeView.replayed ? "true" : "false", "data-moss-team-model-runtime-cleared": runtimeView.cleared ? "true" : "false", "data-moss-team-model-runtime-received-at": runtimeView.receivedAt ? String(runtimeView.receivedAt) : "" },
					h("div", { className: "moss-team-model-runtime-summary", "data-moss-team-model-runtime-summary": true, role: "status", "aria-live": "polite" }, runtimeView.summary),
					runtimeView.countsText ? h("div", { className: "moss-team-model-runtime-counts", "data-moss-team-model-runtime-counts": true }, runtimeView.countsText) : null,
					runtimeView.sourceNote ? h("div", { className: "moss-team-model-runtime-meta", "data-moss-team-model-runtime-meta": true }, runtimeView.sourceNote) : null,
					runtimeView.targets.length ? h("div", { className: "moss-team-model-runtime-targets", "data-moss-team-model-runtime-targets-list": true }, runtimeView.targets.map(function (target) {
						return h("div", { key: target.key, className: "moss-team-model-runtime-target moss-team-model-runtime-target-" + target.status, "data-moss-team-model-runtime-target": target.target, "data-moss-team-model-runtime-target-status": target.status, "data-moss-team-model-runtime-target-session": target.sessionId, "data-moss-team-model-runtime-target-code": target.code },
							h("div", { className: "moss-team-model-runtime-target-heading", "data-moss-team-model-runtime-target-heading": true }, target.heading),
							h("div", { className: "moss-team-model-runtime-target-detail", "data-moss-team-model-runtime-target-detail": true }, target.detail));
					})) : null,
					runtimeView.notes.map(function (note, idx) { return h("div", { key: "runtime-note-" + idx, className: "moss-team-model-runtime-note", "data-moss-team-model-runtime-note": true }, note); })
				) : null;
				const dialog = h("div", { ref: dialogRef, tabIndex: -1, role: "dialog", "aria-modal": "true", "aria-labelledby": "moss-team-model-title", "data-moss-team-model-dialog": true },
					h("div", { className: "moss-team-model-header" }, h(MossGlyph, { size: 20 }), h("h2", { id: "moss-team-model-title", className: "moss-team-model-title" }, "团队模型设置"), h("button", { type: "button", className: "moss-team-model-close", "data-moss-team-model-close": true, "aria-label": "关闭团队模型设置", title: "关闭（Esc）", disabled: submitting, onClick: requestClose }, "✕")),
					h("div", { className: "moss-team-model-body", "data-moss-team-model-body": true },
						h(MossModePanel, { sessionId: props.sid }),
						h("section", { className: "moss-team-model-section", "data-moss-team-model-section": "model", "aria-labelledby": "moss-team-model-section-title" },
							h("div", { className: "moss-team-model-section-head", "data-moss-team-model-section-head": true }, h("h3", { id: "moss-team-model-section-title", className: "moss-team-model-section-title", "data-moss-team-model-section-title": true }, "模型配置"), h("span", { className: "moss-team-model-section-hint", "data-moss-team-model-section-hint": true }, "按角色或逐成员调整当前团队模型")),
							h("div", { className: "moss-team-model-notice", "data-moss-team-model-notice": true },
								h("div", { className: "moss-team-model-notice-strong" }, "模型目录与模型策略由团队后端真实持久化；运行时应用结果以每次保存响应的 runtimeApply 逐项目标回执为准。"),
								h("div", { "data-moss-team-model-mode-notice": mode }, modeNoticeText),
								h("div", null, "保存只持久化团队策略并由运行时按回执应用 targets；不修改历史消息、不停止/重启正在运行成员，不伪称跨会话原子切换。")),
							policyBox,
							runtimeBox,
							bodyContent,
							saveError ? h("div", { className: "moss-team-model-error", "data-moss-team-model-policy-save-error": true, role: "alert" }, h("div", { className: "moss-team-model-result-failure" }, saveError)) : null,
							outcome && outcomeText ? h("div", { className: "moss-team-model-result", "data-moss-team-model-summary": true, role: "status", "aria-live": "polite" }, h("div", { className: "moss-team-model-result-success", "data-moss-team-model-policy-result": outcome.kind.indexOf("saved") === 0 ? "saved" : "cleared", "data-moss-team-model-policy-result-kind": outcome.kind }, outcomeText)) : null,
							submitting && progressText ? h("div", { className: "moss-team-model-hint", "data-moss-team-model-progress": true, role: "status", "aria-live": "polite" }, progressText) : null)),
					h("div", { className: "moss-team-model-footer", "data-moss-team-model-footer": true },
						h("div", { className: "moss-team-model-footer-hint" }, "推理档位按所选模型的可用档位（目录未提供档位时仅保存模型）。保存后持久化团队策略，运行时应用结果按 runtimeApply targets 逐项显示；部分失败不回滚已持久化策略，不伪称跨会话原子切换。"),
						h("button", { type: "button", "data-moss-team-model-clear": true, disabled: !clearEnabled, onClick: function () { void runSave("clear"); } }, submitting && submittingKind === "clear" ? "正在清除策略…" : "清除策略"),
						h("button", { type: "button", "data-moss-team-model-cancel": true, disabled: submitting, onClick: requestClose }, "取消"),
						h("button", { type: "button", className: "moss-team-model-primary", "data-moss-team-model-apply": true, disabled: !applyEnabled, onClick: function () { void runSave("apply"); } }, applyLabel)));
				return portalToBody(h("div", { "data-moss-team-model-overlay": true, style: { position: "fixed", inset: 0, zIndex: 10080, display: "flex", alignItems: "center", justifyContent: "center", padding: "12px", boxSizing: "border-box", background: "rgba(0,0,0,.32)" }, onClick: function (event) { if (event && event.target === event.currentTarget) requestClose(); } }, dialog));
			}
			function MossTaskBoard(props) {
				const sid = typeof props.sessionId === "string" ? props.sessionId.trim() : "";
				const [tab, setTab] = React.useState("tasks");
				const [view, setView] = React.useState({ loading: true, error: null, summary: null, items: [], teamId: null });
				const [filter, setFilter] = React.useState("active");
				const [viewMode, setViewMode] = React.useState("tree");
				const [expanded, setExpanded] = React.useState({});
				const [detail, setDetail] = React.useState(null);
				const [menuId, setMenuId] = React.useState(null);
				const [discussion, setDiscussion] = React.useState(null);
				const [activityMenu, setActivityMenu] = React.useState(false);
				const [activitySelection, setActivitySelection] = React.useState([]);
				const [coop, setCoop] = React.useState({ loading: true, enabled: false, expiresAtMs: null, leaderEpoch: null, error: null, busy: false });
				const [newOpen, setNewOpen] = React.useState(false);
				const [newTitle, setNewTitle] = React.useState("");
				const [opBusy, setOpBusy] = React.useState(false);
				const [opMsg, setOpMsg] = React.useState(null);
				const [events, setEvents] = React.useState({ loading: false, error: null, items: [] });
				const [eventTypeFilter, setEventTypeFilter] = React.useState("all");
				const [settings, setSettings] = React.useState({ loading: false, error: null, revision: 0, values: {}, saved: null, busy: false });
				const [blockReason, setBlockReason] = React.useState("");
				const [progressText, setProgressText] = React.useState("");
				const [submitComment, setSubmitComment] = React.useState("");
				const [unblockReason, setUnblockReason] = React.useState("");
				const [savedComment, setSavedComment] = React.useState(null);
				const [editTitle, setEditTitle] = React.useState("");
				const [editWeight, setEditWeight] = React.useState("");
				const [editAgent, setEditAgent] = React.useState("");
				const [editBrief, setEditBrief] = React.useState("");
				const [panelModal, setPanelModal] = React.useState(null);
				const modalRef = React.useRef(null);
				const modalTriggerRef = React.useRef(null);
				const contextEpochRef = React.useRef(0);
				const detailRequestRef = React.useRef(0);
				const loadRequestRef = React.useRef(0);
			const settingsRequestRef = React.useRef(0);
			const settingsCopyRef = React.useRef(0);
			const coopRequestRef = React.useRef(0);
			const eventsRequestRef = React.useRef(0);
				const activeDetailIdRef = React.useRef(null);
				activeDetailIdRef.current = detail && detail.id ? detail.id : null;
				const discussionTriggerRef = React.useRef(null);
				const alive = React.useRef(true);
				React.useEffect(function () { return function () { alive.current = false; }; }, []);
				const callTool = function (teamId, name, args, commandId) {
					return fetch(wbToolName(name) + encodeURIComponent(teamId), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-moss-leader-session-id": sid }, body: JSON.stringify({ toolVersion: "1", arguments: args || {}, commandId: commandId || ("dsh-wb-" + name + "-" + Date.now()) }) })
						.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { status: r.status, body: j }; }); });
				};
				const load = function () {
					if (!sid) return;
					const requestId = ++loadRequestRef.current;
					fetch("/moss-team/client/authority?sessionId=" + encodeURIComponent(sid), { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }).then(function (a) {
						if (!alive.current || requestId !== loadRequestRef.current) return;
						const teamId = a && typeof a.teamId === "string" ? a.teamId : null;
						if (!teamId) { setView(function (v) { return Object.assign({}, v, { loading: false, error: "无法确定团队", teamId: null }); }); return; }
						const listAll = function (cursor, acc) {
							const args = { limit: 50 }; if (cursor) args.cursor = cursor;
							return callTool(teamId, "dmt_list", args).then(function (res) {
								if (res.status !== 200 || !res.body || res.body.ok !== true || !res.body.data) return { error: "dmt_list " + res.status, items: acc };
								const d = res.body.data; const next = acc.concat(Array.isArray(d.items) ? d.items : []);
								if (d.truncated === true && d.nextCursor && next.length < 400) return listAll(d.nextCursor, next);
								return { items: next, error: null };
							});
						};
						Promise.all([callTool(teamId, "dmt_summary", {}), listAll(null, [])]).then(function (res) {
							if (!alive.current || requestId !== loadRequestRef.current) return;
							const sum = res[0], list = res[1];
							if (sum.status !== 200 || !sum.body || sum.body.ok !== true) { setView({ loading: false, error: (sum.body && sum.body.error && sum.body.error.message) || ("dmt_summary " + sum.status), summary: null, items: [], teamId: teamId }); return; }
							setView({ loading: false, error: list.error, summary: sum.body.data, items: list.items, teamId: teamId });
						}).catch(function (e) { if (alive.current && requestId === loadRequestRef.current) setView({ loading: false, error: String(e && e.message || e), summary: null, items: [], teamId: teamId }); });
					});
				};
			const loadEvents = function () {
				if (!sid || !view.teamId) return;
				const requestId = ++eventsRequestRef.current;
				setEvents(function (e) { return Object.assign({}, e, { loading: true, error: null }); });
				callTool(view.teamId, "dmt_events", { limit: 50 }).then(function (res) {
					if (!alive.current || requestId !== eventsRequestRef.current) return;
						if (res.status !== 200 || !res.body || res.body.ok !== true) { setEvents({ loading: false, error: (res.body && res.body.error && res.body.error.message) || ("dmt_events " + res.status), items: [] }); return; }
						const d = res.body.data || {}; const raw = Array.isArray(d.events) ? d.events : (Array.isArray(d.items) ? d.items : []);
						const cutoff = Date.now() - 24 * 3600 * 1000;
						const filtered = raw.filter(function (ev) {
							const t = wbMs(ev.occurredAtMs || ev.createdAtMs || ev.timestampMs || ev.atMs || ev.at || 0);
							return !Number.isFinite(t) || t <= 0 || t >= cutoff;
						});
						setEvents({ loading: false, error: null, items: filtered });
				}).catch(function (e) { if (alive.current && requestId === eventsRequestRef.current) setEvents({ loading: false, error: String(e && e.message || e), items: [] }); });
				};
				React.useEffect(function () { load(); const timer = setInterval(function () { if (!document.hidden && !opBusy && !detail && !newOpen) load(); }, 5000); const focus = function () { if (!document.hidden && !opBusy && !detail) load(); }; window.addEventListener("focus", focus); return function () { clearInterval(timer); window.removeEventListener("focus", focus); }; }, [sid, opBusy, detail]);
				React.useEffect(function () { if (tab === "events") loadEvents(); if (tab === "settings") loadSettings(); }, [tab, view.teamId]);
				const loadCoop = function () {
					if (!view.teamId || !sid) return;
					const requestId = ++coopRequestRef.current;
					fetch("/moss-team/client/settings/coop?teamId=" + encodeURIComponent(view.teamId), { credentials: "same-origin", headers: { "x-moss-leader-session-id": sid } })
						.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); })
						.then(function (res) { if (!alive.current || requestId !== coopRequestRef.current) return; if (res.ok && res.body) setCoop(function (c) { return Object.assign({}, c, { loading: false, busy: false, enabled: res.body.enabled === true, expiresAtMs: res.body.expiresAtMs == null ? null : res.body.expiresAtMs, leaderEpoch: res.body.leaderEpoch == null ? c.leaderEpoch : res.body.leaderEpoch, status: res.body.status, error: null }); }); else setCoop(function (c) { return Object.assign({}, c, { loading: false, busy: false, error: (res.body && res.body.error && res.body.error.message) || ("coop " + res.status) }); }); })
						.catch(function (e) { if (alive.current && requestId === coopRequestRef.current) setCoop(function (c) { return Object.assign({}, c, { loading: false, error: String(e && e.message || e) }); }); });
				};
				React.useEffect(function () { loadCoop(); }, [view.teamId, sid]);
				useMossDialogFocus({ open: !!panelModal, dialogRef: modalRef, busy: !!(panelModal && panelModal.busy), onClose: function () { setPanelModal(null); }, triggerRef: modalTriggerRef });
				const toggleCoop = function () {
					if (!view.teamId || !sid || coop.busy || coop.loading) return;
					if (coop.leaderEpoch == null) { loadCoop(); return; }
					const next = !coop.enabled;
					const epoch = contextEpochRef.current;
					const requestId = ++coopRequestRef.current;
					setCoop(function (c) { return Object.assign({}, c, { busy: true, error: null }); });
					const body = { enabled: next, expectedLeaderEpoch: coop.leaderEpoch, commandId: "dsh-coop-" + Date.now() };
					if (next) body.ttlMs = 3600000;
					fetch("/moss-team/client/settings/coop?teamId=" + encodeURIComponent(view.teamId), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-moss-leader-session-id": sid }, body: JSON.stringify(body) })
						.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); })
						.then(function (res) {
							if (!alive.current || requestId !== coopRequestRef.current) return;
							const current = epoch === contextEpochRef.current;
							if (res.ok && res.body && res.body.ok === true) {
								const st = res.body.state || {};
								setCoop(function (c) { return Object.assign({}, c, { loading: false, busy: false, enabled: st.enabled === true, expiresAtMs: st.expiresAtMs == null ? null : st.expiresAtMs, leaderEpoch: st.leaderEpoch == null ? c.leaderEpoch : st.leaderEpoch, status: st.status, error: null }); });
								return;
							}
							const msg = (res.body && res.body.error && res.body.error.message) || ("coop " + res.status);
							if (current) { setCoop(function (c) { return Object.assign({}, c, { busy: false, error: msg }); }); setOpMsg({ ok: false, text: "协同模式切换失败：" + msg }); }
							else setCoop(function (c) { return Object.assign({}, c, { busy: false }); });
						})
						.catch(function (e) { if (!alive.current || requestId !== coopRequestRef.current) return; if (epoch === contextEpochRef.current) { const msg = String(e && e.message || e); setCoop(function (c) { return Object.assign({}, c, { busy: false, error: msg }); }); setOpMsg({ ok: false, text: "协同模式切换失败：" + msg }); } else setCoop(function (c) { return Object.assign({}, c, { busy: false }); }); });
				};
				React.useEffect(function () {
					if (!menuId) return undefined;
					const menu = document.querySelector('[data-moss-task-menu="' + menuId + '"]');
					const first = menu && menu.querySelector('button:not([disabled])');
					if (first) setTimeout(function () { if (document.contains(first)) first.focus(); }, 0);
					const onKey = function (e) {
						if (e.key !== "Escape") return;
						e.preventDefault(); e.stopPropagation();
						const id = menuId;
						setMenuId(null);
						setTimeout(function () { const trigger = document.querySelector('[data-moss-task-more="' + id + '"]'); if (trigger) trigger.focus(); }, 0);
					};
					const onPointer = function (e) {
						const m = document.querySelector('[data-moss-task-menu]');
						const trigger = document.querySelector('[data-moss-task-more][aria-expanded="true"]');
						if (m && !m.contains(e.target) && !(trigger && trigger.contains(e.target))) setMenuId(null);
					};
					document.addEventListener("keydown", onKey, true);
					document.addEventListener("mousedown", onPointer, true);
					return function () { document.removeEventListener("keydown", onKey, true); document.removeEventListener("mousedown", onPointer, true); };
				}, [menuId]);
				const wbMenuNav = function (e) {
					const menu = e.currentTarget; const items = Array.prototype.slice.call(menu.querySelectorAll('button:not([disabled])'));
					if (!items.length) return;
					const idx = items.indexOf(document.activeElement);
					let next = null;
					if (e.key === "ArrowDown") next = (idx + 1) % items.length;
					else if (e.key === "ArrowUp") next = (idx - 1 + items.length) % items.length;
					else if (e.key === "Home") next = 0;
					else if (e.key === "End") next = items.length - 1;
					else if (e.key === "Tab") { setMenuId(null); return; }
					else return;
					e.preventDefault(); items[next].focus();
				};
				const clearOpFeedback = function () {
					contextEpochRef.current += 1;
					setOpMsg(null);
					setMenuId(null);
				};
				const openPanelModal = function (payload, trigger) {
					modalTriggerRef.current = trigger || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
					clearOpFeedback();
					setPanelModal(payload);
				};
				const openDiscussion = function (payload, trigger) {
					discussionTriggerRef.current = trigger || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
					clearOpFeedback();
					setDiscussion(payload);
				};
				const selectTask = function (id, mode, keepDrafts, preserve) {
					if (!view.teamId || !sid) return Promise.resolve({ ok: false, error: "no-team" });
					const detailMode = mode === "discussion" || mode === "review" ? mode : "overview";
					setMenuId(null);
					if (keepDrafts !== true) { setBlockReason(""); setProgressText(""); setSubmitComment(""); setUnblockReason(""); setSavedComment(null); setPanelModal(null); clearOpFeedback(); }
					const epoch = contextEpochRef.current;
					const requestId = ++detailRequestRef.current;
					const isCurrent = function () { return mossRequestCurrent(alive.current, requestId, detailRequestRef.current, epoch, contextEpochRef.current); };
					setDetail({ id: id, mode: detailMode, loading: true, data: null, error: null });
					return callTool(view.teamId, "dmt_detail", { id: id, sections: ["core", "detail", "tree", "events", "comments", "children", "attachments", "reviews"] }).then(function (res) {
						if (!alive.current) return { ok: false, error: "unmounted" };
						if (!isCurrent()) return { ok: false, stale: true };
						if (res.status === 200 && res.body && res.body.ok === true) {
							const data = res.body.data || {}; const n = data.core || data.node || data.item || data;
							const keepFields = preserve && Array.isArray(preserve.fields) ? preserve.fields : []; const pv = preserve && preserve.values || {};
							const authTitle = n.title == null ? "" : String(n.title); const authWeight = n.weight == null ? "" : String(n.weight); const authAgent = n.agent == null ? "" : String(n.agent); const authBrief = n.brief != null ? String(n.brief) : String((n.descPreview && n.descPreview.text) || "");
							setEditTitle(keepFields.indexOf("title") >= 0 ? String(pv.title == null ? "" : pv.title) : authTitle);
							setEditWeight(keepFields.indexOf("weight") >= 0 ? String(pv.weight == null ? "" : pv.weight) : authWeight);
							setEditAgent(keepFields.indexOf("agent") >= 0 ? String(pv.agent == null ? "" : pv.agent) : authAgent);
							setEditBrief(keepFields.indexOf("brief") >= 0 ? String(pv.brief == null ? "" : pv.brief) : authBrief);
							setDetail({ id: id, mode: detailMode, loading: false, data: data, error: null });
							return { ok: true, data: data };
						}
						const errText = (res.body && res.body.error && res.body.error.message) || ("dmt_detail " + res.status);
						setDetail({ id: id, mode: detailMode, loading: false, data: null, error: errText });
						return { ok: false, error: errText };
					}).catch(function (e) { const errText = String(e && e.message || e); if (isCurrent()) setDetail({ id: id, mode: detailMode, loading: false, data: null, error: errText }); return { ok: false, error: errText, stale: !isCurrent() }; });
				};
				const runAction = function (name, args, okText) {
					if (!view.teamId || opBusy) return Promise.resolve({ ok: false, text: "操作正在进行中" });
					const epoch = contextEpochRef.current;
					const targetId = args && typeof args.id === "string" ? String(args.id) : null;
					setOpBusy(true); setOpMsg(null); setMenuId(null);
					return callTool(view.teamId, name, args).then(function (res) {
						const ok = res.status === 200 && res.body && res.body.ok === true;
						let text = "";
						if (ok) { const data = res.body.data || {}; text = typeof okText === "function" ? okText(data) : (okText || "操作已完成"); }
						else { const err = res.body && res.body.error; text = "操作失败：" + ((err && ((err.code ? err.code + "：" : "") + (err.message || ""))) || (name + " " + res.status)); }
						const current = alive.current && epoch === contextEpochRef.current && (activeDetailIdRef.current === null || activeDetailIdRef.current === targetId);
						if (alive.current && current) setOpMsg({ ok: ok, text: text });
						if (res.status === 200 && res.body && res.body.ok === true) {
							load();
							setTimeout(function () { if (alive.current) load(); }, 700);
							if (detail && detail.id && current) {
								selectTask(detail.id, detail.mode || "overview", true);
								setTimeout(function () { if (alive.current && epoch === contextEpochRef.current) selectTask(detail.id, detail.mode || "overview", true); }, 700);
							}
						}
						return { ok: ok, text: text, data: ok ? (res.body.data || {}) : null, current: current, stale: !current, epoch: epoch, targetId: targetId };
					}).catch(function (e) { const text = "操作失败：" + String(e && e.message || e); const current = alive.current && epoch === contextEpochRef.current && (activeDetailIdRef.current === null || activeDetailIdRef.current === targetId); if (alive.current && current) setOpMsg({ ok: false, text: text }); return { ok: false, text: text, data: null, current: current, stale: !current, epoch: epoch, targetId: targetId }; }).then(function (r) { if (alive.current) setOpBusy(false); return r; });
				};
				const createTask = function () {
					const title = String(newTitle || "").trim();
					if (!title || !view.teamId || !sid || opBusy) return;
					const epoch = contextEpochRef.current;
					setOpBusy(true); setOpMsg(null);
					callTool(view.teamId, "dmt_create", { title: title, kind: "impl", weight: 3 }).then(function (res) {
						const current = alive.current && epoch === contextEpochRef.current;
						if (res.status === 200 && res.body && res.body.ok === true) { if (current) { setNewTitle(""); setNewOpen(false); setOpMsg({ ok: true, text: "已创建 " + String((res.body.data && (res.body.data.taskId || (res.body.data.node && res.body.data.node.id))) || "") }); } if (alive.current) load(); }
						else if (current) setOpMsg({ ok: false, text: "创建失败：" + ((res.body && res.body.error && res.body.error.message) || ("dmt_create " + res.status)) });
					}).catch(function (e) { if (alive.current && epoch === contextEpochRef.current) setOpMsg({ ok: false, text: "创建失败：" + String(e && e.message || e) }); }).then(function () { if (alive.current) setOpBusy(false); });
				};
				const loadSettings = function () {
					if (!sid || !view.teamId) return;
					const requestId = ++settingsRequestRef.current; const epoch = contextEpochRef.current;
					const current = function () { return alive.current && requestId === settingsRequestRef.current && epoch === contextEpochRef.current; };
					setSettings(function (s) { return Object.assign({}, s, { loading: true, error: null }); });
					fetch("/moss-team/client/settings/config?teamId=" + encodeURIComponent(view.teamId), { credentials: "same-origin", headers: { "x-moss-leader-session-id": sid } }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); }).then(function (res) {
						if (!current()) return;
						if (!res.ok) { setSettings(function (s) { return Object.assign({}, s, { loading: false, error: (res.body && res.body.error && res.body.error.message) || ("设置读取失败 " + res.status) }); }); return; }
						const d = res.body || {}; const values = {};
						WB_SETTINGS_FIELDS.forEach(function (f) { values[f[0]] = f[2] || ""; });
						(Array.isArray(d.fields) ? d.fields : []).forEach(function (f) { if (f && f.key) values[f.key] = f.value == null ? "" : String(f.value); });
						setSettings({ loading: false, error: null, revision: Number(d.revision || 0), values: values, saved: null, busy: false });
					}).catch(function (e) { if (current()) setSettings(function (s) { return Object.assign({}, s, { loading: false, error: String(e && e.message || e) }); }); });
				};
				const saveSettings = function () {
					if (settings.busy || !view.teamId) return;
					const requestId = ++settingsRequestRef.current; const epoch = contextEpochRef.current;
					const current = function () { return alive.current && requestId === settingsRequestRef.current && epoch === contextEpochRef.current; };
					setSettings(function (s) { return Object.assign({}, s, { busy: true, error: null, saved: null }); });
					const patch = {}; Object.keys(settings.values).forEach(function (k) { patch[k] = settings.values[k]; });
					fetch("/moss-team/client/settings/config?teamId=" + encodeURIComponent(view.teamId), { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-moss-leader-session-id": sid }, body: JSON.stringify({ expectedRevision: settings.revision, commandId: "dsh-settings-" + Date.now(), patch: patch }) }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); }).then(function (res) {
						if (!current()) return;
						if (!res.ok) { setSettings(function (s) { return Object.assign({}, s, { busy: false, error: "保存失败：" + ((res.body && res.body.error && res.body.error.message) || res.status) }); }); return; }
						const d = res.body || {};
						setSettings(function (s) { return Object.assign({}, s, { busy: false, revision: Number(d.revision == null ? s.revision : d.revision), error: null, saved: "已保存（配置版本 " + String(d.revision == null ? "?" : d.revision) + "）" }); });
					}).catch(function (e) { if (current()) setSettings(function (s) { return Object.assign({}, s, { busy: false, error: String(e && e.message || e) }); }); });
				};
				const copySettings = function () {
					const copyId = ++settingsCopyRef.current; const token = settingsRequestRef.current; const epoch = contextEpochRef.current;
					const current = function () { return alive.current && copyId === settingsCopyRef.current && token === settingsRequestRef.current && epoch === contextEpochRef.current; };
					try {
						if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") throw new Error("剪贴板不可用");
						navigator.clipboard.writeText(JSON.stringify(settings.values)).then(function () {
							if (current()) setSettings(function (s) { return Object.assign({}, s, { saved: "配置已复制", error: null }); });
						}).catch(function (e) {
							if (current()) setSettings(function (s) { return Object.assign({}, s, { saved: null, error: "复制失败：" + String(e && e.message || "剪贴板权限被拒绝") }); });
						});
					} catch (e) { if (current()) setSettings(function (s) { return Object.assign({}, s, { saved: null, error: "复制失败：" + String(e && e.message || e) }); }); }
				};
				const backupSettings = function () {
					if (settings.busy || !view.teamId) return;
					const backupId = "ui-settings-" + Date.now();
					if (!window.confirm("创建并校验团队备份 " + backupId + "？")) return;
					const requestId = ++settingsRequestRef.current; const epoch = contextEpochRef.current;
					const current = function () { return alive.current && requestId === settingsRequestRef.current && epoch === contextEpochRef.current; };
					setSettings(function (s) { return Object.assign({}, s, { busy: true, error: null, saved: null }); });
					const headers = { "content-type": "application/json", "x-moss-leader-session-id": sid };
					fetch("/moss-team/client/ops/backups?teamId=" + encodeURIComponent(view.teamId), { method: "POST", credentials: "same-origin", headers: headers, body: JSON.stringify({ backupId: backupId, reason: "MOSS Team 设置页备份" }) })
						.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); })
						.then(function (res) {
							if (!current()) return null;
							if (!res.ok || !res.body || res.body.ok !== true) { setSettings(function (s) { return Object.assign({}, s, { busy: false, error: "备份失败：" + ((res.body && res.body.error && res.body.error.message) || ("HTTP " + res.status)) }); }); return null; }
							return fetch("/moss-team/client/ops/backups/" + encodeURIComponent(backupId) + "/verify?teamId=" + encodeURIComponent(view.teamId), { method: "POST", credentials: "same-origin", headers: headers, body: "{}" })
								.then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, body: j }; }); })
								.then(function (verify) {
									if (!current()) return;
									if (!verify.ok || (verify.body && verify.body.ok === false)) { setSettings(function (s) { return Object.assign({}, s, { busy: false, saved: null, error: "备份已创建但校验失败：" + ((verify.body && verify.body.error && verify.body.error.message) || ("HTTP " + verify.status)) + "（" + backupId + "）" }); }); return; }
									setSettings(function (s) { return Object.assign({}, s, { busy: false, error: null, saved: "备份已创建并校验：" + backupId }); });
								});
						})
						.catch(function (e) { if (current()) setSettings(function (s) { return Object.assign({}, s, { busy: false, error: "备份失败：" + String(e && e.message || e) }); }); });
				};
				const counts = view.summary && view.summary.counts ? view.summary.counts : {};
				const totals = view.summary && view.summary.totals ? view.summary.totals : {};
				const container = view.summary && view.summary.container ? view.summary.container : {};
				const aggregate = view.summary && view.summary.aggregate ? view.summary.aggregate : {};
				const work = view.summary && view.summary.work ? view.summary.work : {};
				const activeItems = view.items.filter(function (i) { return !i.archived && i.status !== "completed"; });
				const completedItems = view.items.filter(function (i) { return i.status === "completed" || i.archived; });
				const stat = [
					["在做", work.inprocess != null ? work.inprocess : counts.inprocess],
					["待办", counts.todo],
					["阻塞", aggregate.blocked != null ? aggregate.blocked : activeItems.filter(function (i) { return i.blocked; }).length],
					["已处理", aggregate.processed != null ? aggregate.processed : completedItems.length],
					["容器", container.open != null ? container.open : totals.containers],
					["空容器", container.empty != null ? container.empty : 0],
				];
				const byId = {}; view.items.forEach(function (item) { byId[item.id] = item; });
				const childMap = {}; view.items.forEach(function (item) { const p = wbParentOf(item); if (p && byId[p]) (childMap[p] = childMap[p] || []).push(item.id); });
				const foldSet = function (open) { const next = {}; view.items.forEach(function (i) { if (wbChildrenCount(i) > 0 || (childMap[i.id] && childMap[i.id].length)) next[i.id] = open; }); setExpanded(next); };
				const isCollapsed = function (id) { return expanded[id] === false; };
				const shownBase = filter === "completed" ? completedItems : filter === "all" ? view.items : activeItems;
				const isWorkRow = function (i) { return i.kind !== "scenario" && i.kind !== "module"; };
				const activityMatches = function (i, id) { if (id === "blocked") return i.blocked === true; if (!isWorkRow(i)) return false; return id === "inprocess" ? i.status === "inprocess" : (id === "todo" ? i.status === "todo" : true); };
				const filteredBase = filter === "active" && activitySelection.length > 0 ? shownBase.filter(function (i) { return activitySelection.some(function (id) { return activityMatches(i, id); }); }) : shownBase;
				const activityLabel = activitySelection.length === 0 ? "活动" : activitySelection.map(function (id) { return id === "todo" ? "待办" : id === "inprocess" ? "进行中" : "受阻"; }).join("、");
				const orderedRows = [];
				const visiting = {};
				const walk = function (id, depth, parentVisible) {
					const item = byId[id]; if (!item || visiting[id]) return;
					visiting[id] = true;
					orderedRows.push({ item: item, depth: depth, hasChildren: (childMap[id] || []).some(function (cid) { return shownBase.some(function (x) { return x.id === cid; }); }) });
					if (parentVisible && !isCollapsed(id)) (childMap[id] || []).forEach(function (cid) { if (filteredBase.some(function (x) { return x.id === cid; })) walk(cid, depth + 1, true); });
				};
				filteredBase.filter(function (i) { const p = wbParentOf(i); return !p || !byId[p] || !filteredBase.some(function (x) { return x.id === p; }); }).sort(function (a, b) { return String(a.id).localeCompare(String(b.id), undefined, { numeric: true }); }).forEach(function (root) { walk(root.id, 0, true); });
				if (viewMode === "flat") { orderedRows.length = 0; filteredBase.slice().sort(function (a, b) { return String(a.id).localeCompare(String(b.id), undefined, { numeric: true }); }).forEach(function (item) { orderedRows.push({ item: item, depth: 0, hasChildren: wbChildrenCount(item) > 0 }); }); }
				const detailNode = (function () {
					if (!detail || !detail.data) return null;
					const d = detail.data; const n = d.core || d.node || d.item || d;
					return { id: n.id || detail.id, title: n.title || "", status: n.status || "todo", kind: n.kind || "-", weight: n.weight == null ? "-" : n.weight, agent: n.agent || n.assignTo || "-", stage: n.stage || "-", updatedAt: n.updatedAt || n.updatedAtMs || (n.latestEvent && n.latestEvent.occurredAtMs) || 0, brief: n.brief || (n.descPreview && n.descPreview.text) || "", blocked: n.blocked === true, blockReason: typeof n.blockReason === "string" ? n.blockReason : "", waitFor: n.waitFor || [], rev: n.rev == null ? null : n.rev, mailbox: n.mailbox === true, raw: d };
				})();
				const eventTypes = Array.from(new Set(events.items.map(wbEventType))).sort();
				const detailCompleted = detailNode ? wbStatusOf(detailNode) === "completed" : false;
				const detailReview = detailNode ? detailNode.stage === "review" && !detailCompleted : false;
				const detailComments = detail && detail.data && detail.data.comments && Array.isArray(detail.data.comments.items) ? detail.data.comments.items : [];
				const failModal = function (text) { setPanelModal(function (m) { return m ? Object.assign({}, m, { busy: false, error: text }) : m; }); };
				const handleReviewAction = function (kind) {
					const m = panelModal; if (!m || m.kind !== "review" || opBusy) return;
					const note = String(m.note || "").trim();
					if (kind === "reject" && !note) { failModal("驳回必须写原因"); return; }
					setPanelModal(function (cur) { return Object.assign({}, cur, { busy: true, error: null }); });
					const args = kind === "reject" ? { id: m.id, reason: note } : Object.assign({ id: m.id }, note ? { comment: note } : {});
					runAction(kind === "reject" ? "dmt_reopen" : "dmt_accept", args, function (data) { return kind === "reject" ? "已驳回：退回待办" : ("已验收（状态：" + String(data.status || "completed") + "）"); }).then(function (r) { if (!alive.current || !r.current) return; if (r.ok) { modalTriggerRef.current = null; setPanelModal(null); } else failModal(r.text); });
				};
				const handleArchiveAction = function () {
					const m = panelModal; if (!m || m.kind !== "archive" || opBusy) return;
					const reason = String(m.reason || "").trim();
					if (!reason) { failModal("归档必须填写理由（为什么现在归档）"); return; }
					setPanelModal(function (cur) { return Object.assign({}, cur, { busy: true, error: null }); });
					runAction("dmt_archive", { id: m.id, reason: reason }, "已归档 " + m.id).then(function (r) { if (!alive.current || !r.current) return; if (r.ok) { modalTriggerRef.current = null; setPanelModal(null); } else failModal(r.text); });
				};
				const handleBlockModal = function () {
					const m = panelModal; if (!m || m.kind !== "block" || opBusy) return;
					const reason = String(m.reason || "").trim();
					if (!reason) { failModal("标记受阻必须写原因（在等什么）"); return; }
					setPanelModal(function (cur) { return Object.assign({}, cur, { busy: true, error: null }); });
					runAction("dmt_block", { id: m.id, reason: reason, waitFor: ["user"] }, "已标记受阻").then(function (r) { if (!alive.current || !r.current) return; if (r.ok) setPanelModal(null); else failModal(r.text); });
				};
				const handleRemoveAction = function () {
					const m = panelModal; if (!m || m.kind !== "remove" || opBusy) return;
					setPanelModal(function (cur) { return Object.assign({}, cur, { busy: true, error: null }); });
					runAction("dmt_remove", { id: m.id }, "已删除 " + m.id).then(function (r) { if (!alive.current || !r.current) return; if (r.ok) { modalTriggerRef.current = null; setPanelModal(null); } else failModal(r.text); });
				};
				const saveEdit = function () {
					if (!detail || !detailNode || opBusy) return;
					const epoch = contextEpochRef.current;
					const raw = detailNode.raw || {}; const core = raw.core || raw.node || raw.item || raw;
					const changes = []; let validationError = null;
					const hasControl = function (v) { return /[\u0000-\u001f\u007f-\u009f]/.test(v); };
					const runeCount = function (v) { return Array.from(v).length; };
					const title = String(editTitle || "").trim(); const origTitle = core.title == null ? "" : String(core.title);
					if (title !== origTitle) {
						if (!title || hasControl(title) || runeCount(title) > 200 || new TextEncoder().encode(title).length > 1024) validationError = "invalid_title：title must be 1-200 code points, <=1024 bytes, without control characters";
						else changes.push({ field: "title", value: title });
					}
					const weightText = String(editWeight == null ? "" : editWeight).trim(); const origWeight = core.weight == null ? "" : String(core.weight); let weightValue = null;
					if (weightText !== origWeight) {
						if (!/^-?\d+$/.test(weightText) || Number(weightText) < 1 || Number(weightText) > 5) { if (!validationError) validationError = "invalid_weight：weight must be 1..5"; }
						else { weightValue = Number(weightText); changes.push({ field: "weight", value: weightValue }); }
					}
					const agent = String(editAgent || "").trim(); const origAgent = core.agent == null ? "" : String(core.agent);
					if (agent !== origAgent) {
						if (hasControl(agent) || runeCount(agent) > 64) { if (!validationError) validationError = "invalid_agent：agent exceeds 64 code points or contains control characters"; }
						else changes.push({ field: "agent", value: agent });
					}
					const origBrief = core.brief != null ? String(core.brief) : String((core.descPreview && core.descPreview.text) || "");
					const brief = String(editBrief == null ? "" : editBrief); const briefTrim = brief.trim();
					if (brief !== origBrief) {
						if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(briefTrim) || runeCount(briefTrim) > 2000 || new TextEncoder().encode(briefTrim).length > 8192) { if (!validationError) validationError = "invalid_brief：brief exceeds 2000 code points or contains invalid characters"; }
						else changes.push({ field: "brief", value: brief });
					}
					if (validationError) { setOpMsg({ ok: false, text: "保存失败（未写入任何字段）：" + validationError }); return; }
					if (!changes.length) { setOpMsg({ ok: false, text: "没有需要保存的修改" }); return; }
					const snapshot = { title: editTitle, weight: editWeight, agent: editAgent, brief: editBrief };
					setOpBusy(true); setOpMsg(null);
					const saved = []; let failed = null;
					let chain = Promise.resolve();
					changes.forEach(function (ch) {
						chain = chain.then(function () {
							if (failed) return;
							return callTool(view.teamId, "dmt_change", { id: detail.id, field: ch.field, value: ch.value }).then(function (res) {
								const ok = res.status === 200 && res.body && res.body.ok === true; const err = res.body && res.body.error;
								if (ok) saved.push(ch.field);
								else failed = { field: ch.field, text: err ? ((err.code ? err.code + "：" : "") + (err.message || "")) : ("dmt_change " + res.status) };
							}).catch(function (e) { failed = { field: ch.field, text: "网络错误：" + String(e && e.message || e) }; });
						});
					});
					chain.then(function () {
						if (!alive.current) return;
						if (epoch !== contextEpochRef.current) { setOpBusy(false); return; }
						if (!failed) {
							setOpMsg({ ok: true, text: "已保存修改（" + saved.join("、") + "）" });
							load(); selectTask(detail.id, detail.mode || "overview", true);
							setTimeout(function () { if (alive.current && epoch === contextEpochRef.current) selectTask(detail.id, detail.mode || "overview", true); }, 700);
							setOpBusy(false);
							return;
						}
						const failText = failed.field + " 保存失败：" + failed.text;
						if (!saved.length) { setOpMsg({ ok: false, text: "操作失败：" + failed.text }); setOpBusy(false); return; }
						const msg = { ok: false, text: "部分保存：已保存 " + saved.join("、") + "；" + failText };
						const keepFields = changes.filter(function (c) { return saved.indexOf(c.field) < 0; }).map(function (c) { return c.field; });
						setOpMsg(msg); load();
						selectTask(detail.id, detail.mode || "overview", true, { fields: keepFields, values: snapshot }).then(function () { if (alive.current) { if (epoch === contextEpochRef.current) setOpMsg(msg); setOpBusy(false); } });
					});
				};
				const taskModal = panelModal ? portalToBody(h("div", { className: "moss-wb-modal-overlay", "data-moss-task-modal-overlay": panelModal.kind, onClick: function (e) { if (e.target === e.currentTarget && !panelModal.busy) setPanelModal(null); } },
					h("div", { className: "moss-wb-modal", ref: modalRef, role: "dialog", "aria-modal": "true", "data-moss-task-modal": panelModal.kind, "data-moss-modal": panelModal.kind, "data-moss-modal-id": panelModal.id, "data-moss-review-intent": panelModal.kind === "review" ? panelModal.intent : undefined, tabIndex: -1, onKeyDown: function (e) { if (e.key === "Escape" && !panelModal.busy) { e.preventDefault(); setPanelModal(null); } } },
						h("div", { className: "moss-wb-modal-head" },
							h("h3", { className: "moss-wb-modal-title", "data-moss-task-modal-title": true }, panelModal.kind === "archive" ? "归档任务" : panelModal.kind === "block" ? "挂起任务" : panelModal.kind === "remove" ? "删除任务" : "复核任务"),
							h("button", { type: "button", className: "moss-wb-modal-close", "data-moss-task-modal-close": true, "aria-label": "关闭", disabled: panelModal.busy, onClick: function () { setPanelModal(null); } }, "×")),
						h("div", { className: "moss-wb-modal-body" },
							h("div", { className: "moss-wb-modal-target" }, h("span", { className: "moss-wb-id" }, panelModal.id), h("span", { className: "moss-wb-modal-task-title" }, panelModal.title || "")),
							panelModal.kind === "archive" ? h("label", { className: "moss-wb-op-field" }, "归档理由（必填）", h("textarea", { "data-moss-task-modal-reason": true, "data-moss-archive-reason": true, value: panelModal.reason || "", placeholder: "写明为什么现在归档（会写入归档理由）", onChange: function (e) { const v = e.target.value; setPanelModal(function (cur) { return Object.assign({}, cur, { reason: v, error: null }); }); } })) : null,
							panelModal.kind === "block" ? h("label", { className: "moss-wb-op-field" }, "挂起原因（必填）", h("textarea", { "data-moss-task-modal-reason": true, "data-moss-block-reason-input": true, value: panelModal.reason || "", placeholder: "在等什么？写给下一个人看（会写入 blockReason）", onChange: function (e) { const v = e.target.value; setPanelModal(function (cur) { return Object.assign({}, cur, { reason: v, error: null }); }); } })) : null,
							panelModal.kind === "remove" ? h("div", { className: "moss-wb-modal-note" }, "确认作废删除该任务？作废后节点与历史仍保留在记录里，活跃板不再显示。") : null,
							panelModal.kind === "review" ? h("label", { className: "moss-wb-op-field" }, "复核说明", h("textarea", { "data-moss-review-note": true, autoFocus: panelModal.intent === "reject", value: panelModal.note || "", placeholder: "验收说明（可选）；驳回必须填写原因", onChange: function (e) { const v = e.target.value; setPanelModal(function (cur) { return Object.assign({}, cur, { note: v, error: null }); }); } })) : null,
							panelModal.error ? h("div", { className: "moss-wb-error", "data-moss-task-modal-error": true, role: "alert" }, panelModal.error) : null),
						h("div", { className: "moss-wb-modal-foot" },
							h("button", { type: "button", "data-moss-task-modal-cancel": true, disabled: panelModal.busy, onClick: function () { setPanelModal(null); } }, "取消"),
							panelModal.kind === "review" ? h("button", { type: "button", className: "moss-wb-btn-danger", "data-moss-review-reject": true, disabled: panelModal.busy || !String(panelModal.note || "").trim(), title: !String(panelModal.note || "").trim() ? "驳回必须写原因" : "", onClick: function () { handleReviewAction("reject"); } }, panelModal.busy ? "提交中…" : "驳回") : null,
							panelModal.kind === "review" ? h("button", { type: "button", className: "moss-wb-btn-primary", "data-moss-review-accept": true, disabled: panelModal.busy, onClick: function () { handleReviewAction("accept"); } }, panelModal.busy ? "提交中…" : "验收") : null,
							panelModal.kind === "archive" ? h("button", { type: "button", className: "moss-wb-btn-primary", "data-moss-archive-confirm": true, disabled: panelModal.busy, onClick: function () { handleArchiveAction(); } }, panelModal.busy ? "提交中…" : "归档") : null,
							panelModal.kind === "block" ? h("button", { type: "button", className: "moss-wb-btn-primary", "data-moss-block-confirm": true, disabled: panelModal.busy, onClick: function () { handleBlockModal(); } }, panelModal.busy ? "提交中…" : "挂起") : null,
							panelModal.kind === "remove" ? h("button", { type: "button", className: "moss-wb-btn-danger", "data-moss-remove-confirm": true, disabled: panelModal.busy, onClick: function () { handleRemoveAction(); } }, panelModal.busy ? "提交中…" : "确认删除") : null)))) : null;
				const shownEvents = eventTypeFilter === "all" ? events.items : events.items.filter(function (ev) { return wbEventType(ev) === eventTypeFilter; });
				const toolIcon = function (kind) {
					const paths = { flat: ["M2.5 4.5h1", "M5.5 4.5h8", "M2.5 8h1", "M5.5 8h8", "M2.5 11.5h1", "M5.5 11.5h8"], tree: ["M6.5 2.5h3v3h-3z", "M2.5 10.5h3v3h-3z", "M10.5 10.5h3v3h-3z", "M8 5.5v2.5", "M4 8h8", "M4 8v2.5", "M12 8v2.5"], expand: ["M4 4.5l4 4 4-4", "M4 8.5l4 4 4-4"], collapse: ["M4 11.5l4-4 4 4", "M4 7.5l4-4 4 4"] };
					return h("svg", { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", focusable: "false", "data-moss-tool-icon": kind }, (paths[kind] || []).map(function (d, i) { return h("path", { key: i, d: d }); }));
				};
				const footer = h("div", { className: "moss-wb-footer", "data-moss-panel-footer": true },
					h("span", { "data-moss-panel-footer-hint": true }, "每 5 秒自动刷新，窗口获得焦点时也会刷新。"),
					h("button", { type: "button", className: "moss-wb-gear", "data-moss-open-settings": true, "aria-label": "MOSS 团队设置", "aria-haspopup": "dialog", "aria-expanded": tab === "settings" ? "true" : "false", title: "MOSS 团队设置", onClick: function () { setDetail(null); clearOpFeedback(); setTab("settings"); } }, h(MossSettingsGearIcon)));
				const coopOn = coop.enabled === true && coop.status !== "expired" && (coop.expiresAtMs == null || coop.expiresAtMs > Date.now());
				const topbar = h("div", { className: "moss-wb-top", "data-moss-panel-top": true },
					h("div", { "data-moss-discussion-left": true, style: { display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flexWrap: "wrap" } },
						h("button", { type: "button", className: "moss-wb-coop", "data-moss-cooperative-toggle": true, "data-moss-coop-pill": true, "data-moss-cooperative-root": sid, "data-moss-cooperative-on": coopOn ? "true" : "false", "data-moss-cooperative-loading": coop.loading ? "true" : "false", "data-moss-cooperative-saving": coop.busy ? "true" : "false", "aria-pressed": coopOn, "aria-label": coopOn ? "协同模式（已开启）" : "协同模式（已关闭）", "aria-description": "开启后 60 分钟无新用户消息自动关闭", title: coop.error ? ("协同模式：" + coop.error) : (coopOn ? "协同模式已开启：开启后 60 分钟无新用户消息自动关闭" : "协同模式已关闭：开启后 60 分钟无新用户消息自动关闭"), disabled: coop.loading || coop.busy, onClick: toggleCoop }, h("span", { "data-moss-cooperative-label": true }, "协同模式")),
						h("button", { type: "button", className: "moss-wb-coop", "data-moss-discussion-entry": true, "data-moss-discussion-mode": "discussion", "aria-haspopup": "dialog", "aria-expanded": discussion ? "true" : "false", "aria-label": "打开讨论板", title: "讨论板", onClick: function (e) { openDiscussion({ mode: "discussion", taskId: null }, e.currentTarget); } }, h("span", { "data-moss-discussion-entry-label": true }, "讨论板"))),
					h("div", { className: "moss-wb-tabs", "data-moss-controls": true, role: "group", "aria-label": "视图切换" },
						h("button", { type: "button", className: "moss-wb-tab", "data-moss-wb-tab": "tasks", "data-moss-mode": "board", "aria-selected": tab === "tasks" ? "true" : "false", onClick: function () { setDetail(null); clearOpFeedback(); setTab("tasks"); } }, "任务"),
						h("button", { type: "button", className: "moss-wb-tab", "data-moss-wb-tab": "events", "data-moss-mode": "events", "data-moss-events-filter-main": true, "aria-selected": tab === "events" ? "true" : "false", onClick: function () { setDetail(null); clearOpFeedback(); setTab("events"); loadEvents(); } }, "事件 · 全部 ▾"),
						h("button", { type: "button", className: "moss-wb-refresh", "data-moss-wb-refresh": true, "aria-label": "刷新", title: "刷新", onClick: function () { load(); loadEvents(); } }, "刷新")));
				if (discussion) return h("section", { className: "moss-wb", "data-moss-task-panel": true, "data-moss-wb-tab": "discussion" }, h(MossDiscussionBoard, { sid: sid, teamId: view.teamId, callTool: callTool, triggerRef: discussionTriggerRef, initialMode: discussion.mode, initialTaskId: discussion.taskId, onClose: function () { setDiscussion(null); } }), footer);
				if (tab === "settings") return h("section", { className: "moss-wb", "data-moss-task-panel": true, "data-moss-wb-tab": "settings", "data-moss-settings-overlay": true },
					h("div", { className: "moss-wb-settings" },
						h("div", { className: "moss-wb-settings-head" },
							h("div", null, h("h2", { "data-moss-settings-title": true }, "MOSS 团队设置"), h("div", { className: "moss-wb-settings-note" }, "配置文件：团队配置（A1 ConfigValues，仅保存真实支持的字段）")),
							h("button", { type: "button", className: "moss-wb-icon", "data-moss-settings-close": true, "aria-label": "关闭设置", title: "关闭设置", onClick: function () { clearOpFeedback(); setTab("tasks"); } }, "✕")),
						h("div", { className: "moss-wb-settings-note", style: { marginBottom: "12px" } }, "板 / 提示词 / 工作流路径的变更需重启 DSH 才生效（moss dshs restart）"),
						settings.error ? h("div", { className: "moss-wb-error", "data-moss-settings-error": true }, settings.error) : null,
						settings.saved ? h("div", { className: "moss-wb-success", "data-moss-settings-saved": true }, settings.saved) : null,
						h("div", { className: "moss-wb-settings-card" },
							h("h3", null, "协同模式 / 阈值"),
							WB_SETTINGS_FIELDS.slice(0, 1).concat(WB_SETTINGS_FIELDS.slice(2, 7)).map(function (f) { return h("label", { key: f[0], className: "moss-wb-field" }, h("span", { className: "moss-wb-field-label" }, f[1], h("span", { className: "moss-wb-field-default" }, "内建默认")), h("input", { type: "text", "data-moss-settings-field": f[0], value: settings.values[f[0]] == null ? "" : settings.values[f[0]], onChange: function (e) { const v = e.target.value; setSettings(function (s) { return Object.assign({}, s, { values: Object.assign({}, s.values, { [f[0]]: v }) }); }); } }), h("span", { className: "moss-wb-field-help" }, f[3])); })),
						h("div", { className: "moss-wb-settings-card" },
							h("h3", null, "团队资产目录"), WB_SETTINGS_FIELDS.slice(1, 2).map(function (f) { return h("label", { key: f[0], className: "moss-wb-field" }, h("span", { className: "moss-wb-field-label" }, f[1], h("span", { className: "moss-wb-field-default" }, "内建默认")), h("input", { type: "text", "data-moss-settings-field": f[0], value: settings.values[f[0]] == null ? "" : settings.values[f[0]], placeholder: "留空 = 按工作区探测预选", onChange: function (e) { const v = e.target.value; setSettings(function (s) { return Object.assign({}, s, { values: Object.assign({}, s.values, { [f[0]]: v }) }); }); } }), h("span", { className: "moss-wb-field-help" }, f[3])); })),
						h("div", { className: "moss-wb-settings-card" },
							h("h3", null, "巡检 / 约束 / 附件标签 / 问题落点"),
							WB_SETTINGS_FIELDS.slice(7).map(function (f) { return h("label", { key: f[0], className: "moss-wb-field" }, h("span", { className: "moss-wb-field-label" }, f[1], h("span", { className: "moss-wb-field-default" }, "内建默认")), h("input", { type: "text", "data-moss-settings-field": f[0], value: settings.values[f[0]] == null ? "" : settings.values[f[0]], placeholder: f[3], onChange: function (e) { const v = e.target.value; setSettings(function (s) { return Object.assign({}, s, { values: Object.assign({}, s.values, { [f[0]]: v }) }); }); } }), h("span", { className: "moss-wb-field-help" }, f[3])); })),
						h("div", { className: "moss-wb-settings-actions" },
							h("button", { type: "button", "data-moss-settings-save": true, disabled: settings.busy || settings.loading, onClick: saveSettings }, settings.busy ? "保存中…" : "保存配置"),
							h("button", { type: "button", "data-moss-settings-reload": true, disabled: settings.loading, onClick: loadSettings }, "重新读取"),
							h("button", { type: "button", "data-moss-settings-copy": true, disabled: settings.busy, onClick: copySettings }, "复制"),
							h("button", { type: "button", "data-moss-settings-backup": true, disabled: settings.busy, onClick: backupSettings }, settings.busy ? "处理中…" : "备份"))),
					footer);
				if (tab === "events") return h("section", { className: "moss-wb", "data-moss-task-panel": true, "data-moss-wb-tab": "events" }, topbar,
					h("div", { className: "moss-wb-scroll" },
						h("div", { className: "moss-wb-events-head" },
							h("h3", { "data-moss-events-title": true }, "全板事件流 · 最近 24 小时"),
							h("label", { className: "moss-wb-events-filter" }, "事件类型 ",
								h("select", { "data-moss-events-filter": true, "aria-label": "事件类型筛选", value: eventTypeFilter, onChange: function (e) { setEventTypeFilter(e.target.value); } },
									h("option", { value: "all" }, "全部类型"),
									eventTypes.map(function (type) { return h("option", { key: type, value: type }, type); })),
								eventTypeFilter !== "all" ? h("button", { type: "button", "data-moss-events-filter-clear": true, onClick: function () { setEventTypeFilter("all"); } }, "清除") : null)),
						events.loading ? h("div", { className: "moss-wb-empty", "data-moss-events-loading": true }, "载入事件流…") : (events.error ? h("div", { className: "moss-wb-error", "data-moss-events-error": true }, "事件流读取失败：" + events.error) : (events.items.length === 0 ? h("div", { className: "moss-wb-empty", "data-moss-events-empty": "none" }, WB_EVENTS_EMPTY) : (shownEvents.length === 0 ? h("div", { className: "moss-wb-empty", "data-moss-events-empty": "filtered" }, "该事件类型暂无事件") : h("div", { "data-moss-event-stream": true, "data-moss-events-count": String(shownEvents.length) }, shownEvents.map(function (ev, idx) {
							const id = ev.eventId || ev.id || ("ev-" + idx); const type = wbEventType(ev); const node = wbEventNode(ev); const title = wbEventTitle(ev); const canOpen = !!node && !!byId[node];
							return h("div", { key: id, role: canOpen ? "button" : undefined, tabIndex: canOpen ? 0 : undefined, className: "moss-wb-event-row", "data-moss-event-row": id, "data-moss-event-type": type, "data-moss-event-task": node, onClick: canOpen ? function () { setTab("tasks"); selectTask(node, "overview"); } : undefined, onKeyDown: canOpen ? function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setTab("tasks"); selectTask(node, "overview"); } } : undefined },
								h("span", { className: "moss-wb-id" }, wbIso(wbEventTimeMs(ev))), h("span", { className: "moss-wb-chip" }, type), h("span", { className: "moss-wb-event-node" }, node), h("span", { className: "moss-wb-event-title" }, (type === "task.blocked" || /\.blocked$/.test(type)) ? h("span", { className: "moss-wb-event-badge", "data-moss-event-block-mark": type, title: "受阻" }, h(LegacyBlockIcon), "受阻") : null, (ev.by ? String(ev.by) + " · " : "") + title));
						})))))), footer);
				if (detail) return h("section", { className: "moss-wb", "data-moss-task-panel": true, "data-moss-wb-tab": "tasks", "data-moss-task-detail-page": detail.id, "data-moss-task-detail-mode": detail.mode || "overview" },
					h("div", { className: "moss-wb-scroll" },
						h("div", { className: "moss-wb-detail-head" },
							h("div", { style: { minWidth: 0, flex: "1 1 auto" } }, h("div", { className: "moss-wb-id", "data-moss-detail-id": detail.id }, detail.id), h("div", { className: "moss-wb-detail-title", "data-moss-detail-title": true }, detailNode ? detailNode.title : (detail.loading ? "读取中…" : ""))),
							h("button", { type: "button", className: "moss-wb-back", "data-moss-detail-back": true, onClick: function () { setDetail(null); clearOpFeedback(); } }, "← 返回")),
						detail.loading ? h("div", { className: "moss-wb-empty", "data-moss-task-detail-state": "loading" }, "正在读取任务详情…") : (detail.error ? h("div", { className: "moss-wb-error", "data-moss-task-detail-state": "error", "data-moss-task-detail-error": true }, "详情加载失败：" + detail.error) : (detailNode ? h("div", { "data-moss-task-detail-body": true, "data-moss-task-detail-state": "ready", "data-moss-detail-mode": detail.mode || "overview" },
							detail.mode === "discussion" ? h("div", { className: "moss-wb-detail-card", "data-moss-discussion-view": true },
								h("div", { className: "moss-wb-detail-label" }, "讨论（任务评论）"),
								(detail.data.comments && Array.isArray(detail.data.comments.items) && detail.data.comments.items.length > 0) ? detail.data.comments.items.map(function (c, ci) { const cid = c.id || c.commentId || ("c-" + ci); return h("div", { key: cid, className: "moss-wb-comment", "data-moss-comment-item": cid }, h("div", { className: "moss-wb-detail-label" }, String(c.author || "成员") + " · " + wbIso(wbMs(c.createdAt))), h("div", null, String(c.text || c.preview || ""))); }) : h("div", { className: "moss-wb-empty", "data-moss-comments-empty": true }, "该节点暂无评论/讨论记录")) :
							detail.mode === "review" ? h("div", { className: "moss-wb-detail-card", "data-moss-review-view": true },
								h("h3", { className: "moss-wb-detail-label" }, "复核"),
								h("div", { "data-moss-review-status": true }, "当前阶段：" + String(detailNode.stage) + " · 状态：" + (WB_STATUS[wbStatusOf(detailNode)] || detailNode.status) + " · 执行者：" + detailNode.agent),
								(detail.data.reviews && Array.isArray(detail.data.reviews) && detail.data.reviews.length > 0) ? detail.data.reviews.map(function (r, ri) { return h("div", { key: (r && r.id) || ("r-" + ri), className: "moss-wb-comment", "data-moss-review-item": true }, JSON.stringify(r)); }) : h("div", { className: "moss-wb-empty", "data-moss-reviews-empty": true }, "复核记录为空（A1 reviews 暂无记录）")) :
							h(React.Fragment, null,
								h("div", { className: "moss-wb-detail-card" },
									h("div", { className: "moss-wb-detail-label" }, "状态"),
									h("div", { className: "moss-wb-detail-status-row", "data-moss-detail-status-row": true },
										h("span", { className: "moss-wb-chip moss-wb-chip-" + WB_STATUS_CLASS[wbStatusOf(detailNode)], "data-moss-detail-status-chip": wbStatusOf(detailNode) }, WB_STATUS[wbStatusOf(detailNode)] || detailNode.status),
										detailNode.blocked ? h("span", { className: "moss-wb-chip moss-wb-block-mark", "data-moss-block-mark": true, title: "受阻" }, h(LegacyBlockIcon), "受阻") : null,
										(detailNode.waitFor || []).indexOf("user") >= 0 ? h("span", { className: "moss-wb-chip moss-wb-user-mark", "data-moss-user-mark": true, title: "待用户决策" }, h(LegacyUserIcon), "待用户决策") : null),
									detailNode.blocked ? h("div", { className: "moss-wb-detail-label" }, "受阻原因") : null,
									detailNode.blocked ? h("div", { className: "moss-wb-block-reason", "data-moss-block-reason": true }, detailNode.blockReason || "（未返回受阻原因）") : null,
									h("div", { className: "moss-wb-detail-label" }, "属性"),
									h("div", { "data-moss-detail-attrs": true }, wbKindLabel(detailNode.kind) + " · w" + detailNode.weight + " · " + detailNode.agent),
									h("div", { className: "moss-wb-detail-label" }, "最近更新"),
									h("div", { "data-moss-detail-updated": true }, wbIso(typeof detailNode.updatedAt === "string" && !/^\d+$/.test(detailNode.updatedAt) ? Date.parse(detailNode.updatedAt) : (detailNode.updatedAt || ""))),
									detailNode.rev != null ? h("div", { "data-moss-detail-rev": true, className: "moss-wb-detail-rev" }, "rev " + String(detailNode.rev)) : null),
								detailNode.brief ? h("div", { className: "moss-wb-detail-card", "data-moss-detail-brief": true }, h("div", { className: "moss-wb-detail-label" }, "简介"), h("div", null, detailNode.brief)) : null,
								detailComments.length > 0 ? h("div", { className: "moss-wb-detail-card", "data-moss-detail-comments": true }, h("div", { className: "moss-wb-detail-label" }, "评论"), detailComments.map(function (c, ci) { const cid = c.id || c.commentId || ("c-" + ci); return h("div", { key: cid, className: "moss-wb-comment", "data-moss-detail-comment": cid }, h("div", { className: "moss-wb-detail-label" }, String(c.author || c.by || "成员") + " · " + wbIso(wbMs(c.createdAt || c.atMs || 0))), h("div", null, String(c.text || c.preview || ""))); })) : null)) : h("div", { className: "moss-wb-empty" }, "暂无详情")))),
					(detail.mode || "overview") === "overview" && detailNode ? h("div", { className: "moss-wb-detail-ops", "data-moss-detail-ops": true, "data-moss-detail-node-state": detailCompleted ? "completed" : detailReview ? "review" : wbStatusOf(detailNode) },
						h("div", { className: "moss-wb-detail-label" }, "操作"),
						!detailCompleted && !detailReview ? h("div", { className: "moss-wb-op-row", "data-moss-lifecycle-actions": true },
							h("button", { type: "button", "data-moss-detail-start": true, disabled: opBusy, onClick: function () { runAction("dmt_start", { id: detail.id }, function (data) { return "已开始处理（rev " + String(data.rev == null ? "?" : data.rev) + "）"; }); } }, "开始处理"),
							h("button", { type: "button", "data-moss-detail-progress": true, disabled: opBusy, onClick: function () { const text = String(progressText || "").trim(); if (!text) { setOpMsg({ ok: false, text: "更新进度必须填写进度说明" }); return; } runAction("dmt_progress", { id: detail.id, field: "reason", value: text, mode: "append" }, function (data) { return "进度已更新（rev " + String(data.rev == null ? "?" : data.rev) + "）"; }).then(function (r) { if (r.ok && r.current && alive.current) setProgressText(""); }); } }, "更新进度"),
							h("button", { type: "button", "data-moss-detail-submit": true, disabled: opBusy, onClick: function () { const comment = String(submitComment || "").trim(); const args = Object.assign({ id: detail.id }, comment ? { comment: comment } : {}); if (detailNode.kind === "scenario" || detailNode.kind === "module") { if (!comment) { setOpMsg({ ok: false, text: "提交容器结束需要填写覆盖说明" }); return; } args.confirmCoverage = true; args.coverageNote = comment; } runAction("dmt_submit", args, function (data) { return "已提交验收（状态：" + String(data.status || "?") + "，阶段：" + String(data.stage || "?") + "）"; }).then(function (r) { if (r.ok && r.current && alive.current) setSubmitComment(""); }); } }, "提交验收")) : null,
						!detailCompleted && !detailReview ? h("div", { className: "moss-wb-op-grid" },
							h("label", { className: "moss-wb-op-field" }, "进度说明", h("textarea", { "data-moss-detail-progress-input": true, value: progressText, placeholder: "更新进度：追加一段进度说明（写入进度记录）", onChange: function (e) { setProgressText(e.target.value); } })),
							h("label", { className: "moss-wb-op-field" }, "提交说明（可选）", h("textarea", { "data-moss-detail-submit-comment": true, value: submitComment, placeholder: "提交验收附带的说明；容器提交时作为覆盖说明（必填）", onChange: function (e) { setSubmitComment(e.target.value); } }))) : null,
						detailReview ? h("div", { className: "moss-wb-op-row", "data-moss-review-actions": true },
							h("button", { type: "button", "data-moss-detail-reject": true, disabled: opBusy, onClick: function (e) { openPanelModal({ kind: "review", intent: "reject", id: detail.id, title: detailNode.title || "", note: "", busy: false, error: null }, e.currentTarget); } }, "驳回"),
							h("button", { type: "button", "data-moss-detail-accept": true, disabled: opBusy, onClick: function (e) { openPanelModal({ kind: "review", intent: "accept", id: detail.id, title: detailNode.title || "", note: "", busy: false, error: null }, e.currentTarget); } }, "验收")) : null,
						h("div", { className: "moss-wb-op-row", "data-moss-block-actions": true },
							detailNode.blocked ? h(React.Fragment, null,
								h("button", { type: "button", "data-moss-detail-unblock": true, disabled: opBusy, onClick: function () { const text = String(unblockReason || "").trim(); if (!text) { setOpMsg({ ok: false, text: "解除受阻必须写理由（为什么可以继续）" }); return; } runAction("dmt_unblock", { id: detail.id, reason: text }, function (data) { return "已解除受阻（状态保持：" + String(data.status || "?") + "）"; }).then(function (r) { if (r.ok && r.current && alive.current) setUnblockReason(""); }); } }, "解除受阻"),
								h("button", { type: "button", "data-moss-detail-comment": true, disabled: opBusy, onClick: function () { const text = String(unblockReason || "").trim(); if (!text) { setOpMsg({ ok: false, text: "评论不能为空" }); return; } runAction("dmt_comment", { id: detail.id, text: text }, function (data) { return "评论已保存（id " + String(data.commentId || "?") + "）"; }).then(function (r) { if (r.ok && r.current && alive.current) { setSavedComment({ text: text, commentId: r.data && r.data.commentId }); setUnblockReason(""); } }); } }, "评论"))
							: h(React.Fragment, null,
								h("button", { type: "button", className: "moss-wb-block-btn", "data-moss-detail-block": true, disabled: opBusy, onClick: function () { const text = String(blockReason || "").trim(); if (!text) { setOpMsg({ ok: false, text: "受阻原因（必填）" }); return; } runAction("dmt_block", { id: detail.id, reason: text, waitFor: ["user"] }, "已标记受阻").then(function (r) { if (r.ok && r.current && alive.current) setBlockReason(""); }); } }, "标记受阻"),
								h("label", { className: "moss-wb-op-field" }, "受阻原因（必填）", h("textarea", { "data-moss-detail-block-reason": true, value: blockReason, placeholder: "在等什么？写给人一个看（会写入 blockReason）", onChange: function (e) { setBlockReason(e.target.value); } })))),
						detailNode.blocked ? h("label", { className: "moss-wb-op-field" }, "解除受阻 / 评论说明（必填）", h("textarea", { "data-moss-detail-unblock-reason": true, value: unblockReason, placeholder: "为什么可以继续？写给下一个人看（写入解除记录）；评论也使用这段文字", onChange: function (e) { setUnblockReason(e.target.value); } })) : null,
						savedComment ? h("div", { className: "moss-wb-success", "data-moss-comment-saved": true }, "评论已保存：", h("span", { "data-moss-comment-saved-body": true }, savedComment.text)) : null,
						h("div", { className: "moss-wb-detail-label" }, "编辑"),
						h("div", { className: "moss-wb-op-grid", "data-moss-detail-edit": true },
							h("label", { className: "moss-wb-op-field" }, "标题", h("input", { type: "text", "data-moss-edit-title": true, value: editTitle, onChange: function (e) { setEditTitle(e.target.value); } })),
							h("label", { className: "moss-wb-op-field" }, "权重", h("input", { type: "number", "data-moss-edit-weight": true, value: editWeight, onChange: function (e) { setEditWeight(e.target.value); } })),
							h("label", { className: "moss-wb-op-field" }, "执行者", h("input", { type: "text", "data-moss-edit-agent": true, value: editAgent, placeholder: "执行者", onChange: function (e) { setEditAgent(e.target.value); } })),
							h("label", { className: "moss-wb-op-field" }, "简介", h("textarea", { "data-moss-edit-brief": true, value: editBrief, placeholder: "简介", onChange: function (e) { setEditBrief(e.target.value); } }))),
						h("div", { className: "moss-wb-op-row" }, h("button", { type: "button", "data-moss-detail-edit-save": true, disabled: opBusy, onClick: saveEdit }, "保存修改")),
						opMsg ? h("div", { className: opMsg.ok ? "moss-wb-success" : "moss-wb-error", "data-moss-detail-op-feedback": opMsg.ok ? "ok" : "error" }, opMsg.text) : null) : null,
					taskModal,
					footer);
				return h("section", { className: "moss-wb", "data-moss-task-panel": true, "data-moss-task-panel-state": view.loading ? "loading" : (view.error ? "error" : "ready"), "data-moss-wb-tab": "tasks" }, topbar,
					h("div", { className: "moss-wb-scroll" },
						h("div", { className: "moss-wb-stats", "data-moss-stat-grid": true }, stat.map(function (s) { return h("div", { key: s[0], className: "moss-wb-stat", "data-moss-stat": s[0] }, h("div", { className: "moss-wb-stat-label" }, s[0]), h("div", { className: "moss-wb-stat-value" }, s[1] == null ? "-" : String(s[1]))); })),
						h("div", { className: "moss-wb-toolbar" },
							h("button", { type: "button", className: "moss-wb-icon", "data-moss-view-flat": true, "aria-label": "平铺", title: "平铺", "aria-pressed": viewMode === "flat" ? "true" : "false", onClick: function () { clearOpFeedback(); setViewMode("flat"); } }, toolIcon("flat")),
							h("button", { type: "button", className: "moss-wb-icon", "data-moss-view-tree": true, "aria-label": "树形", title: "树形", "aria-pressed": viewMode === "tree" ? "true" : "false", onClick: function () { clearOpFeedback(); setViewMode("tree"); setExpanded(function (e) { const next = Object.assign({}, e); Object.keys(next).forEach(function (k) { next[k] = true; }); return next; }); } }, toolIcon("tree")),
							h("button", { type: "button", className: "moss-wb-icon", "data-moss-expand-all": true, "aria-label": "全部展开", title: "全部展开", disabled: viewMode !== "tree", onClick: function () { clearOpFeedback(); foldSet(true); } }, toolIcon("expand")),
							h("button", { type: "button", className: "moss-wb-icon", "data-moss-collapse-all": true, "aria-label": "全部折叠", title: "全部折叠", disabled: viewMode !== "tree", onClick: function () { clearOpFeedback(); foldSet(false); } }, toolIcon("collapse")),
							h("div", { className: "moss-wb-seg" },
								h("button", { type: "button", className: "moss-wb-segbtn", "data-moss-activity-toggle": true, "aria-expanded": activityMenu ? "true" : "false", onClick: function () { setActivityMenu(!activityMenu); } }, activityLabel + " " + String(filter === "active" ? filteredBase.length : activeItems.length) + " ▾"),
								h("button", { type: "button", className: "moss-wb-segbtn", "data-moss-filter": "completed", "aria-pressed": filter === "completed" ? "true" : "false", onClick: function () { clearOpFeedback(); setFilter("completed"); setDetail(null); } }, "已完成 " + String(completedItems.length)),
								h("button", { type: "button", className: "moss-wb-segbtn", "data-moss-filter": "all", "aria-pressed": filter === "all" ? "true" : "false", onClick: function () { clearOpFeedback(); setFilter("all"); setDetail(null); } }, "全部 " + String(view.items.length)))),
						activityMenu ? h("div", { className: "moss-wb-activity-menu", "data-moss-activity-menu": true, role: "menu", "aria-label": "活动筛选", onKeyDown: function (e) { if (e.key === "Escape") { setActivityMenu(false); } } }, [["todo", "待办"], ["inprocess", "进行中"], ["blocked", "受阻"]].map(function (opt) { const on = activitySelection.indexOf(opt[0]) >= 0; return h("button", { key: opt[0], type: "button", className: "moss-wb-menuitem", role: "menuitemcheckbox", "aria-checked": on ? "true" : "false", "data-moss-activity-option": opt[0], "data-moss-activity-selected": on ? "true" : "false", onClick: function () { clearOpFeedback(); setFilter("active"); setActivitySelection(function (s) { return on ? s.filter(function (x) { return x !== opt[0]; }) : s.concat([opt[0]]); }); } }, (on ? "✓ " : "  ") + opt[1]); })) : null,
						opMsg ? h("div", { className: opMsg.ok ? "moss-wb-success" : "moss-wb-error", "data-moss-task-op-feedback": opMsg.ok ? "ok" : "error" }, opMsg.text) : null,
						view.loading ? h("div", { className: "moss-wb-empty", "data-moss-task-empty": "loading" }, "正在读取任务板…") : null,
						view.error ? h("div", { className: "moss-wb-error", "data-moss-task-error": "true" }, "任务板加载失败：" + view.error) : null,
						(!view.loading && !view.error) ? h("div", { className: "moss-wb-table" },
							h("div", { className: "moss-wb-tablehead", "data-moss-list-header": true }, h("span", null, "ID"), h("span", null, "标题")),
							orderedRows.length === 0 ? h("div", { className: "moss-wb-empty", "data-moss-task-empty": view.items.length === 0 ? "none" : "filtered" }, view.items.length === 0 ? "暂无任务" : "当前筛选下无任务") : orderedRows.slice(0, 200).map(function (row) {
								const item = row.item; const stKey = wbStatusOf(item); const blocked = item.blocked === true; const kids = wbChildrenCount(item); const openKids = wbOpenChildren(item);
								const needsUser = Array.isArray(item.waitFor) && item.waitFor.indexOf("user") >= 0; const isMailbox = item.mailbox === true;
								const indent = viewMode === "tree" ? Math.max(0, row.depth) * 20 : 0;
								const statusText = blocked ? "阻塞" : (WB_STATUS[stKey] || stKey) + ((stKey === "inprocess" && kids > 0) ? " · " + openKids + "/" + kids : "");
								const caret = row.hasChildren && viewMode === "tree" ? h("button", { type: "button", className: "moss-wb-caret", "data-moss-task-caret": item.id, "aria-label": (isCollapsed(item.id) ? "展开 " : "折叠 ") + item.id, "aria-expanded": isCollapsed(item.id) ? "false" : "true", onClick: function (e) { e.stopPropagation(); setExpanded(function (ex) { const n = Object.assign({}, ex); n[item.id] = ex[item.id] === false ? true : false; return n; }); } }, isCollapsed(item.id) ? "▸" : "▾") : h("span", { className: "moss-wb-caret", "aria-hidden": true }, " ");
								const menu = menuId === item.id ? h("div", { className: "moss-wb-menu", role: "menu", "data-moss-task-menu": item.id, onKeyDown: wbMenuNav },
									h("button", { type: "button", className: "moss-wb-menuitem", role: "menuitem", "data-moss-task-action": "discuss", onClick: function () { const trigger = document.querySelector('[data-moss-task-more="' + item.id + '"]'); openDiscussion({ mode: "discussion", taskId: item.id }, trigger); } }, "讨论"),
									h("button", { type: "button", className: "moss-wb-menuitem", role: "menuitem", "data-moss-task-action": "review", onClick: function () { const trigger = document.querySelector('[data-moss-task-more="' + item.id + '"]'); openDiscussion({ mode: "review", taskId: item.id }, trigger); } }, "复核"),
									h("button", { type: "button", className: "moss-wb-menuitem", role: "menuitem", "data-moss-task-action": "archive", onClick: function () { const trigger = document.querySelector('[data-moss-task-more="' + item.id + '"]'); setMenuId(null); openPanelModal({ kind: "archive", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger); } }, "归档"),
									h("button", { type: "button", className: "moss-wb-menuitem", role: "menuitem", "data-moss-task-action": "block", onClick: function () { const trigger = document.querySelector('[data-moss-task-more="' + item.id + '"]'); setMenuId(null); openPanelModal({ kind: "block", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger); } }, "挂起"),
									h("button", { type: "button", className: "moss-wb-menuitem moss-wb-danger", role: "menuitem", "data-moss-task-action": "remove", onClick: function () { const trigger = document.querySelector('[data-moss-task-more="' + item.id + '"]'); setMenuId(null); openPanelModal({ kind: "remove", id: item.id, title: item.title || "", reason: "", busy: false, error: null }, trigger); } }, "删除")) : null;
								return h("div", { key: item.id, className: "moss-wb-row", "data-moss-task-item": item.id, "data-moss-task-status": stKey, "data-moss-task-depth": String(row.depth), "data-moss-task-selected": "false", "data-moss-task-tree-row": viewMode, onDragOver: function (e) { e.preventDefault(); }, onDrop: function (e) { e.preventDefault(); const dragId = e.dataTransfer ? e.dataTransfer.getData("text/plain") : ""; if (dragId && dragId !== item.id) runAction("dmt_move", { id: dragId, beforeId: item.id }, function (data) { return "已调整顺序（order " + String(data.order == null ? "?" : data.order) + "）"; }); } },
									h("span", { className: "moss-wb-id", "data-moss-task-item-id": item.id, draggable: item.removed !== true, style: { paddingLeft: indent + "px", cursor: "move" }, onDragStart: function (e) { if (e.dataTransfer) { e.dataTransfer.setData("text/plain", item.id); e.dataTransfer.effectAllowed = "move"; } } }, item.id),
									h("div", { className: "moss-wb-main" },
										caret,
										h("div", { className: "moss-wb-titlewrap", role: "button", tabIndex: 0, "data-moss-task-open": item.id, onClick: function () { selectTask(item.id); }, onKeyDown: function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectTask(item.id); } } },
											isMailbox ? h("span", { className: "moss-wb-mailbox-mark", "data-moss-mailbox-mark": item.id, role: "img", "aria-label": "收件箱", title: "收件箱：只做归类收件，无状态、不派发、不参与约束" }, h(LegacyMailboxIcon, { style: { color: "#ffffff" } })) : null,
											h("span", { className: "moss-wb-meta" }, "W" + String(item.weight == null ? "-" : item.weight) + " · " + wbKindLabel(item.kind) + " · "),
											h("span", { className: "moss-wb-title", "data-moss-task-item-title": true }, item.title || "")),
										h("span", { className: "moss-wb-status-cell" + (blocked ? " moss-wb-status-cell-blocked" : ""), "data-moss-task-item-status": stKey, "data-moss-blocked": blocked ? "true" : "false", "aria-label": blocked ? "受阻" : undefined, title: blocked ? "受阻" : undefined },
											blocked ? h(LegacyBlockIcon, { style: { width: "1.35em", height: "1.35em", color: "#8c2f1e" } }) : h("span", { className: "moss-wb-chip moss-wb-chip-" + WB_STATUS_CLASS[stKey] }, statusText)),
										needsUser ? h("span", { className: "moss-wb-agent moss-wb-agent-user", "data-moss-task-item-agent": "等用户", title: "等用户" }, h(LegacyUserIcon, { style: { width: "1.35em", height: "1.35em", color: "#a16207" } }), h("span", { className: "moss-wb-agent-text" }, "等用户")) : (item.agent ? h("span", { className: "moss-wb-agent", "data-moss-task-item-agent": item.agent, title: item.agent }, item.agent) : null),
										h("button", { type: "button", className: "moss-wb-more", "data-moss-task-more": item.id, "aria-label": "任务操作", "aria-haspopup": "menu", "aria-expanded": menuId === item.id ? "true" : "false", onClick: function (e) { e.stopPropagation(); setMenuId(menuId === item.id ? null : item.id); } }, "⋯"),
										menu));
							})) : null), taskModal, footer);
			}
			function MossTeamTab(props) {
				return h(MossTaskBoard, { sessionId: props.sessionId });
			}
			let rightTabs = null;
			const mossUiErrors = [];
			try { rightTabs = typeof ctx.get === "function" ? ctx.get("sidebarRightTabs") : null; } catch (e) { rightTabs = null; mossUiErrors.push("get:sidebarRightTabs:" + String(e && e.message || e)); }
			if (!rightTabs) mossUiErrors.push("rightTabs-missing:" + typeof rightTabs + ":keys=" + Object.keys(ctx || {}).join(","));
			if (rightTabs && typeof rightTabs.register === "function") {
				try {
					const offTab = rightTabs.register({ id: "moss-team-modes", kind: "moss-team-modes", priority: "extension", keepMounted: true, title: function () { return "MOSS Team"; }, guide: [{ id: "moss-team-modes", order: 100, title: function () { return "MOSS Team"; }, description: function () { return "任务工作台 / 事件 / Leader 三态 / MOSS 团队设置"; } }] });
					const disposeTab = typeof ctx.effect === "function" ? ctx.effect(function () { return offTab; }, "moss-team: sidebar mode tab type") : offTab;
					if (register("sidebar.right.pane.tab", "moss-team-modes", 100, MossTeamTab)) marks.push("sidebar.right.pane.tab");
					if (register("sidebar.right.pane.tab.title", "moss-team-modes", 100, function () { return "MOSS Team"; })) marks.push("sidebar.right.pane.tab.title");
				} catch (e) { mossUiErrors.push("rightTabs:" + String(e && e.message || e)); }
			}
			const marksOut = marks;
			try { globalThis.__MOSS_DSH_UI__ = { marks: marksOut, version: 3, errors: mossUiErrors }; } catch { /* diagnostics only */ }
		}

		exports.name = "moss-team-s1b-client-gate";
		exports.inject = inject;
		exports.apply = apply;
		exports.__test = { createGate, ownReasons: [...OWN_REASONS], mossRequestCurrent, mossRuntimeReceiptView };
		return module.exports;
	}
});
