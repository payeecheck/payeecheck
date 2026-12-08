import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { checkPoisoning } from './poison.js';

const addr = () => Keypair.random().publicKey();
const victim = addr();
const payee = addr();
const other = addr();
const attacker = payee.slice(0, 5) + addr().slice(5, -4) + payee.slice(-4);
const PAGE_SIZE = 2;

let opId = 0;
function op(type: string, typeI: number, fields: Record<string, unknown>) {
  const id = String(++opId);
  const hash = `${id.padStart(4, '0')}${'ab'.repeat(30)}`;
  const base = 'https://horizon-testnet.stellar.org';
  return {
    _links: {
      self: { href: `${base}/operations/${id}` },
      transaction: { href: `${base}/transactions/${hash}` },
      effects: { href: `${base}/operations/${id}/effects` },
      succeeds: { href: `${base}/effects?order=desc&cursor=${id}` },
      precedes: { href: `${base}/effects?order=asc&cursor=${id}` },
    },
    id,
    paging_token: id,
    transaction_successful: true,
    type,
    type_i: typeI,
    created_at: new Date().toISOString(),
    transaction_hash: hash,
    ...fields,
  };
}
const payment = (from: string, to: string, amount: string) =>
  op('payment', 1, { source_account: from, asset_type: 'native', from, to, amount });

// Newest first, as Horizon returns with order=desc. Spread over pages so paging is exercised.
const tiny = payment(attacker, victim, '0.0000001');
const history = [
  tiny,
  op('path_payment_strict_send', 13, {
    source_account: victim,
    asset_type: 'credit_alphanum4',
    asset_code: 'USDC',
    asset_issuer: other,
    from: victim,
    to: other,
    amount: '5.0000000',
    path: [],
    source_amount: '5.0000000',
    destination_min: '4.9000000',
    source_asset_type: 'native',
  }),
  payment(victim, payee, '1.0000000'),
  op('create_account', 0, { source_account: other, starting_balance: '10000.0000000', funder: other, account: victim }),
];

async function withHorizon(fn: (url: string) => Promise<void>) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const id = url.pathname.match(/^\/accounts\/([A-Z0-9]+)\/payments$/)?.[1];
    res.setHeader('content-type', 'application/hal+json');
    if (id !== victim) {
      res.statusCode = 404;
      res.end(JSON.stringify({ type: 'https://stellar.org/horizon-errors/not_found', title: 'Resource Missing', status: 404 }));
      return;
    }
    const start = Number(url.searchParams.get('cursor') ?? 0);
    const records = history.slice(start, start + PAGE_SIZE);
    const href = (cursor: number) => `${url.origin}${url.pathname}?cursor=${cursor}&limit=${PAGE_SIZE}&order=desc`;
    res.end(
      JSON.stringify({
        _links: { self: { href: href(start) }, next: { href: href(start + records.length) }, prev: { href: href(start) } },
        _embedded: { records },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('lookalike of a paid address that sent a tiny inbound payment is flagged with both fields', () =>
  withHorizon(async (url) => {
    assert.deepEqual(await checkPoisoning(url, victim, attacker, { allowHttp: true }), {
      code: 'lookalike',
      similar_to: payee,
      tiny_inbound_tx: tiny.transaction_hash,
    });
  }));

test('a recipient the sender already paid is not flagged', () =>
  withHorizon(async (url) => {
    assert.equal(await checkPoisoning(url, victim, payee, { allowHttp: true }), null);
  }));

test('an unrelated address is not flagged', () =>
  withHorizon(async (url) => {
    assert.equal(await checkPoisoning(url, victim, addr(), { allowHttp: true }), null);
  }));

test('an unfunded sender has no history and is not flagged', () =>
  withHorizon(async (url) => {
    assert.equal(await checkPoisoning(url, addr(), attacker, { allowHttp: true }), null);
  }));

// check.ts turns a rejected poisoning lookup into "no finding"; this proves a hung Horizon rejects instead of hanging.
test('a Horizon that never answers times out instead of hanging', async () => {
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await assert.rejects(checkPoisoning(url, victim, attacker, { allowHttp: true, timeoutMs: 200 }), /timeout/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
