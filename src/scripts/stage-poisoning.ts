// Stages an address-poisoning attack on TESTNET and records the evidence.
// Run: npm run build && node dist/scripts/stage-poisoning.js
import { mkdir, writeFile } from 'node:fs/promises';
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { checkPoisoning } from '../poison.js';

const HORIZON = 'https://horizon-testnet.stellar.org';
const FRIENDBOT = 'https://friendbot.stellar.org';
const server = new Horizon.Server(HORIZON);
const progress = (msg: string) => process.stderr.write(`${msg}\n`);

// Birthday search: two random keys sharing chars 1..4 and the last 4 (see isLookalike).
function findLookalikePair(): [Keypair, Keypair] {
  const seen = new Map<string, Uint8Array>();
  const started = performance.now();
  for (let n = 1; ; n++) {
    const kp = Keypair.random();
    const pub = kp.publicKey();
    const key = pub.slice(1, 5) + pub.slice(-4);
    const prior = seen.get(key);
    if (prior) {
      progress(`collision after ${n} keys in ${((performance.now() - started) / 1000).toFixed(1)}s`);
      return [Keypair.fromRawEd25519Seed(prior), kp];
    }
    seen.set(key, kp.rawSecretKey());
    if (n % 100_000 === 0) progress(`${n} keys, ${Math.round(n / ((performance.now() - started) / 1000))}/s`);
  }
}

async function fund(address: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${FRIENDBOT}?addr=${address}`).catch(() => null);
    if (res?.ok) return;
    if (attempt === 5) throw new Error(`friendbot failed for ${address}: ${res?.status ?? 'network error'}`);
    await new Promise((r) => setTimeout(r, attempt * 2000));
  }
}

async function pay(from: Keypair, to: string, amount: string): Promise<string> {
  const tx = new TransactionBuilder(await server.loadAccount(from.publicKey()), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: to, asset: Asset.native(), amount }))
    .setTimeout(60)
    .build();
  tx.sign(from);
  return (await server.submitTransaction(tx)).hash;
}

const [payee, attacker] = findLookalikePair();
const victim = Keypair.random();
for (const kp of [victim, payee, attacker]) await fund(kp.publicKey());
progress('funded victim, payee, attacker');

const victimToPayeeTx = await pay(victim, payee.publicKey(), '1');
const tinyTx = await pay(attacker, victim.publicKey(), '0.0000001');
const finding = await checkPoisoning(HORIZON, victim.publicKey(), attacker.publicKey());

const evidence = {
  network: 'testnet',
  victim: victim.publicKey(),
  payee: payee.publicKey(),
  attacker: attacker.publicKey(),
  victim_to_payee_tx: victimToPayeeTx,
  tiny_tx: tinyTx,
  finding,
  created_at: new Date().toISOString(),
};
const dir = new URL('../../evidence/', import.meta.url);
await mkdir(dir, { recursive: true });
const json = `${JSON.stringify(evidence, null, 2)}\n`;
await writeFile(new URL('poisoning.json', dir), json);
process.stdout.write(json);
