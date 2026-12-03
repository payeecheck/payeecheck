import { Horizon, NotFoundError, StellarToml, StrKey } from '@stellar/stellar-sdk';

export interface DirectoryEntry {
  address: string;
  domain: string;
  orgName: string | null;
  tomlUrl: string;
  homeDomain: string | null;
  checkedAt: string;
  verified: boolean;
}

export interface VerifyOptions {
  horizonUrl: string;
  allowHttp?: boolean;
  timeoutMs?: number;
}

// An address is verified only when the domain's stellar.toml lists it in ACCOUNTS (SEP-1)
// and the account's on-chain home_domain points back to that domain.
export async function verifyDomain(domain: string, opts: VerifyOptions): Promise<DirectoryEntry[]> {
  const allowHttp = opts.allowHttp ?? false;
  const toml = await StellarToml.Resolver.resolve(domain, { allowHttp, timeout: opts.timeoutMs ?? 10_000 });
  const server = new Horizon.Server(opts.horizonUrl, { allowHttp });
  const tomlUrl = `${allowHttp ? 'http' : 'https'}://${domain}/.well-known/stellar.toml`;
  const orgName = toml.DOCUMENTATION?.ORG_NAME ?? null;
  const listed = [...new Set(toml.ACCOUNTS ?? [])].filter((a) => StrKey.isValidEd25519PublicKey(a));

  const entries: DirectoryEntry[] = [];
  for (const address of listed) {
    let homeDomain: string | null = null;
    try {
      homeDomain = (await server.loadAccount(address)).home_domain ?? null;
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
    entries.push({
      address,
      domain,
      orgName,
      tomlUrl,
      homeDomain,
      checkedAt: new Date().toISOString(),
      verified: homeDomain?.toLowerCase() === domain.toLowerCase(),
    });
  }
  return entries;
}
