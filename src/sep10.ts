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

// Expected failures are values (standard §4); the HTTP adapter maps `code` to a status.
export interface Sep10Failure {
  ok: false;
  code: 'invalid_domain' | 'invalid_account' | 'bad_signature' | 'missing_proof' | 'private_address';
  message: string;
}
export type Sep10Result<T> = { ok: true; value: T } | Sep10Failure;

const fail = (code: Sep10Failure['code'], message: string): Sep10Failure => ({ ok: false, code, message });

export interface Sep10Entry {
  address: string;
  domain: string;
  source: 'sep10';
  proof: { method: 'toml' | 'dns_txt'; challenge_tx_hash: string; checked_at: string };
}

// Ports, IP literals and single-label hosts (localhost) are test-only: in production they would let
// public input point the toml fetch at internal services (SSRF).
export function normalizeDomain(domain: string, allowLocal = false): Sep10Result<string> {
  const d = domain.trim().toLowerCase();
  const invalid = fail('invalid_domain', `invalid domain: ${JSON.stringify(domain)}`);
  if (d.length > 253 || !DOMAIN_RE.test(d)) return invalid;
  if (!allowLocal && (d.includes(':') || !d.includes('.') || /\.\d+$/.test(d))) return invalid;
  return { ok: true, value: d };
}

function accountFailure(account: string): Sep10Failure | undefined {
  if (!StrKey.isValidEd25519PublicKey(account)) return fail('invalid_account', `invalid account: ${JSON.stringify(account)}`);
}

export function createChallenge(p: ChallengeParams): Sep10Result<string> {
  const bad = accountFailure(p.account);
  if (bad) return bad;
  return {
    ok: true,
    value: WebAuth.buildChallengeTx(
      p.serverKeypair,
      p.account,
      p.homeDomain,
      CHALLENGE_TIMEOUT_SECONDS,
      p.networkPassphrase,
      p.webAuthDomain,
    ),
  };
}

// Signed by the client's master key only, so unfunded accounts work without a Horizon lookup.
// The XDR is client input, so anything the SDK rejects (malformed, expired, wrong signer) is bad_signature.
export function verifyChallenge(p: VerifyParams): Sep10Result<string> {
  try {
    const { clientAccountID } = WebAuth.readChallengeTx(
      p.signedXdr,
      p.serverAccountId,
      p.networkPassphrase,
      p.homeDomain,
      p.webAuthDomain,
    );
    const bad = accountFailure(clientAccountID);
    if (bad) return fail('bad_signature', bad.message);
    WebAuth.verifyChallengeTxSigners(
      p.signedXdr,
      p.serverAccountId,
      p.networkPassphrase,
      [clientAccountID],
      p.homeDomain,
      p.webAuthDomain,
    );
    return { ok: true, value: clientAccountID };
  } catch (e) {
    return fail('bad_signature', e instanceof Error ? e.message : String(e));
  }
}

// checkDomainProof is called with stored or already-validated input, so bad input there is a bug and throws.
function unwrap<T>(r: Sep10Result<T>): T {
  if (!r.ok) throw new Error(r.message);
  return r.value;
}

export async function checkDomainProof(domain: string, account: string, deps: ProofDeps = {}): Promise<DomainProof> {
  const host = unwrap(normalizeDomain(domain, deps.allowHttp));
  const bad = accountFailure(account);
  if (bad) throw new Error(bad.message);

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

export async function register(
  p: VerifyParams & { domain: string; deps?: ProofDeps; now?: () => Date },
): Promise<Sep10Result<Sep10Entry>> {
  const d = normalizeDomain(p.domain, p.deps?.allowHttp);
  if (!d.ok) return d;
  const domain = d.value;
  const verified = verifyChallenge(p);
  if (!verified.ok) return verified;
  const address = verified.value;
  const proof = await checkDomainProof(domain, address, p.deps);
  if (proof.blockedAddress) return fail('private_address', new PrivateAddressError(domain, proof.blockedAddress).message);
  if (!proof.ok) return fail('missing_proof', proof.reason);
  const entry: Sep10Entry = {
    address,
    domain,
    source: 'sep10',
    proof: {
      method: proof.method,
      challenge_tx_hash: Buffer.from(new Transaction(p.signedXdr, p.networkPassphrase).hash()).toString('hex'),
      checked_at: (p.now ?? (() => new Date()))().toISOString(),
    },
  };
  return { ok: true, value: entry };
}
