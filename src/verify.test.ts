import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { verifyDomain } from './verify.js';

// One local HTTP server plays both the organisation's domain and Horizon. No external network.
test('verified only when the toml lists the address AND home_domain points back', async () => {
  const [matching, mismatched, unfunded] = [1, 2, 3].map(() => Keypair.random().publicKey());
  const homeDomains: Record<string, string> = {};

  const server = createServer((req, res) => {
    if (req.url === '/.well-known/stellar.toml') {
      res.setHeader('content-type', 'text/plain');
      res.end(
        `ACCOUNTS = ["${matching}", "${mismatched}", "${unfunded}", "not-an-address"]\n` +
          `[DOCUMENTATION]\nORG_NAME = "Example Ltd"\n`,
      );
      return;
    }
    const id = req.url?.match(/^\/accounts\/([A-Z0-9]+)$/)?.[1];
    res.setHeader('content-type', 'application/json');
    if (id && id in homeDomains) {
      res.end(JSON.stringify({ id, account_id: id, sequence: '1', home_domain: homeDomains[id] }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ status: 404, title: 'Resource Missing' }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const domain = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  homeDomains[matching] = domain;
  homeDomains[mismatched] = 'attacker.example';

  try {
    const entries = await verifyDomain(domain, { horizonUrl: `http://${domain}`, allowHttp: true, timeoutMs: 500 });
    const by = Object.fromEntries(entries.map((e) => [e.address, e]));

    assert.equal(entries.length, 3);
    assert.equal(by[matching]?.verified, true);
    assert.equal(by[matching]?.orgName, 'Example Ltd');
    assert.equal(by[matching]?.tomlUrl, `http://${domain}/.well-known/stellar.toml`);
    assert.equal(by[matching]?.homeDomain, domain);
    assert.ok(!Number.isNaN(Date.parse(by[matching]!.checkedAt)));

    assert.equal(by[mismatched]?.verified, false);
    assert.equal(by[mismatched]?.homeDomain, 'attacker.example');

    assert.equal(by[unfunded]?.verified, false);
    assert.equal(by[unfunded]?.homeDomain, null);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a Horizon error for one address marks that entry checkError instead of failing the domain', async () => {
  const [ok, flaky] = [1, 2].map(() => Keypair.random().publicKey());
  let domain = '';

  const server = createServer((req, res) => {
    if (req.url === '/.well-known/stellar.toml') {
      res.setHeader('content-type', 'text/plain');
      res.end(`ACCOUNTS = ["${ok}", "${flaky}"]\n`);
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === `/accounts/${ok}`) {
      res.end(JSON.stringify({ id: ok, account_id: ok, sequence: '1', home_domain: domain }));
      return;
    }
    res.statusCode = 500;
    res.end(JSON.stringify({ status: 500, title: 'Internal Server Error' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  domain = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const entries = await verifyDomain(domain, { horizonUrl: `http://${domain}`, allowHttp: true, timeoutMs: 500 });
    const by = Object.fromEntries(entries.map((e) => [e.address, e]));
    assert.equal(by[ok]?.verified, true);
    assert.equal(by[ok]?.checkError, undefined);
    assert.equal(by[flaky]?.verified, false);
    assert.ok(by[flaky]?.checkError);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a Horizon that never answers times out into checkError, not "not verified"', async () => {
  const account = Keypair.random().publicKey();
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/stellar.toml') {
      res.setHeader('content-type', 'text/plain');
      res.end(`ACCOUNTS = ["${account}"]\n`);
    }
    // Any other request (Horizon) hangs.
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const domain = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const [entry] = await verifyDomain(domain, { horizonUrl: `http://${domain}`, allowHttp: true, timeoutMs: 200 });
    assert.equal(entry?.verified, false);
    assert.match(entry?.checkError ?? '', /timeout/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
