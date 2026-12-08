import { Horizon, NotFoundError } from '@stellar/stellar-sdk';
import { isLookalike } from './lookalike.js';

export interface PoisoningFinding {
  code: 'lookalike';
  similar_to: string;
  tiny_inbound_tx?: string;
}

export interface PoisoningOptions {
  allowHttp?: boolean;
  maxRecords?: number;
  maxAgeDays?: number;
  timeoutMs?: number;
}

const TINY_AMOUNT = 0.01;
const { OperationResponseType: Op } = Horizon.HorizonApi;

export type PaymentRecord = Awaited<ReturnType<ReturnType<Horizon.Server['payments']>['call']>>['records'][number];

export async function checkPoisoning(
  horizonUrl: string,
  sender: string,
  recipient: string,
  opts: PoisoningOptions = {},
): Promise<PoisoningFinding | null> {
  return findLookalike(await paymentHistory(horizonUrl, sender, opts), sender, recipient);
}

export function findLookalike(history: PaymentRecord[], sender: string, recipient: string): PoisoningFinding | null {
  const known = new Set<string>();
  let tinyInbound: string | undefined;

  for (const r of history) {
    if (r.type === Op.createAccount) {
      if (r.funder === sender) known.add(r.account);
    } else if (r.type === Op.payment || r.type === Op.pathPayment || r.type === Op.pathPaymentStrictSend) {
      if (r.from === sender) known.add(r.to);
      if (!tinyInbound && r.from === recipient && r.to === sender && Number(r.amount) < TINY_AMOUNT) {
        tinyInbound = r.transaction_hash;
      }
    }
  }

  if (known.has(recipient)) return null;
  const similar = [...known].find((k) => isLookalike(recipient, k));
  if (!similar) return null;
  return { code: 'lookalike', similar_to: similar, ...(tinyInbound && { tiny_inbound_tx: tinyInbound }) };
}

// Newest first, until maxRecords or records older than maxAgeDays. An unfunded sender has no history.
export async function paymentHistory(horizonUrl: string, sender: string, opts: PoisoningOptions = {}): Promise<PaymentRecord[]> {
  const maxRecords = opts.maxRecords ?? 1000;
  const since = Date.now() - (opts.maxAgeDays ?? 90) * 86_400_000;
  const server = new Horizon.Server(horizonUrl, { allowHttp: opts.allowHttp ?? false });
  server.httpClient.defaults.timeout = opts.timeoutMs ?? 10_000;

  let page;
  try {
    page = await server.payments().forAccount(sender).order('desc').limit(200).call();
  } catch (e) {
    if (e instanceof NotFoundError) return [];
    throw e;
  }

  const out: PaymentRecord[] = [];
  while (page.records.length > 0) {
    for (const r of page.records) {
      if (out.length >= maxRecords || Date.parse(r.created_at) < since) return out;
      out.push(r);
    }
    page = await page.next();
  }
  return out;
}
