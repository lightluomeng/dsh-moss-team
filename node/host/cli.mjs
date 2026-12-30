#!/usr/bin/env node
import { ensureEmbeddedHost, queryEmbeddedHost, stopEmbeddedHost, defaultHostHome } from './runtime.mjs';

const args = process.argv.slice(2);
const command = args[0] || 'status';
const homeFlag = args.indexOf('--home');
const home = homeFlag >= 0 && args[homeFlag + 1] ? args[homeFlag + 1] : defaultHostHome();

if (command === 'status') {
  process.stdout.write(JSON.stringify(await queryEmbeddedHost({ home }), null, 2) + '\n');
} else if (command === 'stop') {
  process.stdout.write(JSON.stringify(await stopEmbeddedHost({ home }), null, 2) + '\n');
} else if (command === 'start') {
  const runtime = await ensureEmbeddedHost({ home });
  process.stdout.write(JSON.stringify({ event: 'supervised', ...runtime.getStatus() }, null, 2) + '\n');
  let closing = false;
  const shutdown = async signal => {
    if (closing) return;
    closing = true;
    const result = await runtime.stop(`signal-${signal}`);
    process.stdout.write(JSON.stringify({ event: 'stopped', signal, ...result }, null, 2) + '\n');
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  await new Promise(() => {});
} else {
  process.stderr.write('usage: moss-team-host <start|status|stop> [--home <dir>]\n');
  process.exitCode = 2;
}
