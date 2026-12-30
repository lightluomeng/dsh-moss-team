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
		const CONFLICT_PREFIX = "会话冲突：";
		const MEMORY_PREFIX = "会话内存估算超限：";
		const MEMORY_RESET_HINT = "请用输入区的「重置会话」在当前工作区新开一个会话继续；旧会话原样保留，不删除任何数据。";
		const OWN_REASONS = new Set([DEFAULT_REASON, TIMEOUT_REASON, VERIFY_REASON, AUTHORITY_REASON]);
		const isOwnReason = (reason) => typeof reason === "string" && (OWN_REASONS.has(reason) || reason.startsWith(CONFLICT_PREFIX) || reason.startsWith(MEMORY_PREFIX));
		const num = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
		const gigabytes = (bytes) => (Number.isFinite(Number(bytes)) && Number(bytes) > 0 ? (Number(bytes) / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " GB" : "0 GB");
		const memoryReasonOf = (memory) => MEMORY_PREFIX + "按会话历史估算约 " + gigabytes(memory && memory.estimatedBytes) + "（上限 " + gigabytes(memory && memory.thresholdBytes) + "）。" + MEMORY_RESET_HINT;
		function mossRequestCurrent(alive, requestId, latestId, epoch, currentEpoch) {
			return alive === true && requestId === latestId && epoch === currentEpoch;
		}
		function conflictKindOf(code, flags) {
			const list = Array.isArray(flags) ? flags : [];
			if (code === "leader_session_changed" || (code === "authority_stale" && list.includes("leader_mismatch"))) return "leader_lost";
			if (code === "authority_stale" && list.includes("leader_epoch_changed")) return "leader_epoch_changed";
			if (code === "binding_role_mismatch" || (code === "authority_stale" && list.includes("binding_role_conflict"))) return "role_conflict";
			return null;
		}
		function conflictReasonOf(kind, leaderSessionId, sessionId) {
			if (kind === "leader_lost") {
				const other = typeof leaderSessionId === "string" && leaderSessionId && leaderSessionId !== sessionId ? leaderSessionId.slice(0, 16) + "…" : "";
				return CONFLICT_PREFIX + "同工作区已有另一个会话成为团队 leader" + (other ? "（当前 leader 会话：" + other + "）" : "") + "，本会话已失去 leader 授权，输入已暂停。请回到当前 leader 会话继续；或关闭/归档其它会话后刷新本页重试。";
			}
			if (kind === "leader_epoch_changed") return CONFLICT_PREFIX + "团队 leader 已变更，本会话的授权快照已过期，输入已暂停。请刷新本页重试；若仍提示，请关闭其它工作区会话后重试。";
			if (kind === "role_conflict") return CONFLICT_PREFIX + "本会话的团队角色与当前 leader 绑定冲突，输入已暂停。请回到当前 leader 会话继续；或归档本会话后新建会话。";
			return AUTHORITY_REASON;
		}

		function createGate({ sessionId, blocks, config, getFetch = () => globalThis.fetch, onAuthority = null }) {
			sessionId = typeof sessionId === "string" ? sessionId : String(sessionId);
			const healthUrl = typeof config.healthUrl === "string" && config.healthUrl ? config.healthUrl : "/moss-team/client/health";
			const authorityUrl = typeof config.authorityUrl === "string" && config.authorityUrl ? config.authorityUrl : "/moss-team/client/authority";
			const intervalMs = num(config.intervalMs, 5000);
			const verificationIntervalMs = num(config.verificationIntervalMs, 250);
			const failureIntervalMs = num(config.failureIntervalMs, 1000);
			const maxBackoffMs = num(config.maxBackoffMs, 30000);
			const fetchTimeoutMs = num(config.fetchTimeoutMs, 2000);
			const stableSuccesses = Math.max(1, Math.floor(num(config.stableSuccesses, 2)));
			const expectedRole = typeof config.expectedRole === "string" && config.expectedRole ? config.expectedRole : "leader";
			const memoryUrl = typeof config.memoryUrl === "string" && config.memoryUrl ? config.memoryUrl : "/moss-team/client/session-memory";
			const state = { sessionId, healthUrl, authorityUrl, expectedRole, lastAuthorityRole: null, teamId: null, leaderEpoch: null, memberId: null, authorityVerified: false, blocked: false, blockedCode: "verifying", successes: 0, failures: 0, timer: null, stopped: false, lastCheckAtMs: null, lastCode: "verifying", checks: 0, lastError: null, ownsBlock: false, foreignBlock: false, conflict: null, conflictLeaderSessionId: null, memory: { available: false, exceeded: false, estimatedBytes: 0, thresholdBytes: 0 } };
			const readCurrentBlock = () => {
				try {
					if (blocks && typeof blocks.storeFor === "function") {
						const store = blocks.storeFor(sessionId);
						if (store && typeof store.getSnapshot === "function") return { observable: true, block: store.getSnapshot() };
					}
				} catch { /* registry shape may be unavailable */ }
				return { observable: false, block: undefined };
			};
			const ours = (block) => Boolean(block && isOwnReason(block.reason));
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
			const refreshMemory = async () => {
				if (config.sessionMemory === false) return;
				try {
					const response = await fetchWithTimeout(memoryUrl + "?sessionId=" + encodeURIComponent(sessionId));
					let body = null;
					try { body = await response.json(); } catch { body = null; }
					if (!response || response.status !== 200 || !body || body.ok !== true) return;
					state.memory = {
						available: true,
						exceeded: body.exceeded === true,
						estimatedBytes: Number(body.estimatedBytes) || 0,
						thresholdBytes: Number(body.thresholdBytes) || 0,
					};
				} catch { /* session memory estimate is advisory: keep the last reading */ }
			};
			const check = async () => {
				if (state.stopped) return;
				state.checks += 1;
				state.lastCheckAtMs = Date.now();
				await refreshMemory();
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
					state.conflict = null;
					state.conflictLeaderSessionId = null;
					setBlocked(healthCode, healthCode === "health_timeout" ? TIMEOUT_REASON : DEFAULT_REASON);
					scheduleFailure();
					return;
				}
				let verified = false;
				let verifyCode = "authority_unverified";
				let verifiedBody = null;
				try {
					const response = await fetchWithTimeout(state.authorityUrl + "?sessionId=" + encodeURIComponent(sessionId));
					let body = null;
					try { body = await response.json(); } catch { body = null; }
					state.lastAuthorityRole = body && body.role != null ? String(body.role) : null;
					verifiedBody = body;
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
					state.authorityVerified = false;
					state.teamId = null;
					state.leaderEpoch = null;
					state.memberId = null;
					state.successes = 0;
					state.failures += 1;
					const verifyFlags = verifiedBody && Array.isArray(verifiedBody.flags) ? verifiedBody.flags : [];
					const conflictKind = conflictKindOf(verifyCode, verifyFlags);
					state.conflict = conflictKind;
					state.conflictLeaderSessionId = conflictKind === "leader_lost" && verifiedBody && typeof verifiedBody.leaderSessionId === "string" ? verifiedBody.leaderSessionId : null;
					setBlocked(verifyCode, conflictKind ? conflictReasonOf(conflictKind, state.conflictLeaderSessionId, sessionId) : AUTHORITY_REASON);
					scheduleFailure();
					try { onAuthority?.(sessionId, { verified: false, code: verifyCode, conflict: conflictKind }); } catch { /* UI callback best effort */ }
					return;
				}
				state.teamId = verifiedBody && typeof verifiedBody.teamId === "string" && verifiedBody.teamId ? verifiedBody.teamId : null;
				state.leaderEpoch = verifiedBody && Number.isInteger(verifiedBody.leaderEpoch) && verifiedBody.leaderEpoch > 0 ? verifiedBody.leaderEpoch : null;
				state.memberId = verifiedBody && typeof verifiedBody.memberId === "string" && verifiedBody.memberId ? verifiedBody.memberId : null;
				state.authorityVerified = Boolean(verified && state.teamId && state.leaderEpoch);
				state.conflict = null;
				state.conflictLeaderSessionId = null;
				state.failures = 0;
				state.successes += 1;
				if (state.successes >= stableSuccesses) {
					if (state.memory.exceeded) setBlocked("memory_exceeded", memoryReasonOf(state.memory));
					else clearBlocked();
				}
				else if (!state.blocked) setBlocked("verifying", VERIFY_REASON);
				schedule(state.successes < stableSuccesses ? verificationIntervalMs : intervalMs);
				try { onAuthority?.(sessionId, { verified: state.authorityVerified, teamId: state.teamId, leaderEpoch: state.leaderEpoch }); } catch { /* UI callback best effort */ }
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
				try { onAuthority?.(sessionId, { verified: false, code: "stopped" }); } catch { /* UI callback best effort */ }
			};
			return { state, start, refresh, stop };
		}

		function createMemoryGate({ sessionId, blocks, config, getFetch = () => globalThis.fetch }) {
			sessionId = typeof sessionId === "string" ? sessionId : String(sessionId);
			const memoryUrl = typeof config.memoryUrl === "string" && config.memoryUrl ? config.memoryUrl : "/moss-team/client/session-memory";
			const pollMs = num(config.memoryPollMs, 15000);
			const timeoutMs = num(config.fetchTimeoutMs, 2000);
			const state = { sessionId, memory: { available: false, exceeded: false, estimatedBytes: 0, thresholdBytes: 0 }, blocked: false, stopped: false, checks: 0, timer: null };
			const readCurrent = () => {
				try {
					if (blocks && typeof blocks.storeFor === "function") {
						const store = blocks.storeFor(sessionId);
						if (store && typeof store.getSnapshot === "function") return store.getSnapshot();
					}
				} catch { /* registry shape may be unavailable */ }
				return undefined;
			};
			const owns = (block) => Boolean(block && typeof block.reason === "string" && block.reason.startsWith(MEMORY_PREFIX));
			const apply = () => {
				const current = readCurrent();
				if (state.memory.exceeded) {
					if (current && !owns(current)) return;
					try { blocks.set(sessionId, { reason: memoryReasonOf(state.memory) }); state.blocked = true; } catch { /* reported through state */ }
					return;
				}
				if (!state.blocked && !owns(current)) return;
				if (current && !owns(current)) return;
				try { blocks.set(sessionId, undefined); state.blocked = false; } catch { /* reported through state */ }
			};
			const check = async () => {
				if (state.stopped) return;
				state.checks += 1;
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), timeoutMs);
				try {
					const response = await getFetch()(memoryUrl + "?sessionId=" + encodeURIComponent(sessionId), { method: "GET", headers: { accept: "application/json" }, signal: controller.signal, credentials: "same-origin" });
					let body = null;
					try { body = await response.json(); } catch { body = null; }
					if (state.stopped) return;
					if (response && response.status === 200 && body && body.ok === true) {
						state.memory = {
							available: true,
							exceeded: body.exceeded === true,
							estimatedBytes: Number(body.estimatedBytes) || 0,
							thresholdBytes: Number(body.thresholdBytes) || 0,
						};
					}
				} catch { /* estimate unavailable: keep the last reading */ }
				finally { clearTimeout(timer); }
				if (!state.stopped) apply();
			};
			const schedule = () => {
				if (state.stopped) return;
				state.timer = setTimeout(() => { state.timer = null; void check().then(schedule); }, pollMs);
			};
			const start = () => { void check().then(schedule); };
			const refresh = () => { if (!state.stopped) void check(); };
			const stop = () => {
				if (state.stopped) return;
				state.stopped = true;
				if (state.timer) clearTimeout(state.timer);
				state.timer = null;
				const current = readCurrent();
				if (owns(current)) { try { blocks.set(sessionId, undefined); } catch { /* best effort */ } }
				state.blocked = false;
			};
			return { state, start, refresh, stop };
		}

		function apply(ctx, config = {}) {
			const conversation = ctx.conversation || (typeof ctx.get === "function" ? ctx.get("conversation") : undefined);
			const blocks = conversation && conversation.blocks;
			if (!blocks || typeof blocks.set !== "function") throw new Error("MOSS client gate: ctx.conversation.blocks.set unavailable");
			const sessions = ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : undefined);
			const gates = new Map();
			const memoryGates = new Map();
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
			const mainHeldIds = () => {
				const ids = new Set();
				try {
					const snapshot = sessions && sessions.list && typeof sessions.list.getSnapshot === "function" ? sessions.list.getSnapshot() : null;
					const byId = snapshot && snapshot.byId && typeof snapshot.byId === "object" ? snapshot.byId : null;
					if (!byId) return ids;
					for (const [id, row] of Object.entries(byId)) {
						if (!row || row.origin === "subagent") continue;
						const preset = row.projectionValues && typeof row.projectionValues === "object" ? row.projectionValues.agentPreset : null;
						if (preset !== "moss-team") continue;
						const retained = row.retainedBy;
						if (!retained || !(Number(retained.mainView) > 0)) continue;
						ids.add(id);
					}
				} catch { /* list unavailable until boot completes */ }
				return ids;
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
			let disposed = false;
			const scan = async () => {
				if (disposed) return;
				if (scanBusy) return;
				scanBusy = true;
				try {
					const remote = await fetchRemoteLeaders();
					if (disposed) return;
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
						if (disposed) return;
						if (gates.has(id)) continue;
						const pooled = memoryGates.get(id);
						if (pooled) { memoryGates.delete(id); pooled.stop(); }
						const gate = createGate({ sessionId: id, blocks, config });
						gates.set(id, gate);
						gate.start();
					}
					const memoryCandidates = mainHeldIds();
					for (const [id, gate] of [...memoryGates.entries()]) {
						if (memoryCandidates.has(id) && !gates.has(id)) continue;
						memoryGates.delete(id);
						gate.stop();
					}
					for (const id of memoryCandidates) {
						if (disposed) return;
						if (gates.has(id) || memoryGates.has(id)) continue;
						const gate = createMemoryGate({ sessionId: id, blocks, config });
						memoryGates.set(id, gate);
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
				if (disposed) return;
				void scan();
				for (const gate of gates.values()) gate.refresh();
				for (const gate of memoryGates.values()) gate.refresh();
			};
			const cleanup = () => {
				if (disposed) return;
				disposed = true;
				clearInterval(poll);
				try { unsubscribe?.(); } catch { /* best effort */ }
				for (const gate of gates.values()) gate.stop();
				gates.clear();
				for (const gate of memoryGates.values()) gate.stop();
				memoryGates.clear();
				try { windowTarget?.removeEventListener?.("focus", onWindowFocus); } catch { /* best effort */ }
				try { documentTarget?.removeEventListener?.("visibilitychange", onVisibilityChange); } catch { /* best effort */ }
			};
			if (typeof ctx.effect === "function") ctx.effect(() => cleanup, "moss-team:s1b-client-gate");
			else ctx.on?.("dispose", cleanup);
			let windowTarget = null;
			let documentTarget = null;
			const onWindowFocus = () => { refreshVisible(); };
			const onVisibilityChange = () => { if (!documentTarget?.hidden) refreshVisible(); };
			try {
				if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
					windowTarget = window;
					windowTarget.addEventListener("focus", onWindowFocus);
					documentTarget = document;
					documentTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
				}
			} catch { /* optional browser hooks */ }
			const api = { gates, memoryGates, scan, configKeys: Object.keys(config || {}), currentLeaderIds: () => [...gates.keys()] };
			try { globalThis.__MOSS_CLIENT_GATE__ = api; } catch { /* diagnostics only */ }
			registerPromptsSettingCard(ctx);
			registerMemoryResetDock(ctx, config);
			return api;
		}

		const SETTINGS_ENTRY_ID = "dsh-moss-team";
		const SETTINGS_ID = "@550w/dsh-moss-team";
		const SETTINGS_TEXT = {
			title: "提示词和规则目录（promptsDir）",
			hint: "存放提示词 .md（discipline/team/leader/analyst/developer/reviewer）和规则文件 moss-team-workflow.json 的目录。留空 = 使用插件包内提示词与默认规则。工作区始终跟随会话工作区，不由此设置决定。提示词改动立即生效，规则文件改动在重启后生效。",
			summary: "提示词和规则目录 promptsDir",
			overridden: "已自定义",
			reset: "恢复默认",
			invalid: "请输入有效的目录路径",
			unavailable: "此插件当前未就绪，暂时无法配置。",
			readOnly: "当前部署的配置是只读的。",
			saveFailed: "保存失败，输入已保留，请修正后重试。",
			save: "保存",
			saving: "保存中…",
		};
		function createPromptsSettingsCard(requireFn) {
			let primitives = null;
			try { primitives = requireFn("@deepseek-ai/dsh-client-ui-primitives/client"); } catch { primitives = null; }
			if (!primitives || typeof primitives.SettingsForm !== "function" || typeof primitives.SettingsFormModel !== "function" || typeof primitives.SettingsValueField !== "function" || typeof primitives.settingsTextField !== "function") return null;
			let React = null;
			try { React = requireFn("react"); } catch { React = null; }
			if (!React || typeof React.createElement !== "function" || typeof React.useCallback !== "function") return null;
			const h = React.createElement;
			const L = SETTINGS_TEXT;
			class MossTeamPromptsSettingsForm {
				constructor(scope) {
					this.form = new primitives.SettingsFormModel(scope, [primitives.settingsTextField("promptsDir")]);
					this.store = this.form.bind(() => this.projection());
				}
				projection() {
					return { ...this.form.shell(), promptsDir: this.form.field("promptsDir") };
				}
				inject() {
					return { hooks: { mossTeamPromptsForm: this.store }, ...this.form.actions() };
				}
				dispose() { this.form.dispose(); }
			}
			function MossTeamPromptsSettings(props) {
				const state = props.useMossTeamPromptsForm((snapshot) => snapshot);
				const edit = React.useCallback((text) => props.edit("promptsDir", text), [props.edit]);
				const reset = React.useCallback(() => props.resetField("promptsDir"), [props.resetField]);
				if (props.view === "summary") return L.summary;
				return h(
					primitives.SettingsForm,
					{
						flushStart: true,
						labels: { unavailable: L.unavailable, readOnly: L.readOnly, saveFailed: L.saveFailed, save: L.save, saving: L.saving },
						state,
						onSave: props.save,
						onDiscard: props.discard,
					},
					h(primitives.SettingsValueField, {
						id: "plugin-config-dsh-moss-team-prompts-dir",
						label: L.title,
						hint: L.hint,
						overriddenLabel: L.overridden,
						resetLabel: L.reset,
						invalidLabel: L.invalid,
						disabled: !state.writable,
						...state.promptsDir,
						onEdit: edit,
						onReset: reset,
					}),
				);
			}
			return { MossTeamPromptsSettingsForm, MossTeamPromptsSettings };
		}
		function registerPromptsSettingCard(ctx) {
			try {
				const slots = ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined);
				const configForms = typeof ctx.get === "function" ? ctx.get("configForms") : undefined;
				if (!slots || typeof slots.inject !== "function" || !configForms || typeof configForms.get !== "function") return;
				const card = createPromptsSettingsCard(require);
				if (!card) return;
				const form = new card.MossTeamPromptsSettingsForm(configForms.get(SETTINGS_ENTRY_ID));
				const register = () => {
					if (typeof configForms.whileServed !== "function") return undefined;
					return configForms.whileServed([SETTINGS_ENTRY_ID], () =>
						slots.inject("plugins.bundle.config", () =>
							slots.register({ name: "plugins.bundle.config", key: SETTINGS_ID, inject: () => form.inject() }, card.MossTeamPromptsSettings)));
				};
				if (typeof ctx.effect === "function") {
					ctx.effect(() => () => { try { form.dispose(); } catch { /* best effort */ } }, "moss-team: prompts settings form");
					ctx.effect(register, "moss-team: prompts settings card");
				} else {
					register();
				}
			} catch { /* settings card is optional: older shells lack configForms or the bundle config slot */ }
		}

		const MEMORY_DOCK_TEXT = {
			prefix: "会话内存估算约 ",
			middle: "，已超过 ",
			suffix: " 上限：本会话输入已暂停。",
			action: "重置会话",
			busy: "正在新建会话…",
			hint: "将在当前工作区新建会话并切换过去；旧会话保留，不删除任何数据。",
			noWorkspace: "无法自动新建会话：请手动在左侧当前工作区点「新会话」。",
			failed: "新建会话失败，请手动点「新会话」。",
		};
		function createMemoryResetDock(requireFn, ctx, config) {
			let React = null;
			try { React = requireFn("react"); } catch { React = null; }
			if (!React || typeof React.createElement !== "function" || typeof React.useState !== "function" || typeof React.useEffect !== "function") return null;
			const h = React.createElement;
			const memoryUrl = typeof config.memoryUrl === "string" && config.memoryUrl ? config.memoryUrl : "/moss-team/client/session-memory";
			const pollMs = num(config.memoryPollMs, 15000);
			const T = MEMORY_DOCK_TEXT;
			function MemoryResetDock({ sessionId, useSessions }) {
				if (typeof useSessions === "function") return h(MemoryResetDockWithSessions, { sessionId, useSessions });
				return h(MemoryResetDockBody, { sessionId, enabled: true });
			}
			function MemoryResetDockWithSessions({ sessionId, useSessions }) {
				const preset = useSessions((state) => { try { return state?.byId?.[sessionId]?.projectionValues?.agentPreset ?? null; } catch { return null; } });
				return h(MemoryResetDockBody, { sessionId, enabled: preset === "moss-team" });
			}
			function MemoryResetDockBody({ sessionId, enabled }) {
				const [state, setState] = React.useState({ exceeded: false, estimatedBytes: 0, thresholdBytes: 0, resetting: false, message: "" });
				React.useEffect(() => {
					if (!sessionId || enabled !== true) return undefined;
					let alive = true;
					const load = async () => {
						try {
							const response = await globalThis.fetch(memoryUrl + "?sessionId=" + encodeURIComponent(sessionId), { credentials: "same-origin", cache: "no-store" });
							const body = response && response.status === 200 ? await response.json().catch(() => null) : null;
							if (!alive || !body || body.ok !== true) return;
							setState((previous) => ({ ...previous, exceeded: body.exceeded === true, estimatedBytes: Number(body.estimatedBytes) || 0, thresholdBytes: Number(body.thresholdBytes) || 0 }));
						} catch { /* estimate endpoint unavailable: keep the last reading */ }
					};
					void load();
					const timer = setInterval(() => { void load(); }, pollMs);
					return () => { alive = false; clearInterval(timer); };
				}, [sessionId, enabled]);
				if (!sessionId || enabled !== true || !state.exceeded) return null;
				const reset = () => {
					if (state.resetting) return;
					setState((previous) => ({ ...previous, resetting: true, message: "" }));
					try {
						const uiWorkspace = typeof ctx.get === "function" ? ctx.get("uiWorkspace") : ctx.uiWorkspace;
						const workspaces = typeof ctx.get === "function" ? ctx.get("workspaces") : ctx.workspaces;
						const snapshot = workspaces && workspaces.list && typeof workspaces.list.getSnapshot === "function" ? workspaces.list.getSnapshot() : null;
						const row = snapshot && Array.isArray(snapshot.items) ? snapshot.items.find((item) => Array.isArray(item && item.sessionIds) && item.sessionIds.includes(sessionId)) : null;
						const workspaceId = row && row.workspaceId;
						if (!uiWorkspace || typeof uiWorkspace.startSession !== "function" || !workspaceId) {
							setState((previous) => ({ ...previous, resetting: false, message: T.noWorkspace }));
							return;
						}
						uiWorkspace.startSession(workspaceId);
						setState((previous) => ({ ...previous, resetting: false }));
					} catch {
						setState((previous) => ({ ...previous, resetting: false, message: T.failed }));
					}
				};
				return h("div", { "data-moss-memory-reset": "true", "data-moss-memory-surface": "input-dock", "data-moss-memory-session": sessionId, role: "status", style: { margin: "0 0 8px", padding: "8px 12px", borderRadius: "10px", border: "1px solid rgba(127,127,127,.35)", background: "Canvas", color: "CanvasText", display: "flex", flexDirection: "column", gap: "6px", fontSize: "13px", lineHeight: "20px" } },
					h("div", { "data-moss-memory-text": "true" }, T.prefix + gigabytes(state.estimatedBytes) + T.middle + gigabytes(state.thresholdBytes) + T.suffix),
					h("div", { style: { display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" } },
						h("button", { type: "button", "data-moss-memory-reset-action": "true", disabled: state.resetting, onClick: reset, style: { padding: "3px 12px", borderRadius: "6px", border: "1px solid rgba(127,127,127,.45)", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" } }, state.resetting ? T.busy : T.action),
						h("span", { "data-moss-memory-hint": "true", style: { opacity: 0.75 } }, T.hint)
					),
					state.message ? h("div", { "data-moss-memory-message": "true" }, state.message) : null
				);
			}
			return { MemoryResetDock, render: (slotProps) => h(MemoryResetDock, { sessionId: slotProps?.sessionId ?? null, useSessions: slotProps?.useSessions }) };
		}
		function registerMemoryResetDock(ctx, config) {
			try {
				const slots = ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined);
				if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
				const dock = createMemoryResetDock(require, ctx, config || {});
				if (!dock) return;
				slots.inject("conversation.input.dock", function* () {
					yield slots.register({ name: "conversation.input.dock", id: "moss-memory-reset", order: 4, inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : null }) }, dock.render);
				});
			} catch { /* memory reset dock is optional: older shells lack the conversation input dock slot */ }
		}

		exports.name = "moss-team-s1b-client-gate";
		exports.inject = inject;
		exports.apply = apply;
		exports.__test = { createGate, createMemoryGate, memoryReasonOf, ownReasons: [...OWN_REASONS], isOwnReason, conflictKindOf, conflictReasonOf, CONFLICT_PREFIX, MEMORY_PREFIX, mossRequestCurrent };
		return module.exports;
	}
});
