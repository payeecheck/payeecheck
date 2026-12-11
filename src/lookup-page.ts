import type { CheckResult, Reason } from './check.js';

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c]);

export function describeReason(r: Reason, domain: string | null): string {
  switch (r.code) {
    case 'invalid':
      return 'This is not a valid Stellar address: the format or checksum is wrong.';
    case 'unknown':
      return 'This address is not in the PayeeCheck directory. No organisation has proved it owns it.';
    case 'revoked':
      return 'This address was verified before, but its domain no longer lists it.';
    case 'recently_changed':
      return `The verified address for this domain changed recently (since ${r.since}). Confirm with the payee before sending.`;
    case 'domain_mismatch':
      return `This address belongs to ${domain}, not to ${r.expected}.`;
    case 'lookalike':
      return (
        `This address looks like ${r.similar_to}, an address you have paid before. This is a common address-poisoning trick.` +
        (r.tiny_inbound_tx ? ` It sent you a tiny payment in transaction ${r.tiny_inbound_tx}.` : '')
      );
  }
}

function renderResult(r: CheckResult): string {
  const codes = r.reasons.map((x) => x.code).join(',');
  const reasons = r.reasons.map((x) => `<li><strong>${x.code}</strong>: ${escapeHtml(describeReason(x, r.domain))}</li>`);
  return `<section id="result" class="result ${r.status}" role="status" data-status="${r.status}" data-reasons="${escapeHtml(codes)}">
  <h2>${r.status === 'verified' ? 'Verified payee' : 'Warning: check before you send'}</h2>
  <dl>
    <dt>Address</dt><dd><code>${escapeHtml(r.recipient)}</code></dd>
    ${r.muxed ? `<dt>Muxed address</dt><dd><code>${escapeHtml(r.muxed)}</code></dd>` : ''}
    <dt>Organisation</dt><dd>${r.org_name ? escapeHtml(r.org_name) : 'Unknown'}</dd>
    <dt>Domain</dt><dd>${r.domain ? escapeHtml(r.domain) : 'Unknown'}</dd>
  </dl>
  ${reasons.length ? `<ul>${reasons.join('')}</ul>` : '<p>The domain lists this address and the account points back to the domain.</p>'}
  <p class="muted">Checked at ${escapeHtml(r.checked_at)}</p>
</section>`;
}

export function renderLookupPage(p: { address?: string; sender?: string; senderInvalid?: boolean; result?: CheckResult }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PayeeCheck: look up a Stellar address</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 42rem; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  label { display: block; font-weight: 600; margin-top: 1rem; }
  input { width: 100%; padding: .5rem; font: inherit; font-family: ui-monospace, monospace; box-sizing: border-box; }
  button { margin-top: 1rem; padding: .5rem 1.25rem; font: inherit; }
  .result { margin-top: 2rem; padding: 1rem 1.25rem; border: 2px solid; border-radius: 6px; }
  .verified { border-color: #1b7a3a; background: #eef8f1; }
  .warning { border-color: #a35a00; background: #fff6e8; }
  dt { font-weight: 600; } dd { margin: 0 0 .5rem; word-break: break-all; }
  li { overflow-wrap: anywhere; }
  .muted { color: #555; font-size: .875rem; }
</style>
</head>
<body>
<h1>PayeeCheck</h1>
<p>Check who a Stellar address belongs to before you send money. No wallet needed.</p>
<form method="get" action="/">
  <label for="address">Recipient address (G… or M…)</label>
  <input id="address" name="address" required value="${escapeHtml(p.address ?? '')}" autocomplete="off" spellcheck="false">
  <label for="sender">Your address (optional, enables lookalike detection)</label>
  <input id="sender" name="sender" value="${escapeHtml(p.sender ?? '')}" autocomplete="off" spellcheck="false">
  <button type="submit">Check</button>
</form>
${p.senderInvalid ? '<p class="result warning" role="alert">Your address is not a valid Stellar address, so the lookalike check did not run.</p>' : ''}
${p.result ? renderResult(p.result) : ''}
<p class="muted"><a href="/docs">API documentation</a> · <a href="/docs/api">API explorer</a></p>
</body>
</html>
`;
}
