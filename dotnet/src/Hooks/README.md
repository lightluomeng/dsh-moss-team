**DshMossTeam.Hooks (S1b)**

Hooks HTTP v1 module and Orleans-authoritative dispatch gate for the DSH adapter. It owns no business state, does not reference Audit internals, and never serializes Audit library objects as wire DTOs.

**Composition**

- `HooksServiceCollectionExtensions.AddDshMossTeamHooks(options)` registers `SessionBindingRegistry`, `SessionTokenRegistry`, rate/concurrency limiters, `OrleansAuthorityGate`, `AuthorizedToolDispatcher`, and `HookService`.
- `AddDshMossTeamHooks` registers `HookAuditCorrelationRegistry` and `TryAddSingleton<IHookAuditSink, NoopHookAuditSink>()`; the Host may override the sink with a later `AddSingleton<IHookAuditSink, HostAuditSink>()` (last-wins).
- `HooksEndpointExtensions.MapDshMossTeamHooks()` maps the hook/tool endpoints. The Host application remains composed by `HostApp.Build`; no shared Host/Program/solution file is changed by this module.
- `dotnet/src/Hooks.Harness` is an isolated executable host for Node integration checks. It uses a temporary workspace/registry/ports and binds a temporary leader only for that harness process.

**Endpoints**

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/v1/info` | adapter/admin/panel | protocol, hook registry, limits, features |
| POST | `/v1/bootstrap` | adapter | register trusted session→team/role bindings; issue per-session capability tokens |
| POST | `/v1/hooks/{hookName}` | adapter | decision or observation hook (closed request envelope) |
| POST | `/v1/hooks/batch`, `/v1/events` | adapter | observation-only batches, max 100 items / 1 MiB, per-item results |
| POST | `/v1/teams/{teamId}/tools/{toolName}`, `/v1/tools/{toolName}` | session token or adapter + `X-Moss-Session-Id` | fixed 33-tool HTTP dispatch gate |
| GET | `/v1/session/{sessionId}/authority` | adapter/admin/panel/session | recovery-time authority/binding revalidation for the client gate |

All `/v1/*` endpoints require loopback and a configured Bearer token. Decision hooks are never accepted in batches. Request bodies are limited before parsing; responses are `Cache-Control: no-store`. HTTP 4xx/5xx use `{v,protocol,requestId,error{code,message,retryable,details?,retryAfterMs?}}`; malformed JSON/schema is 400, protocol mismatch 426, missing auth 401, mismatched identity 409/403, size 413, rate/backpressure 429, draining 503 through the Host middleware.

**Decisions and fail-closed semantics**

- Only Orleans authority can produce `continue` or `deny`. `deny` is returned only for an explicit role/tool policy refusal (`ROLE_FORBIDDEN`), with empty actions.
- Authority is read only through `AuthoritySnapshotCache.TryGet(teamId)` and only `Available && Authorizable` with a non-null snapshot proceeds. Defense in depth re-checks `Initialized`, team match, non-empty/non-`uninitialized` incarnation, non-empty leader session, `LeaderEpoch > 0`, `AuthoritySeq > 0`, and `Status == "active"`. Health/readiness or warm snapshots never authorize. Baseline/uninitialized/unbound snapshots, missing cache entries, and stale leader sessions produce `outcome:"error"`, `source:"fail-closed"`, `error.kind:"non-policy-error"`; they are never `continue`/`deny` and never write a policy decision.
- Leader session bindings are checked against the current snapshot leader session and registration epoch. Member/reviewer bindings are checked against the snapshot team; claiming a leader session as member/reviewer fails closed as `authority_stale`.
- Decision idempotency never runs before authorization: session binding, readiness and current `OrleansAuthorityGate` are evaluated first; non-policy errors are returned immediately and never cached. The cache key also includes the current authority scope (team/role/member, incarnation, leader session, leader epoch, authority sequence) and decision class, with payload hash, TTL and bounded capacity. Same key+same body under unchanged valid authority returns the same result; same key+different body is 409 `idempotency_conflict`. Leadership change/old leader, readiness degradation, authority-unavailable or cache invalidation therefore fail closed before any cached allow/deny can be replayed.
- Observation/lifecycle dedupe uses `(sessionId, seq)` and `(sessionId, hookName, idempotencyKey||requestId)` after the session binding is verified. The ledger uses Reserve→audit sink→Commit: a sink failure aborts the reservation so a retry with the same key/seq is accepted and reaches the sink again; concurrent in-flight duplicates get retryable `observation_in_progress`. Observation responses are non-allow receipts: `200 outcome:"warn"` with `accepted|duplicate` reason and no `source` (never `continue` / `orleans-authority`). Unknown/unregistered/mismatched sessions are rejected (409 `unknown_session`/`team_mismatch`) for single and batch observation.
- Unknown decision-like hooks return `200 outcome:"error"` with `unsupported_hook`; unknown observation hooks on a registered session return `warn` / `ignored_unknown_hook`. Actions/extensions are closed/namespaced at the Node mapping boundary; unknown actions or non-`x-*` extension keys fail closed, and deny responses cannot carry actions or a non-authority source.
- `/v1/session/{sessionId}/authority`: a session capability token may only query its own session (403 `session_mismatch` otherwise, including cross-session/cross-team); adapter/admin/panel tokens may query any registered session for health/recovery checks.
- `/v1/session/{sessionId}/authority` separates `initialized` from `authorizable`: `initialized` comes from `AuthorityLookup.Initialized` (diagnostic fields may use `TryGetWarmSnapshot` only for display), while `authorizable` still comes exclusively from `OrleansAuthorityGate`/`TryGet`. Unbound reports `initialized:true, authorizable:false, code:"authority_unbound", flags:["authority_unbound"]`; uninitialized/invalidated reports false with `authority_uninitialized`/`authority_unavailable`; bound valid reports `authorizable:true`; old leader reports `initialized:true, code:"authority_stale", flags:["leader_mismatch"]`.
- Tool HTTP dispatch and programmatic `AuthorizedToolDispatcher.DispatchAsync` share the same `OrleansAuthorityGate` call before any handler lookup/invocation. There is no public raw-handler path. Role allowlist matches the frozen 33-tool catalog; unknown/built-in tool names arriving through hooks pass through the Orleans gate (S1 smoke) rather than any Node-local allow.
- `HooksOptions` bounds request/batch/tool bytes, rate, concurrency, cache TTL/capacity and observation ledger capacity. The server hot path performs no SQLite/Audit writes.
- Audit seam (`AuditSink.cs`): `IHookAuditSink` exposes `EvaluatePreExecuteAsync` (synchronous awaited policy veto before cache lookup/final response, called after Orleans gate allows and on every replay), `RecordPolicyDecisionAsync` (authoritative allow/deny only, including role-policy deny; non-policy direct errors never enter), `RecordToolCallAsync` (both HTTP and direct `AuthorizedToolDispatcher` calls also run the policy evaluator; tool result/failure candidates include decision correlation, command/request/correlation/causation IDs, status/outcome, duration, attempts, result size) and `RecordObservationAsync` (accepted/non-duplicate observation/lifecycle candidates, non-authoritative, no raw payload). Policy evaluator may only restrict: throw/timeout/unknown verdict → HTTP 503 `policy_evaluation_failed`; critical audit write failure → HTTP 503 `audit_sink_failed`, never returns allow/deny, never caches, and does not execute the tool. Rule allow→deny changes invalidate the cached decision via the policy-aware cache key. Audit library persistence/rules remain in the Host implementation; Hooks never serializes Audit objects as wire DTOs.

**Build and tests**

```powershell
dotnet build dotnet/src/Hooks/DshMossTeam.Hooks.csproj -c Debug
dotnet test dotnet/tests/DshMossTeam.Hooks.Tests/DshMossTeam.Hooks.Tests.csproj -c Debug
dotnet build dotnet/src/Hooks.Harness/DshMossTeam.Hooks.Harness.csproj -c Debug
```

Tests start a real Kestrel + Orleans Silo + per-team SQLite Host through `HostApp.Build(..., configureServices, configureApp)` with temporary workspace/ports, exercising baseline→Initialize→BindLeader, role policy, auth/forged binding, idempotency/conflict and same-key replay after leader change/cache invalidation/readiness degradation, authority initialized/authorized/stale mapping, session token own-session authority only, observation non-allow receipts/batch/dedupe/unknown-session rejects, audit seam allow/deny/tool call/observation/non-policy separation/policy veto/direct tool veto/failure semantics/retry after sink failure, tool HTTP and direct dispatcher fail-closed with zero handler calls, rate limits and payload limits (14 tests).

**Not yet wired / boundaries**

- Shared `Host/Program.cs`, `DshMossTeam.sln`, existing test project and lock files are intentionally untouched so developer-1 can land Host/Audit wiring; `Hooks.Harness` now supplies `DshMossTeam:Hooks` configuration to `HostApp.Build(WebApplicationBuilder, options)` so Host auto-registers Hooks and a later Host `IHookAuditSink` registration can override the no-op sink. `Hooks.Harness` sets `AuditSpoolDirectory` under its temporary root and exposes `/harness/bind-leader` only for isolated smoke tests (adapter-token protected).
- Only `dmt_summary` has a smoke handler in the isolated harness; S2 owns all 33 domain handlers and field-level DTO/result mapping. The server validates the fixed names and dispatch authority, not full per-tool params/result semantics yet.
- No pending-deliveries/lease endpoint or persistent server decision cache in S1b; adapter-side observation spool is implemented in Node. Hook server decision cache is in-memory TTL only.
- Real browser UI disabling, PTC/subagent actual rc.4 runtime hook counts and real prompt delivery are listed as unverified in the S1b report; Node harness verifies adapter behavior and real rc.4 `HarnessError`/hook contract source facts only.
