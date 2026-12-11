import type { DatabaseSync } from 'node:sqlite';
import { StrKey } from '@stellar/stellar-sdk';
import { checkPoisoning, type PoisoningFinding } from './poison.js';
import { getPayee, hasEvents, recentChangeSince } from './store.js';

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

// The G… account behind a G… or muxed M… address, or undefined when it is neither.
export function accountOf(raw: string): string | undefined {
  const a = raw.trim();
  if (StrKey.isValidEd25519PublicKey(a)) return a;
  if (StrKey.isValidMed25519PublicKey(a)) return StrKey.encodeEd25519PublicKey(StrKey.decodeMed25519PublicKey(a).subarray(0, 32));
}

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

  const stored = getPayee(db, recipient);
  // A row that was never verified (listed in a toml whose home_domain points elsewhere) has no events:
  // no binding ever existed, so it is unknown and its unproven org and domain are not returned.
  const row = stored && (stored.verified || hasEvents(db, recipient)) ? stored : undefined;
  const reasons: Reason[] = [];
  if (!row) reasons.push({ code: 'unknown' });
  else if (!row.verified) reasons.push({ code: 'revoked' });
  else {
    const since = recentChangeSince(db, recipient, new Date(now.getTime() - RECENT_MS).toISOString());
    if (since) reasons.push({ code: 'recently_changed', since });

    const expected = input.expected_domain?.trim();
    if (expected && expected.toLowerCase() !== row.domain.toLowerCase()) {
      reasons.push({ code: 'domain_mismatch', expected });
    }
  }

  // Callers reject a sender that is not an address (400), so one that gets here is used or absent.
  const sender = input.sender ? accountOf(input.sender) : undefined;
  if (sender) {
    const horizonUrl = deps.horizonUrl ?? 'https://horizon.stellar.org';
    const poisoning = deps.poisoning ?? ((s, r) => checkPoisoning(horizonUrl, s, r));
    const finding = await poisoning(sender, recipient).catch(() => null);
    if (finding) reasons.push(finding);
  }

  return result(row?.org_name ?? null, row?.domain ?? null, reasons);
}
