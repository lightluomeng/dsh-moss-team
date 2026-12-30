# Host configuration layers

The Node host layer resolves configuration from code defaults, global/environment settings, and workspace overrides, in that order. Workspace policy never leaks into product defaults, and machine/environment targets never come from a workspace file.

## Layers

| Layer | Source | May define |
| --- | --- | --- |
| Code defaults (`CODE_DEFAULTS`) | `node/adapter/host-config.js` | minimal product baseline only: compaction cadence, hero/commander tool policy defaults, leader local tool policy, taskConcurrent, hook forwarding budgets |
| Global config | `~/.dsh/moss-team/config.json` (`workflow` object) or `MOSS_TEAM_GLOBAL_CONFIG` | shared team policy + environment/machine keys (bugReport target, issue targets, profile paths) |
| Environment | `MOSS_TEAM_BUGREPORT_TARGET`, `MOSS_TEAM_ISSUES_TARGETS`, `MOSS_TEAM_*` JSON overrides | environment/machine keys; overrides global |
| Workspace | `<workspace>/Copilots/.dsh-moss-team/moss-team-workflow.json`, then `<workspace>/.moss-team/moss-team-workflow.json`; explicit path via loader | team policy overrides only: `compaction`, `heroMode.toolBlacklist`, `commanderMode.toolWhitelist`, `leaderToolPolicy`, `taskConcurrent`, `hookForwarding` |

Environment-only keys (`ENV_ONLY_KEYS`): `bugReport`, `issues`, `issueTargets`, `bugReportTarget`, `profilePath`, `profilePaths`, `dataDir`, `registryPath`. If present in a workspace layer they are ignored and surfaced as warnings. Absolute paths, board ids and profile paths are never written into code defaults.

## Compaction (host-side cadence defaults)

Code defaults: `enabled:true`, `everyTurns:25`, `keepTurns:5`, `byRole:{leader:25,developer:8,analyst:8,reviewer:8}`, `byAgent:{}`, `minOccupancyRatio:0.2`, `forcedAfterMissedWindows:2`, `maxDeferrals:3`, `remindLeader:true`.

Rules (applied per layer, on top of the effective config so far):

- `byRole` explicit: only the listed roles change; other roles keep the current effective value.
- `everyTurns` explicit without `byRole` in the same layer: overrides every role tier (global cadence semantics), including `everyTurns:0`.
- `everyTurns:0` and `enabled:false` are preserved; they are never silently reset to defaults. Cadence `0` for a role means compaction is disabled for that role (`compactionEnabledFor`).
- `byAgent` wins over `byRole`; resolution order is `byAgent[name] → byRole[role] → everyTurns → 25`.
- Invalid values, unknown roles and malformed blocks produce warnings and are ignored (no throw), keeping the previous effective value.
- `keepTurns` is passed through to the host compaction region unchanged (default 5).

This module owns configuration semantics only; session-title and compaction execution remain on the DSH host/Node boundary. Tool result pruning (PRUNE-01) is not part of this config and is decided by Orleans via the hook protocol.

## Hero / commander / leader tool policy defaults

- `heroMode.toolBlacklist` default: `team_member, send_message, wait_agent, list_agents`. A workspace explicit list (for example the same four items) replaces it; empty or invalid lists fall back to the default with a warning. Hero never applies the commander whitelist: it only hides the blacklisted tools from the session (a `deny` filter), so every other inherited tool stays visible.
- `commanderMode.toolWhitelist` default: `dmt_*, tdb_recall`. A workspace extension (for example `send_message, team_member, list_agents, ask_user_question, read, read_image, glob, grep`) replaces the effective whitelist for that workspace only and stays out of `CODE_DEFAULTS`.
- `leaderToolPolicy` default: empty `toolBlacklist`, `blockEditWrite:false`, `requireShellTimeoutMs:false`. The leader is not blocked from `edit`/`write` and shell tools do not require an explicit `timeoutMs` parameter; explicit blacklist patterns (exact or trailing `*`) still apply.

## Hook forwarding budgets

The host plugin forwards DSH hook decisions over HTTP and must fail closed when the authority service is unavailable or too slow. The old code capped every decision attempt at a hard-coded 600ms inside a 1000ms total budget, which aborted legitimate pre-execute requests that took 600–2100ms. `hookForwarding` owns the wait budgets only; authorization outcomes, deny/malformed-response validation, binding checks and retry identity are unchanged.

Code defaults (`HOOK_FORWARDING_DEFAULTS` in `node/adapter/host-config.js`):

| Key | Default | Meaning |
| --- | --- | --- |
| `preExecuteBudgetMs` | `5000` | total budget for `tools/pre-execute` decision (all attempts) |
| `attemptTimeoutMs` | `3000` | per-attempt HTTP timeout cap for decision hooks; clamped to remaining total |
| `postExecuteBudgetMs` | `3000` | total budget for `tools/post-execute` decision |
| `preStepBudgetMs` | `3000` | total budget for `agent/pre-step` decision |
| `observationTimeoutMs` | `500` | single-attempt observation timeout |
| `maxAttempts` | `2` | maximum attempts for retryable decision errors/timeouts |
| `minRetryRemainingMs` | `150` | minimum remaining total budget required before another attempt |

Limits: millisecond values must be integers `1..60000`; `minRetryRemainingMs` is `0..60000`; `maxAttempts` is `1..4`. Invalid or out-of-range values produce config warnings and are ignored, keeping the previous layer/default. Global and workspace layers merge per key. `resolveHostConfig` also exposes `hookForwarding` in `state.hostConfig`.

Plugin config explicit overrides remain supported for preview/emergency tuning: `budgetMs` (pre-execute total), `attemptTimeoutMs`, `postBudgetMs`, `stepBudgetMs`, `observationTimeoutMs`, `maxAttempts`, `minRetryRemainingMs` take precedence over resolved host config. A timed-out hook still returns the same fail-closed `authority_timeout`/`MOSS_AUTHORITY_TIMEOUT` (tools do not run); caller cancellation returns `cancelled` without retry. Slow legitimate hooks within budget complete normally; deny/invalid responses are never retried or converted to allow.

## Loader

`loadHostConfigFiles({workspaceRoot, env, globalConfigPath, workspaceConfigPath})` reads JSON files, tolerates missing files (defaults), and turns malformed JSON or invalid fields into warnings. `resolveHostConfig({environment, global, workspace})` is the pure form used by `attachHost`; the resolved config is exposed as `state.hostConfig` with `state.hostConfigWarnings`.

## DSH runtime compatibility

| DSH runtime | `engines.dsh` / `@deepseek-ai/*` peer declaration | `workflow-ptc` and `tool-workflow` preset rows | `profileContext.runtimeVersion` |
| --- | --- | --- | --- |
| `0.3.0-rc.4`, `0.3.0-rc.5`, other `0.3.x` | allowed by `^0.3.0-rc.1` | present and enabled; `disabled` evaluates to `false` when the field is undefined or below `0.4` | undefined on rc.4/rc.5; non-0.4 values keep rows enabled |
| `0.4.0-rc.1` and later `0.4.x` | allowed by `^0.4.0-rc.1` | both rows are retained with their original `name`/`config`; `disabled: !!js` evaluates to `true` so upstream removals do not break the preset | `0.4.0-rc.1` (or another semver at `>= 0.4`) |
| `0.5.x` and unknown/malformed runtime values | not declared for 0.5 | rows stay enabled for malformed/unknown values; a valid semver `>= 0.4` disables both rows | parsed strictly as `major.minor.patch` with optional leading `v`, prerelease, or build suffix |

The compatibility switch is confined to the two removed preset rows in `cordis.patch.yml`. It does not relax tool authorization, role/preset guards, constraint enforcement, leader capability, or any Host endpoint. Authored ranges also preserve `engines.node >=24` and the React `^18.2.0` peer. Runtime canaries for the candidate are recorded in its verification notes; automated package gates pin these declarations and the conditional row shape.
