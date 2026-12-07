import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { logger } from './logger.js';
import { checkDomainProof, type DomainProof, type ProofDeps } from './sep10.js';
import { openStore, tomlProof } from './store.js';
import { verifyDomain, type DirectoryEntry, type VerifyOptions } from './verify.js';

const log = logger.child({ component: 'recheck' });

export type RecheckDeps = VerifyOptions & Pick<ProofDeps, 'resolveTxt'>;

export interface RecheckSummary {
  domains: number;
  skipped: number;
  added: number;
  replaced: number;
  revoked: number;
  restored: number;
}

type EventKind = 'added' | 'replaced' | 'revoked' | 'restored';

interface Row {
  address: string;
  source: string;
  verified: number;
  proof: string;
}

// Network failures never revoke: a toml that cannot be fetched skips the domain, a Horizon error skips
// the address. Only a fetched toml that drops the address, or a home_domain pointing elsewhere, revokes.
export async function recheck(db: DatabaseSync, deps: RecheckDeps): Promise<RecheckSummary> {
  const summary: RecheckSummary = { domains: 0, skipped: 0, added: 0, replaced: 0, revoked: 0, restored: 0 };
  const proofDeps: ProofDeps = { allowHttp: deps.allowHttp, timeoutMs: deps.timeoutMs, resolveTxt: deps.resolveTxt };

  const rowsOf = db.prepare('SELECT address, source, verified, proof FROM payees WHERE domain = ?');
  const exists = db.prepare('SELECT 1 FROM payees WHERE address = ?');
  const hasEvent = db.prepare('SELECT 1 FROM events WHERE address = ? LIMIT 1');
  const insert = db.prepare(`
    INSERT INTO payees (address, domain, org_name, source, proof, verified, checked_at)
    VALUES (?, ?, ?, 'toml', ?, ?, ?)
  `);
  const updateToml = db.prepare('UPDATE payees SET org_name = ?, proof = ?, verified = ?, checked_at = ? WHERE address = ?');
  const setVerified = db.prepare('UPDATE payees SET verified = ?, checked_at = ? WHERE address = ?');
  const addEvent = db.prepare('INSERT INTO events (address, domain, kind, at) VALUES (?, ?, ?, ?)');

  const domains = db.prepare('SELECT DISTINCT domain FROM payees ORDER BY domain').all() as { domain: string }[];
  for (const { domain } of domains) {
    summary.domains++;
    const rows = rowsOf.all(domain) as unknown as Row[];
    const tomlRows = rows.filter((r) => r.source === 'toml');
    const sep10Rows = rows.filter((r) => r.source === 'sep10');

    let entries: DirectoryEntry[] | null = null;
    if (tomlRows.length > 0) {
      try {
        entries = await verifyDomain(domain, deps);
      } catch (err) {
        summary.skipped++;
        log.warn({ event: 'recheck.domain_skipped', domain, err }, 'domain skipped');
      }
    }

    const proofs = new Map<string, DomainProof>();
    for (const r of sep10Rows) {
      try {
        const proof = await checkDomainProof(domain, r.address, proofDeps);
        if (!proof.ok && isOutage(proof, r)) {
          log.warn({ event: 'recheck.address_skipped', domain, address: r.address, reason: proof.reason }, 'address skipped');
          continue;
        }
        proofs.set(r.address, proof);
      } catch (err) {
        log.warn({ event: 'recheck.address_skipped', domain, address: r.address, err }, 'address skipped');
      }
    }

    const now = new Date().toISOString();
    const record = (address: string, kind: EventKind) => {
      addEvent.run(address, domain, kind, now);
      summary[kind]++;
    };
    // A first-seen address is a replacement only if the domain already had a verified, recorded address.
    const firstSeenKind: EventKind = rows.some((r) => r.verified && hasEvent.get(r.address)) ? 'replaced' : 'added';

    db.exec('BEGIN');
    try {
      if (entries) {
        const byAddress = new Map(entries.map((e) => [e.address, e]));
        for (const r of tomlRows) {
          const e = byAddress.get(r.address);
          if (e?.checkError) continue;
          const verified = e?.verified ?? false;
          if (e) updateToml.run(e.orgName, tomlProof(e), verified ? 1 : 0, now, r.address);
          else setVerified.run(0, now, r.address);
          if (r.verified && !verified) record(r.address, 'revoked');
          if (!r.verified && verified) record(r.address, hasEvent.get(r.address) ? 'restored' : firstSeenKind);
        }
        for (const e of entries) {
          if (e.checkError || exists.get(e.address)) continue;
          insert.run(e.address, domain, e.orgName, tomlProof(e), e.verified ? 1 : 0, now);
          if (e.verified) record(e.address, firstSeenKind);
        }
      }
      for (const r of sep10Rows) {
        const proof = proofs.get(r.address);
        if (!proof) continue;
        setVerified.run(proof.ok ? 1 : 0, now, r.address);
        if (r.verified && !proof.ok) record(r.address, 'revoked');
        if (!r.verified && proof.ok) record(r.address, 'restored');
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return summary;
}

// A failed proof revokes only when the lookup that proved the entry answered definitively.
function isOutage(proof: Extract<DomainProof, { ok: false }>, row: Row): boolean {
  const method = (JSON.parse(row.proof) as { method?: string }).method;
  return proof.dnsUnreachable || (method !== 'dns_txt' && proof.tomlUnreachable);
}

async function main(): Promise<void> {
  const db = openStore(process.env.PAYEECHECK_DB ?? './payeecheck.db');
  const started = Date.now();
  try {
    const summary = await recheck(db, { horizonUrl: process.env.HORIZON_URL ?? 'https://horizon.stellar.org' });
    log.info({ event: 'recheck.completed', ...summary, duration_ms: Date.now() - started }, 'recheck completed');
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    log.fatal({ event: 'recheck.failed', err }, 'recheck failed');
    process.exitCode = 1;
  });
}
