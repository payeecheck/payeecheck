import type { DatabaseSync } from 'node:sqlite';
import { StrKey } from '@stellar/stellar-sdk';
import { checkPoisoning, type PoisoningFinding } from './poison.js';

export type Reason =
  | { code: 'invalid' }
  | { code: 'unknown' }
  | { code: 'revoked' }
  | { code: 'recently_changed'; since: string }
  | { code: 'domain_mismatch'; expected: string }
  | PoisoningFinding;

export interface CheckInput {
  recipient: string;
  sender?: string;
  expected_domain?: string;
}

export interface CheckResult {
  recipient: string;
  muxed?: string;
  status: 'verified' | 'warning';
  org_name: string | null;
  domain: string | null;
  reasons: Reason[];
  checked_at: string;
}

export interface CheckDeps {
  now?: () => Date;
  horizonUrl?: string;
  poisoning?: (sender: string, recipient: string) => Promise<PoisoningFinding | null>;
}

const RECENT_MS = 30 * 86_400_000;

export async function check(db: DatabaseSync, input: CheckInput, deps: CheckDeps = {}): Promise<CheckResult> {
  const now = (deps.now ?? (() => new Date()))();
  const raw = input.recipient.trim();
  const isMuxed = StrKey.isValidMed25519PublicKey(raw);
  const recipient = isMuxed ? StrKey.encodeEd25519PublicKey(StrKey.decodeMed25519PublicKey(raw).subarray(0, 32)) : raw;
  const result = (org_name: string | null, domain: string | null, reasons: Reason[]): CheckResult => ({
    recipient,
    ...(isMuxed && { muxed: raw }),
    status: reasons.length ? 'warning' : 'verified',
    org_name,
    domain,
    reasons,
    checked_at: now.toISOString(),
  });

  if (!StrKey.isValidEd25519PublicKey(recipient)) return result(null, null, [{ code: 'invalid' }]);

  const stored = db.prepare('SELECT domain, org_name, verified FROM payees WHERE address = ?').get(recipient) as
    | { domain: string; org_name: string | null; verified: number }
    | undefined;
  // A row that was never verified (listed in a toml whose home_domain points elsewhere) has no events:
  // no binding ever existed, so it is unknown and its unproven org and domain are not returned.
  const row =
    stored && (stored.verified || db.prepare('SELECT 1 FROM events WHERE address = ? LIMIT 1').get(recipient)) ? stored : undefined;
  const reasons: Reason[] = [];
  if (!row) reasons.push({ code: 'unknown' });
  else if (!row.verified) reasons.push({ code: 'revoked' });
  else {
    const changed = db
      .prepare(
        `SELECT e.at FROM events e
         WHERE e.address = ? AND e.kind IN ('added', 'replaced') AND e.at >= ?
           AND EXISTS (SELECT 1 FROM events p WHERE p.domain = e.domain AND p.address != e.address AND p.at < e.at)
         ORDER BY e.at DESC LIMIT 1`,
      )
      .get(recipient, new Date(now.getTime() - RECENT_MS).toISOString()) as { at: string } | undefined;
    if (changed) reasons.push({ code: 'recently_changed', since: changed.at });

    const expected = input.expected_domain?.trim();
    if (expected && expected.toLowerCase() !== row.domain.toLowerCase()) {
      reasons.push({ code: 'domain_mismatch', expected });
    }
  }

  const sender = input.sender?.trim();
  if (sender && StrKey.isValidEd25519PublicKey(sender)) {
    const horizonUrl = deps.horizonUrl ?? 'https://horizon.stellar.org';
    const poisoning = deps.poisoning ?? ((s, r) => checkPoisoning(horizonUrl, s, r));
    const finding = await poisoning(sender, recipient).catch(() => null);
    if (finding) reasons.push(finding);
  }

  return result(row?.org_name ?? null, row?.domain ?? null, reasons);
}
