import fs from 'node:fs';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { sealRuleSet, compileRuleSet } from '../constraint/rule-set.js';
import { MossHttpClient } from '../adapter/http-client.js';

const [mode, ...args] = process.argv.slice(2);

function makeRule(index, descriptionLength) {
  const id = 'moss.e2e.r' + String(index).padStart(5, '0');
  return {
    ruleId: id,
    ruleVersion: '1.0.0',
    title: 'E2E rule ' + index,
    description: 'd'.repeat(descriptionLength),
    trigger: 'turn/end',
    scope: { roles: ['leader'] },
    when: true,
    disposition: 'continue',
    severity: 'info',
    reasonCode: 'E2E_RULE',
    actions: [],
    autoExecutable: false,
  };
}

if (mode === 'generate') {
  const [outPath, targetBytesRaw, revisionRaw] = args;
  const targetBytes = Number(targetBytesRaw);
  const revision = revisionRaw || 'moss.e2e.large.v1';
  const rules = [];
  let document = null;
  for (let index = 0; index < 4096; index += 1) {
    rules.push(makeRule(index, 700));
    const candidate = { schemaVersion: '1.0', protocolVersion: '1.0', ruleSetRevision: revision, rules };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') >= targetBytes) { document = sealRuleSet(candidate); break; }
  }
  if (!document) throw new Error('failed to generate document');
  const bytes = Buffer.byteLength(JSON.stringify(document), 'utf8');
  if (bytes > 2_500_000) throw new Error('generated document exceeds probe safety limit: ' + bytes);
  const compiled = compileRuleSet(document);
  fs.writeFileSync(outPath, JSON.stringify(document));
  process.stdout.write(JSON.stringify({ rules: document.rules.length, bytes, ruleSetRevision: document.ruleSetRevision, sourceHash: compiled.sourceHash }) + '\n');
} else if (mode === 'fetch') {
  const [baseUrl, tokenRaw, sessionId, expectedPathRaw, runCountRaw] = args;
  const expectedPath = expectedPathRaw || '';
  const runCount = Math.max(1, Number(runCountRaw || '1'));
  const client = new MossHttpClient({ baseUrl, adapterToken: tokenRaw });
  const runs = [];
  let document = null;
  for (let index = 0; index < runCount; index += 1) {
    const started = performance.now();
    document = await client.constraintSupply(sessionId);
    runs.push(performance.now() - started);
  }
  const fetchMs = runs[0];
  const maxFetchMs = Math.max(...runs);
  let ordinaryRejected = null;
  try { await client.requestJson(`/v1/session/${encodeURIComponent(sessionId)}/constraint-supply`); }
  catch (error) { ordinaryRejected = error?.code ?? String(error); }
  let tightLimitRejected = null;
  try { await client.constraintSupply(sessionId, { maxResponseBytes: 100_000 }); }
  catch (error) { tightLimitRejected = error?.code ?? String(error); }
  let timeoutRejected = null;
  const slowSockets = new Set();
  const slowServer = net.createServer(socket => {
    slowSockets.add(socket);
    socket.on('close', () => slowSockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', () => {});
    setTimeout(() => { try { socket.end('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n'); } catch {} }, 500);
  });
  await new Promise(resolve => slowServer.listen(0, '127.0.0.1', resolve));
  try {
    const slowPort = slowServer.address().port;
    const slowClient = new MossHttpClient({ baseUrl: `http://127.0.0.1:${slowPort}`, adapterToken: tokenRaw });
    try { await slowClient.constraintSupply('slow-session', { timeoutMs: 50 }); }
    catch (error) { timeoutRejected = error?.code ?? String(error); }
  } finally {
    for (const socket of slowSockets) socket.destroy();
    await new Promise(resolve => slowServer.close(resolve));
  }
  let cancelledRejected = null;
  try { const aborted = new AbortController(); aborted.abort(); await client.constraintSupply(sessionId, { signal: aborted.signal }); }
  catch (error) { cancelledRejected = error?.code ?? String(error); }
  const rawResponse = await fetch(`${baseUrl}/v1/session/${encodeURIComponent(sessionId)}/constraint-supply`, { headers: { authorization: `Bearer ${tokenRaw}` } });
  await rawResponse.arrayBuffer();
  const wrongTokenResponse = await fetch(`${baseUrl}/v1/session/${encodeURIComponent(sessionId)}/constraint-supply`, { headers: { authorization: 'Bearer wrong-token' } });
  await wrongTokenResponse.text();
  const ruleSet = document?.ruleSetDocument;
  const bytes = Buffer.byteLength(JSON.stringify(document), 'utf8');
  let expectedRules = null;
  let expectedSourceHash = null;
  let recompiledSourceHash = null;
  let sourceHashMatch = null;
  let perRuleMatch = null;
  if (expectedPath) {
    const expected = JSON.parse(fs.readFileSync(expectedPath, 'utf8'));
    const expectedCompiled = compileRuleSet(expected);
    const recompiled = compileRuleSet(ruleSet);
    expectedRules = expected.rules.length;
    expectedSourceHash = expectedCompiled.sourceHash;
    recompiledSourceHash = recompiled.sourceHash;
    sourceHashMatch = document.ruleSetSourceHash === expectedCompiled.sourceHash && recompiled.sourceHash === expectedCompiled.sourceHash;
    perRuleMatch = ruleSet.rules.length === expected.rules.length && expected.rules.every((rule, index) => JSON.stringify(rule) === JSON.stringify(ruleSet.rules[index]));
  }
  process.stdout.write(JSON.stringify({
    rules: ruleSet?.rules?.length ?? 0, ruleSetRevision: document?.ruleSetRevision ?? null, ruleSetSourceHash: document?.ruleSetSourceHash ?? null,
    responseBytes: bytes, fetchMs, maxFetchMs, runs, ordinaryRejected, tightLimitRejected, timeoutRejected, cancelledRejected,
    headersStatus: rawResponse.status, etag: rawResponse.headers.get('etag'), cacheControl: rawResponse.headers.get('cache-control'), wrongTokenStatus: wrongTokenResponse.status,
    expectedRules, expectedSourceHash, recompiledSourceHash, sourceHashMatch, perRuleMatch,
  }) + '\n');
} else {
  throw new Error('unknown mode: ' + String(mode));
}
