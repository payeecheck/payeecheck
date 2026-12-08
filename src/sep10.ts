import { Resolver } from 'node:dns/promises';
import { Keypair, StrKey, Transaction, WebAuth } from '@stellar/stellar-sdk';
import { fetchToml, PrivateAddressError, type HostResolver } from './toml-fetch.js';

const CHALLENGE_TIMEOUT_SECONDS = 300;
const TXT_PREFIX = 'payeecheck-verification=';
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*(?::\\d{1,5})?$`);

export interface ChallengeParams {
  serverKeypair: Keypair;
  account: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
}

export interface VerifyParams {
  signedXdr: string;
  serverAccountId: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
}

export interface ProofDeps {
  resolveTxt?: (hostname: string) => Promise<string[][]>;
  resolveHost?: HostResolver;
  allowHttp?: boolean;
  timeoutMs?: number;
}

// tomlUnreachable / dnsUnreachable mark a failure that may be an outage rather than a missing proof.
// blockedAddress is set when the domain resolved to a private address, so the toml was never fetched.
export type DomainProof = (
  | { ok: true; method: 'toml' | 'dns_txt' }
  | { ok: false; reason: string; tomlUnreachable: boolean; dnsUnreachable: boolean }
) & { blockedAddress?: string };

// Only these codes are a definite "no record". Anything else, ETIMEOUT included, counts as unreachable.
const DNS_NO_RECORD = new Set(['ENOTFOUND', 'ENODATA']);

// c-ares doubles the timeout on each retry: 2 s + 4 s per nameserver.
// ponytail: worst case scales with the number of nameservers in resolv.conf; add a hard cap if that grows past one or two.
const dnsResolver = new Resolver({ timeout: 2000, tries: 2 });
const dnsResolveTxt = (hostname: string) => dnsResolver.resolveTxt(hostname);

export interface Sep10Entry {
  address: string;
  domain: string;
  source: 'sep10';
  proof: { method: 'toml' | 'dns_txt'; challenge_tx_hash: string; checked_at: string };
}

// Ports, IP literals and single-label hosts (localhost) are test-only: in production they would let
// public input point the toml fetch at internal services (SSRF).
export function normalizeDomain(domain: string, allowLocal = false): string {
  const d = domain.trim().toLowerCase();
  const invalid = () => new Error(`invalid domain: ${JSON.stringify(domain)}`);
  if (d.length > 253 || !DOMAIN_RE.test(d)) throw invalid();
  if (!allowLocal && (d.includes(':') || !d.includes('.') || /\.\d+$/.test(d))) throw invalid();
  return d;
}

function assertAccount(account: string): void {
  if (!StrKey.isValidEd25519PublicKey(account)) throw new Error(`invalid account: ${JSON.stringify(account)}`);
}

export function createChallenge(p: ChallengeParams): string {
  assertAccount(p.account);
  return WebAuth.buildChallengeTx(
    p.serverKeypair,
    p.account,
    p.homeDomain,
    CHALLENGE_TIMEOUT_SECONDS,
    p.networkPassphrase,
    p.webAuthDomain,
  );
}

// Signed by the client's master key only, so unfunded accounts work without a Horizon lookup.
export function verifyChallenge(p: VerifyParams): string {
  const { clientAccountID } = WebAuth.readChallengeTx(
    p.signedXdr,
    p.serverAccountId,
    p.networkPassphrase,
    p.homeDomain,
    p.webAuthDomain,
  );
  assertAccount(clientAccountID);
  WebAuth.verifyChallengeTxSigners(
    p.signedXdr,
    p.serverAccountId,
    p.networkPassphrase,
    [clientAccountID],
    p.homeDomain,
    p.webAuthDomain,
  );
  return clientAccountID;
}

export async function checkDomainProof(domain: string, account: string, deps: ProofDeps = {}): Promise<DomainProof> {
  const host = normalizeDomain(domain, deps.allowHttp);
  assertAccount(account);

  let tomlUnreachable = false;
  let blockedAddress: string | undefined;
  try {
    const toml = await fetchToml(host, { allowHttp: deps.allowHttp, timeoutMs: deps.timeoutMs, resolve: deps.resolveHost });
    if (Array.isArray(toml.ACCOUNTS) && toml.ACCOUNTS.includes(account)) return { ok: true, method: 'toml' };
  } catch (e) {
    tomlUnreachable = true;
    if (e instanceof PrivateAddressError) blockedAddress = e.address;
  }

  let dnsUnreachable = false;
  try {
    const records = await (deps.resolveTxt ?? dnsResolveTxt)(host.replace(/:\d+$/, ''));
    if (records.some((chunks) => chunks.join('') === TXT_PREFIX + account)) return { ok: true, method: 'dns_txt', blockedAddress };
  } catch (e) {
    dnsUnreachable = !DNS_NO_RECORD.has((e as NodeJS.ErrnoException).code ?? '');
  }

  return {
    ok: false,
    tomlUnreachable,
    dnsUnreachable,
    blockedAddress,
    reason: `no domain proof for ${account} at ${host}: stellar.toml ACCOUNTS does not list it and no DNS TXT record "${TXT_PREFIX}${account}"`,
  };
}

export async function register(p: VerifyParams & { domain: string; deps?: ProofDeps }): Promise<Sep10Entry> {
  const domain = normalizeDomain(p.domain, p.deps?.allowHttp);
  const address = verifyChallenge(p);
  const proof = await checkDomainProof(domain, address, p.deps);
  if (proof.blockedAddress) throw new PrivateAddressError(domain, proof.blockedAddress);
  if (!proof.ok) throw new Error(proof.reason);
  return {
    address,
    domain,
    source: 'sep10',
    proof: {
      method: proof.method,
      challenge_tx_hash: Buffer.from(new Transaction(p.signedXdr, p.networkPassphrase).hash()).toString('hex'),
      checked_at: new Date().toISOString(),
    },
  };
}
