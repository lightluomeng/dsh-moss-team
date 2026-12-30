import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBuiltinRuleSet } from '../constraint/builtins/first-batch.js';

const nodeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(nodeDir, '..', 'dotnet', 'src', 'Hooks', 'ConstraintRuleSet.builtin.json');
const document = getBuiltinRuleSet();
fs.writeFileSync(target, JSON.stringify(document, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ ok: true, target, ruleSetRevision: document.ruleSetRevision, rules: document.rules.length, sourceHash: document.sourceHash }));
