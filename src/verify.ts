import { Horizon, NotFoundError, StrKey } from '@stellar/stellar-sdk';
import { fetchToml } from './toml-fetch.js';

export interface DirectoryEntry {
  address: string;
  domain: string;
  orgName: string | null;
  tomlUrl: string;
  homeDomain: string | null;
  checkedAt: string;
  verified: boolean;
  // Set when Horizon could not be queried for this address: "could not check", not "not verified".
  checkError?: string;
}

// The directory is built from mainnet accounts. Crawl and recheck must read the same network:
// on another network every account is "not found", which recheck treats as lost proof.
export const DIRECTORY_HORIZON_URL = 'https://horizon.stellar.org';

export interface VerifyOptions {
  horizonUrl: string;
  allowHttp?: boolean;
  timeoutMs?: number;
}

// An address is verified only when the domain's stellar.toml lists it in ACCOUNTS (SEP-1)
// and the account's on-chain home_domain points back to that domain.
export async function verifyDomain(domain: string, opts: VerifyOptions): Promise<DirectoryEntry[]> {
  const allowHttp = opts.allowHttp ?? false;
  const toml = (await fetchToml(domain, { allowHttp, timeoutMs: opts.timeoutMs })) as {
    ACCOUNTS?: unknown;
    DOCUMENTATION?: { ORG_NAME?: unknown };
  };
  const server = new Horizon.Server(opts.horizonUrl, { allowHttp });
  server.httpClient.defaults.timeout = opts.timeoutMs ?? 10_000;
  const tomlUrl = `${allowHttp ? 'http' : 'https'}://${domain}/.well-known/stellar.toml`;
  const orgName = typeof toml.DOCUMENTATION?.ORG_NAME === 'string' ? toml.DOCUMENTATION.ORG_NAME : null;
  const accounts = Array.isArray(toml.ACCOUNTS) ? toml.ACCOUNTS : [];
  const listed = [...new Set(accounts)].filter((a): a is string => typeof a === 'string' && StrKey.isValidEd25519PublicKey(a));

  const entries: DirectoryEntry[] = [];
  for (const address of listed) {
    let homeDomain: string | null = null;
    let checkError: string | undefined;
    try {
      homeDomain = (await server.loadAccount(address)).home_domain ?? null;
    } catch (e) {
      if (!(e instanceof NotFoundError)) checkError = e instanceof Error ? e.message : String(e);
    }
    entries.push({
      address,
      domain,
      orgName,
      tomlUrl,
      homeDomain,
      checkedAt: new Date().toISOString(),
      verified: !checkError && homeDomain?.toLowerCase() === domain.toLowerCase(),
      ...(checkError && { checkError }),
    });
  }
  return entries;
}
