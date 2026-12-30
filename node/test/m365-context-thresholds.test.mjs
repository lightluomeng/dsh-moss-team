import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBuiltinRuleSet, BUILTIN_RULE_SET_REVISION } from '../constraint/builtins/first-batch.js';
import { compileRuleSet, canonicalRuleSetHash } from '../constraint/rule-set.js';
import { ConstraintEngine } from '../constraint/engine.js';
import { createTeamTimerService } from '../adapter/team-timer-service.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(nodeDir, '..');
const hostPlugin = fs.readFileSync(path.join(nodeDir, 'adapter', 'host-plugin.js'), 'utf8');
const hostAdapter = fs.readFileSync(path.join(nodeDir, 'constraint', 'host-adapter.js'), 'utf8');
const supplySource = fs.readFileSync(path.join(repoDir, 'dotnet', 'src', 'Hooks', 'ConstraintSupply.cs'), 'utf8');
const teamSettingsSource = fs.readFileSync(path.join(repoDir, 'dotnet', 'src', 'Platform', 'TeamSettings.cs'), 'utf8');
const bffSource = fs.readFileSync(path.join(nodeDir, 'adapter', 'legacy-ui-bff.js'), 'utf8');
const legacyBffSource = fs.readFileSync(path.join(nodeDir, 'adapter', 'legacy-ui-bff.js'), 'utf8');

test('context threshold config keys exist and the packaged builtin rule set matches the node builtin', () => {
  assert.equal(BUILTIN_RULE_SET_REVISION, 'moss.builtin.first-batch.v14');
  for (const key of ['context.prune.keepTurns.{role}', 'context.compact.keepTurns.{role}', 'context.compact.thresholdTokens.{role}', 'context.prune.minToolResultCount']) {
    assert.ok(teamSettingsSource.includes(key), 'team setting definition missing: ' + key);
  }
  for (const key of [
    'context.prune.keepTurns.leader', 'context.prune.keepTurns.developer', 'context.prune.keepTurns.analyst', 'context.prune.keepTurns.reviewer', 'context.prune.minToolResultCount',
    'context.compact.keepTurns.leader', 'context.compact.keepTurns.developer', 'context.compact.keepTurns.analyst', 'context.compact.keepTurns.reviewer',
    'context.compact.thresholdTokens.leader', 'context.compact.thresholdTokens.developer', 'context.compact.thresholdTokens.analyst', 'context.compact.thresholdTokens.reviewer',
  ]) assert.ok(bffSource.includes(key), 'BFF threshold list missing: ' + key);
  assert.ok(supplySource.includes('BuildParamOverride'));
  const packaged = JSON.parse(fs.readFileSync(path.join(repoDir, 'dotnet', 'src', 'Hooks', 'ConstraintRuleSet.builtin.json'), 'utf8'));
  const builtin = getBuiltinRuleSet();
  assert.equal(packaged.ruleSetRevision, builtin.ruleSetRevision);
  assert.equal(packaged.rules.length, builtin.rules.length);
  assert.equal(packaged.sourceHash, builtin.sourceHash);
  assert.equal(canonicalRuleSetHash(packaged), packaged.sourceHash);
});

test('rule config overrides change prune and compact thresholds and apply to a running engine', () => {
  const document = getBuiltinRuleSet();
  const config = {
    protocolVersion: '1.0', teamId: 'team-a', configRevision: 9, ruleSetRevision: document.ruleSetRevision,
    overrides: [
      { ruleId: 'moss.context.prune.by-role', params: { keepTurnsByRole: { leader: 12, developer: 8, analyst: 8, reviewer: 8 }, minToolResultCount: 2 } },
      { ruleId: 'moss.context.compact.by-role', params: { keepTurnsByRole: { leader: 30, developer: 8, analyst: 8, reviewer: 8 }, thresholdTokensByRole: { leader: 5000, developer: 0, analyst: 0, reviewer: 0 } } },
    ],
  };
  const compiled = compileRuleSet(document, { config });
  const prune = compiled.rules.find((rule) => rule.ruleId === 'moss.context.prune.by-role');
  const compact = compiled.rules.find((rule) => rule.ruleId === 'moss.context.compact.by-role');
  assert.equal(prune.params.keepTurnsByRole.leader, 12);
  assert.equal(prune.params.minToolResultCount, 2);
  assert.equal(compact.params.keepTurnsByRole.leader, 30);
  assert.equal(compact.params.thresholdTokensByRole.leader, 5000);
  const engine = new ConstraintEngine({ compiledRuleSet: compileRuleSet(document) });
  engine.replaceRuleSet(compiled);
  assert.equal(engine.ruleSet.configRevision, 9);
  assert.equal(engine.ruleSet.rules.find((rule) => rule.ruleId === 'moss.context.prune.by-role').params.keepTurnsByRole.leader, 12);
  assert.ok(hostAdapter.includes('replaceCompiledRuleSet(next)'));
  assert.ok(hostPlugin.includes('constraintHost.replaceCompiledRuleSet(fetched.ruleSet)'));
  assert.ok(supplySource.includes('SeedBuiltinRuleSetIfNeeded'));
  assert.ok(supplySource.includes('DshMossTeam.Hooks.ConstraintRuleSet.builtin.json'));
});

test('timer/tick system projection resolves the leader session so board and timer rules can evaluate', () => {
  assert.ok(hostPlugin.includes("if (args?.trigger === 'timer/tick' && !teamSessionId)"));
  assert.ok(hostPlugin.includes("teamSessionId = await resolveLeaderSessionForTeam(timerTeamId)"));
  assert.ok(hostPlugin.includes("args?.trigger === 'timer/tick' && teamSessionId ? teamSessionId : null"));
  assert.ok(hostPlugin.includes('constraintTimerService?.ensureTeam?.(tid)'));
  assert.ok(hostPlugin.includes('projection.timerSync = { desired, timerActive, scheduleAvailable, scheduleArmed, outOfSync };'));
  assert.ok(hostPlugin.includes('heartbeatHasArmedSchedule(scheduleState.entries, teamSessionId)'));
  assert.ok(hostPlugin.includes('const knownLeader = knownWorkspaceLeaders.get(sessionId);'));
  assert.ok(hostPlugin.includes('const resolved = await resolveBinding(sessionId, exec);'));
  assert.ok(hostPlugin.includes("else if (states.every((state) => typeof state === 'boolean') || liveAgentsService()) entry.running = false;"));
  assert.ok(hostPlugin.includes('onBoardMutated: (context) => evaluateTimerSyncReminder(context?.leaderSessionId)'));
  assert.ok(legacyBffSource.includes('const onBoardMutated = typeof config.onBoardMutated === \'function\' ? config.onBoardMutated : null;'));
  assert.ok(legacyBffSource.includes('notifyBoardMutated(context);'));
  assert.ok(hostPlugin.includes('const promptLeaderIfInactive = async (leaderSessionId, text, kind) =>'));
  assert.ok(hostPlugin.includes('if (timer.exists !== true) return;'));
  assert.ok(hostPlugin.includes('onDiscussionSubmitted: (context, info) =>'));
  assert.ok(hostPlugin.includes('onTaskUnblocked: (context, info) =>'));
  assert.ok(hostPlugin.includes("if (toolName === 'dmt_unblock' && nativeResult?.ok !== false)"));
  assert.ok(legacyBffSource.includes('notifyDiscussionSubmitted(context,'));
  assert.ok(legacyBffSource.includes('if (plan.tool === \'dmt_unblock\') notifyTaskUnblocked(context,'));
  assert.ok(legacyBffSource.includes('const onDiscussionSubmitted = typeof config.onDiscussionSubmitted === \'function\' ? config.onDiscussionSubmitted : null;'));
});

test('idle team timer supervision is short and a newly registered team gets an immediate supervision tick', () => {
  const service = createTeamTimerService({
    intervalMs: 3600000,
    now: () => 1000,
    setTimeoutImpl: () => 1,
    clearTimeoutImpl: () => {},
  });
  service.ensureTeam('team-a');
  const team = service._teams.get('team-a');
  assert.equal(team.active, false);
  assert.equal(team.nextSupervisionAtMs, 2500);
  service.sync({ teamId: 'team-a', desired: 'active', reasonCode: 'TEST' });
  service.sync({ teamId: 'team-a', desired: 'none', reasonCode: 'TEST' });
  assert.equal(service._teams.get('team-a').nextSupervisionAtMs, 31000);
  service.dispose();
});
