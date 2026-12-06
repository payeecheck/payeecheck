export const short = (address) => `${address.slice(0, 5)}…${address.slice(-4)}`;

export function reasonMessage(reason, result = {}) {
  switch (reason.code) {
    case 'invalid':
      return 'This is not a valid Stellar address.';
    case 'unknown':
      return 'No organisation has verified this address in the PayeeCheck directory.';
    case 'revoked':
      return 'This address is no longer listed by the organisation that used to publish it.';
    case 'recently_changed':
      return `${result.org_name ?? result.domain ?? 'This organisation'} changed its payment address recently (${String(reason.since).slice(0, 10)}). Confirm it with them another way before sending.`;
    case 'domain_mismatch':
      return `You expected ${reason.expected}, but this address belongs to ${result.domain ?? 'a different domain'}.`;
    case 'lookalike':
      return `This address looks like one you paid before (${short(String(reason.similar_to))}) but it is DIFFERENT.` +
        (reason.tiny_inbound_tx ? ' It sent you a tiny payment, a common address-poisoning trick.' : '');
    default:
      return `Unrecognised warning (${reason.code}). Check the address another way before sending.`;
  }
}
