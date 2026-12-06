import { test } from 'node:test';
import assert from 'node:assert/strict';

const messagesUrl: string = new URL('../public/messages.js', import.meta.url).href;
const { reasonMessage, short } = await import(messagesUrl);

const KNOWN = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSWXYZ';

test('short keeps the wallet-style prefix and suffix', () => {
  assert.equal(short(KNOWN), 'GABCD…WXYZ');
});

test('lookalike names the address it imitates and says DIFFERENT', () => {
  const msg = reasonMessage({ code: 'lookalike', similar_to: KNOWN });
  assert.match(msg, /GABCD…WXYZ/);
  assert.match(msg, /DIFFERENT/);
  assert.doesNotMatch(msg, /tiny payment/);
  assert.match(reasonMessage({ code: 'lookalike', similar_to: KNOWN, tiny_inbound_tx: 'abc' }), /tiny payment/);
});

test('every reason code gets its own human message', () => {
  const result = { org_name: 'Circle', domain: 'circle.com' };
  const reasons = [
    { code: 'invalid' },
    { code: 'unknown' },
    { code: 'revoked' },
    { code: 'recently_changed', since: '2026-12-01T00:00:00.000Z' },
    { code: 'domain_mismatch', expected: 'example.com' },
    { code: 'lookalike', similar_to: KNOWN },
  ];
  const messages = reasons.map((r) => reasonMessage(r, result));
  assert.equal(new Set(messages).size, reasons.length);
  assert.match(messages[3], /Circle.*2026-12-01/);
  assert.match(messages[4], /example\.com.*circle\.com/);
});

test('unknown codes fall back to a cautious message, never silence', () => {
  assert.match(reasonMessage({ code: 'new_thing' }), /new_thing/);
});
