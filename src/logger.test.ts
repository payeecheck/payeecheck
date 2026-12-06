import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger } from './logger.js';

// Tests run with LOG_LEVEL=silent, so force a level that emits.
function capture() {
  const lines: any[] = [];
  const root = createLogger({ write: (s: string) => void lines.push(JSON.parse(s)) });
  root.level = 'info';
  return { log: root.child({ component: 'test' }), lines };
}

test('redacts secrets through a child logger and shows the censor value', () => {
  const { log, lines } = capture();
  log.info({ secret: 'top-secret', account: { signingKey: 'SKEY' }, req: { headers: { authorization: 'Bearer t' } } }, 'm');
  const out = JSON.stringify(lines[0]);
  for (const s of ['top-secret', 'SKEY', 'Bearer t']) assert.ok(!out.includes(s), `${s} leaked`);
  assert.equal(lines[0].secret, '[Redacted]');
  assert.equal(lines[0].account.signingKey, '[Redacted]');
  assert.equal(lines[0].req.headers.authorization, '[Redacted]');
  assert.equal(lines[0].component, 'test');
  assert.equal(lines[0].service, 'payeecheck');
});

test('serializes an Error under err with message and stack', () => {
  const { log, lines } = capture();
  log.error({ err: new Error('boom') }, 'failed');
  assert.equal(lines[0].err.message, 'boom');
  assert.match(lines[0].err.stack, /Error: boom/);
  assert.equal(lines[0].msg, 'failed');
});
