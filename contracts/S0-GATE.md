# S0 Gate Checklist — contracts freeze

Baseline: `tasks/m129.15/design-v8.md` (approved m129.16); source inventory `tasks/m129.6/feature-parity-matrix.md`; reviewer sync of m129.6 migration rows pending reviewer-1.

## Gate checklist

| Gate | Evidence | Result |
|---|---|---|
| G1 matrix schema/count | `coverage/matrix.json` + `.schema.json`; 156 oldEntry (T33/R40/H25/U28/D30) + M01–M10 = 166; unique IDs; allowed status/phase/decisionRef/designRef | PASS |
| G2 decisions reflected | R06 redesigned upload-tag; R16/R17/R12/R30/R40 confirmed-drop; T31/T32 host-retained; T33 covered; D28 superseded by M01–M10; D29 startup/recovery remains partial; M01–M10 signed decisionRef simple-legacy-trigger-v8 | PASS |
| G3 tools catalog | `tools/v1/catalog.json`; 33 fixed methods = 30 old `dmt_*` + `dmt_tree`/`dmt_events`/`dmt_content_read`; no MCP; host `team_member`/`tdb_recall` excluded and boundary documented | PASS |
| G4 changedDefaults | `tools/v1/changed-defaults.json`; all 30 old tools including `dmt_discussion_write`; o3 no old-full compat; read progressive; write core compatible | PASS |
| G5 per-tool field-level schemas | 33×2=66 typed strict schemas (no generic placeholders); 252 param/285 result data fields; required/key fields asserted; $refs resolved; catalog fields match; roles fixed; PASS |
| G6 typed facts/DomainFact/registry | 12 closed facts + fixtures + registry; DomainFactDraft no feedSeq & optional commandId; DomainFact requires feedSeq; 12 per-eventType payload schemas; optional local diagnostics; PASS |
| G7 rules | closed recursive AST (depth/node/fields limits); 2 positives pass + 5 negatives rejected; 15-entry legacy workflow constraint mapping; PASS |
| G8 hooks/R06/matrix semantics | full closed envelope Schema; 4 positive/6 negative; R06 routes via $ref Route/request/response/$defs; positive payloads pass + 8 negative payloads rejected (tags>8, label>32, invalid operation/extra field, response >8/label>32, patch >8, unknown error); roles accept/reopen leader/reviewer only; matrix semantics; PASS
G13 audit S2 DomainFact (discussion.updated/DiscussionFact/whitelist) | audit domain-events 13=S0 12 + discussion.updated typed schema/required/enum/units/closed; DiscussionFact S0 required preserved + S2 optional summary fields and whitelist requiredOutputFields; DomainFact/Draft conditions; positive DomainFact/DiscussionFact fixtures pass; generated+explicit negatives reject missing/wrong type/extra answers/preview/body/invalid status; whitelist 50 events ready5/notready45 inventory; projection-status ready5/existing6/noSchema39; PASS
G12 events/v1 (S2 increment, registry 1.1.0 role addendum) | 50 registered §5.6 TeamEvents types; member.added.role/member.role.changed.role+previousRole enum leader|member|reviewer|analyst (S2 additive analyst only; owner=Task ownership not member role, system not assignable; producer m129.67 pending); 50 closed payload schemas; comment textPreview<=120/no body; discussion.updated counts; forbidden unregistered types absent; auditProjection whitelist only; generated required/enum/maxLength/extra-field negatives + valid/invalid fixtures; PASS
G11 reproducibility | `.gitattributes` byte rules; manifest excludes manifest+generated report; 4 synthetic fixtures force-added; validator compares manifest hashes/exact byte counts to committed assets and git ls-files set; clean clone PASS; PASS |
| G9 migration fixture | synthetic only; exact allowlist `.moss-team/tasks.jsonl`+`tasks.meta.json`+`tasks.archived.jsonl`; 13 protected non-allowlist files; N=1; prompt text; simulated deletion leaves protected hashes unchanged; idempotent | PASS |
| G10 secrets/safety | secret pattern scan 0 hits; no real user data; placeholder sqlite not a database; no business implementation | PASS |
| S1 host API | verify DSH supported interface for (a) disabling leader input when Orleans health not ready, (b) trusted user/system prompt send to leader | **Not completed — S1 precondition; if absent report blocker** |
| Implementation | no service code/deps/service start/old plugin changes | respected |

## Validation command / read-back

```powershell
# from Repos/dsh-moss-team
node contracts/scripts/validate-s0.mjs
```

Last read-back (generated `S0-GATE-REPORT.json`, gitignored/not in manifest): `status=PASS`, `checks=20`, `failed=0` in a fresh `git clone --no-hardlinks` checkout; S0 18 checks preserved + events/v1 + audit S2 DomainFact checks; S0 existing 12 audit eventTypes preserved; additive S2 changes reviewed via m129.60. counts `matrixOld=156`, `matrixM=10`, `matrixTotal=166`, `tools=33`, `oldTools=30`, `newTools=3`, `changedDefaults=30`, `factSchemas=12`, `ruleExamples=2`, `hookOutcomes=5`, `migrationAllowlist=3`, `migrationProtected=13`.

## Notes / boundaries

- Matrix normalizes legacy statuses/phases: old P0/P1→S1, P2/P3→S2, P4→S3; `notes` keeps legacy status/phase/severity. Old `to-design` items remain tracked as `partial/to-design` work, not silently dropped; D28 only migration engine removed, D29 startup/recovery unaffected.
- Old board migration is simplified trigger only (M01–M10); no importer, no event/ID/archived events import, no lock/freeze/dry-run/apply/rollback/status/CLI/runId/staging/fixtures/P0 baseline.
- Budget defaults are generous initial observations; P0/P1 measure and tune. Explicit truncation/pagination always; no feature cut and no silent truncation.
- Raw tool args/body/diagnostics are not banned: default lightweight typed facts, optional per-tool/field whitelisted or explicit local debug/audit capture, local only, configurable retention/rotation/redaction, never external.
- Profile/workspace isolation: all fixtures are synthetic in repo; no real session/board data copied.

