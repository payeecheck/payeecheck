import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mock, test } from 'node:test';
import { Keypair, Networks, type Operation, Transaction } from '@stellar/stellar-sdk';
import { checkDomainProof, createChallenge, normalizeDomain, register, verifyChallenge } from './sep10.js';

const networkPassphrase = Networks.TESTNET;
const homeDomain = 'payeecheck.test';
const webAuthDomain = 'api.payeecheck.test';
const server = Keypair.random();
const ctx = { serverAccountId: server.publicKey(), homeDomain, webAuthDomain, networkPassphrase };

function challengeFor(account: string): string {
  return createChallenge({ serverKeypair: server, account, homeDomain, webAuthDomain, networkPassphrase });
}

function sign(challengeXdr: string, signer: Keypair): string {
  const tx = new Transaction(challengeXdr, networkPassphrase);
  tx.sign(signer);
  return tx.toXDR();
}

const txtFor = (records: Record<string, string[][]>) => async (host: string) => {
  const r = records[host];
  if (!r) throw Object.assign(new Error(`queryTxt ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return r;
};

async function withToml(body: string, fn: (domain: string) => Promise<void>): Promise<void> {
  const srv = createServer((req, res) => {
    if (req.url === '/.well-known/stellar.toml' && body) {
      res.setHeader('content-type', 'text/plain');
      res.end(body);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
}

test('(a) valid signature + matching DNS TXT -> verified entry via dns_txt (unfunded account)', async () => {
  const client = Keypair.random();
  const signedXdr = sign(challengeFor(client.publicKey()), client);
  const resolveTxt = txtFor({ '127.0.0.1': [['v=spf1 -all'], ['payeecheck-verification=', client.publicKey()]] });

  await withToml('', async (domain) => {
    const entry = await register({ ...ctx, signedXdr, domain, deps: { resolveTxt, allowHttp: true, timeoutMs: 500 } });

    assert.equal(entry.address, client.publicKey());
    assert.equal(entry.domain, domain);
    assert.equal(entry.source, 'sep10');
    assert.equal(entry.proof.method, 'dns_txt');
    assert.equal(
      entry.proof.challenge_tx_hash,
      Buffer.from(new Transaction(signedXdr, networkPassphrase).hash()).toString('hex'),
    );
    assert.ok(!Number.isNaN(Date.parse(entry.proof.checked_at)));
  });
});

test('(b) challenge signed by a different key -> rejected, nothing returned', async () => {
  const client = Keypair.random();
  const signedXdr = sign(challengeFor(client.publicKey()), Keypair.random());
  let dnsCalled = false;
  const resolveTxt = async () => {
    dnsCalled = true;
    return [[`payeecheck-verification=${client.publicKey()}`]];
  };

  await assert.rejects(register({ ...ctx, signedXdr, domain: 'demo-biz.example', deps: { resolveTxt } }));
  assert.throws(() => verifyChallenge({ ...ctx, signedXdr }));
  assert.equal(dnsCalled, false);
});

test('(c) valid signature but no toml listing and no TXT -> rejected naming both proofs', async () => {
  const client = Keypair.random();
  const signedXdr = sign(challengeFor(client.publicKey()), client);
  const resolveTxt = txtFor({ '127.0.0.1': [['payeecheck-verification=GSOMEONEELSE']] });

  await withToml('', async (domain) => {
    await assert.rejects(
      register({ ...ctx, signedXdr, domain, deps: { resolveTxt, allowHttp: true, timeoutMs: 500 } }),
      (e: Error) => /stellar\.toml/.test(e.message) && /DNS TXT/.test(e.message),
    );
  });
});

test('(d) valid signature + toml lists the account -> verified via toml', async () => {
  const client = Keypair.random();
  const signedXdr = sign(challengeFor(client.publicKey()), client);

  await withToml(`ACCOUNTS = ["${Keypair.random().publicKey()}", "${client.publicKey()}"]\n`, async (domain) => {
    const entry = await register({
      ...ctx,
      signedXdr,
      domain,
      deps: { resolveTxt: txtFor({}), allowHttp: true, timeoutMs: 500 },
    });
    assert.equal(entry.proof.method, 'toml');
    assert.equal(entry.address, client.publicKey());
  });
});

test('(e) expired or tampered challenge -> rejected', () => {
  const client = Keypair.random();

  mock.timers.enable({ apis: ['Date'], now: Date.now() - 60 * 60 * 1000 });
  let expired: string;
  try {
    expired = sign(challengeFor(client.publicKey()), client);
  } finally {
    mock.timers.reset();
  }
  assert.throws(() => verifyChallenge({ ...ctx, signedXdr: expired }), /expired/i);

  const signed = sign(challengeFor(client.publicKey()), client);
  const raw = Buffer.from(signed, 'base64');
  const nonce = (new Transaction(signed, networkPassphrase).operations[0] as Operation.ManageData).value!;
  const at = raw.indexOf(nonce);
  raw[at] = raw[at] === 0x41 ? 0x42 : 0x41;
  assert.throws(() => verifyChallenge({ ...ctx, signedXdr: raw.toString('base64') }), /not signed by server/i);

  const otherServer = Keypair.random();
  const forged = createChallenge({
    serverKeypair: otherServer,
    account: client.publicKey(),
    homeDomain,
    webAuthDomain,
    networkPassphrase,
  });
  assert.throws(() => verifyChallenge({ ...ctx, signedXdr: sign(forged, client) }));
});

test('domain input is validated before any fetch', async () => {
  const account = Keypair.random().publicKey();
  for (const bad of ['https://example.com', 'example.com/path', 'exa mple.com', '', 'a@b.com', '../etc']) {
    assert.throws(() => normalizeDomain(bad));
    await assert.rejects(checkDomainProof(bad, account, { resolveTxt: txtFor({}) }));
  }
  assert.equal(normalizeDomain(' Example.COM '), 'example.com');
});

test('default deps reject ports, IP literals and single-label hosts before any fetch or DNS call', async () => {
  const client = Keypair.random();
  const signedXdr = sign(challengeFor(client.publicKey()), client);
  let dnsCalls = 0;
  const resolveTxt = async () => {
    dnsCalls++;
    return [[`payeecheck-verification=${client.publicKey()}`]];
  };
  for (const bad of ['127.0.0.1:8080', '169.254.169.254', 'localhost', 'example.com:8443', '10.0.0.5', '[::1]']) {
    await assert.rejects(checkDomainProof(bad, client.publicKey(), { resolveTxt }), /invalid domain/);
    await assert.rejects(register({ ...ctx, signedXdr, domain: bad, deps: { resolveTxt } }), /invalid domain/);
  }
  assert.equal(dnsCalls, 0);
});

test('DNS rebinding: a host resolving to 10.0.0.1 is refused at connect time, proof not ok', async () => {
  const account = Keypair.random().publicKey();
  let connections = 0;
  const srv = createServer((_req, res) => res.end(`ACCOUNTS = ["${account}"]\n`));
  srv.on('connection', () => connections++);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as AddressInfo).port;
  // even a later answer pointing at the live listener must never be reached: 10.0.0.1 is rejected first
  const resolveHost = async () => [{ address: '10.0.0.1', family: 4 }, { address: '127.0.0.1', family: 4 }];
  try {
    const proof = await checkDomainProof(`rebind.example:${port}`, account, {
      resolveHost,
      resolveTxt: txtFor({}),
      allowHttp: true,
      timeoutMs: 500,
    });
    assert.equal(proof.ok, false);
    assert.equal(proof.blockedAddress, '10.0.0.1');
    assert.equal(!proof.ok && proof.tomlUnreachable, true);
    assert.equal(connections, 0);

    // same host, clean answer: the custom lookup connects, and allowHttp (tests) lets loopback through
    const ok = await checkDomainProof(`rebind.example:${port}`, account, {
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      resolveTxt: txtFor({}),
      allowHttp: true,
      timeoutMs: 500,
    });
    assert.deepEqual(ok, { ok: true, method: 'toml' });
    assert.equal(connections, 1);
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
});

test('production mode blocks loopback in the socket lookup too', async () => {
  const account = Keypair.random().publicKey();
  const proof = await checkDomainProof('internal.example', account, {
    resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    resolveTxt: txtFor({}),
    timeoutMs: 500,
  });
  assert.equal(proof.ok, false);
  assert.equal(proof.blockedAddress, '127.0.0.1');
});

test('a DNS timeout (ETIMEOUT) is unreachable, not a definite "no record"', async () => {
  const account = Keypair.random().publicKey();
  const resolveTxt = async (host: string): Promise<string[][]> => {
    throw Object.assign(new Error(`queryTxt ETIMEOUT ${host}`), { code: 'ETIMEOUT' });
  };
  await withToml('ACCOUNTS = []\n', async (domain) => {
    const proof = await checkDomainProof(domain, account, { resolveTxt, allowHttp: true, timeoutMs: 500 });
    assert.equal(proof.ok, false);
    assert.equal(!proof.ok && proof.dnsUnreachable, true);
  });
});
