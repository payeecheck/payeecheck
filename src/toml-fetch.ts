import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { parse } from 'smol-toml';

const MAX_TOML_BYTES = 100_000;
// Some hosts refuse requests without a User-Agent (lobstr.co returns 403), so identify ourselves honestly.
const REQUEST_HEADERS = {
  'user-agent': 'payeecheck (+https://github.com/payeecheck/payeecheck)',
  accept: 'text/plain, application/toml, */*',
};

const PRIVATE_RANGES = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE_RANGES.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) PRIVATE_RANGES.addSubnet(net, prefix, 'ipv6');

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

const familyOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

// The 16 bytes of an IPv6 address (isIP already said it is one).
function ipv6Bytes(address: string): number[] {
  let a = address.split('%')[0];
  const v4 = a.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) a = a.slice(0, -v4[0].length) + ((+v4[1] << 8) | +v4[2]).toString(16) + ':' + ((+v4[3] << 8) | +v4[4]).toString(16);
  const [head, tail] = a.includes('::') ? a.split('::') : [a, undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t].map((g) => parseInt(g, 16));
  return groups.flatMap((g) => [g >> 8, g & 255]);
}

// IPv6 forms that carry an IPv4 address the host may route to: IPv4-compatible (::a.b.c.d), NAT64
// (64:ff9b::/96) and 6to4 (2002::/16). Local-use NAT64 (64:ff9b:1::/48, where the IPv4 sits at a
// prefix-dependent offset) and Teredo (2001::/32, IPv4 obfuscated) are never toml hosts: refused outright.
function embeddedIpv4(b: number[]): string | 'refuse' | undefined {
  const ipv4 = (o: number) => b.slice(o, o + 4).join('.');
  if (b.slice(0, 12).every((x) => x === 0) && b.slice(12).some((x) => x !== 0)) return ipv4(12);
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (b.slice(4, 12).every((x) => x === 0)) return ipv4(12);
    if (b[4] === 0 && b[5] === 1) return 'refuse';
  }
  if (b[0] === 0x20 && b[1] === 0x02) return ipv4(2);
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return 'refuse';
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (PRIVATE_RANGES.check(address, familyOf(address))) return true;
  if (family !== 6) return false;
  const v4 = embeddedIpv4(ipv6Bytes(address));
  return v4 === 'refuse' || (v4 !== undefined && PRIVATE_RANGES.check(v4, 'ipv4'));
}

export class PrivateAddressError extends Error {
  constructor(
    readonly host: string,
    readonly address: string,
  ) {
    super(`${host} resolves to a non-public address (${address})`);
  }
}

export type HostResolver = (host: string) => Promise<LookupAddress[]>;

export interface TomlFetchOptions {
  allowHttp?: boolean;
  timeoutMs?: number;
  resolve?: HostResolver;
}

const defaultResolve: HostResolver = (host) =>
  new Promise((ok, fail) => dnsLookup(host, { all: true, verbatim: true }, (e, a) => (e ? fail(e) : ok(a))));

// The address check runs inside the socket's own lookup, so the IP that is checked is the IP that is
// dialled: a DNS answer that changes between a pre-check and the fetch (rebinding) cannot slip through.
// allowHttp is test-only and also lets loopback through, as normalizeDomain's allowLocal does.
export async function fetchToml(host: string, opts: TomlFetchOptions = {}): Promise<Record<string, unknown>> {
  const allowHttp = opts.allowHttp ?? false;
  const blocked = (address: string) =>
    isPrivateAddress(address) && !(allowHttp && LOOPBACK.check(address, familyOf(address)));
  const hostname = host.replace(/:\d+$/, '');
  if (isIP(hostname) && blocked(hostname)) throw new PrivateAddressError(hostname, hostname);

  const resolve = opts.resolve ?? defaultResolve;
  const lookup: LookupFunction = (name, options, callback) => {
    resolve(name).then(
      (addresses) => {
        const bad = addresses.find((a) => blocked(a.address));
        if (bad) return callback(new PrivateAddressError(name, bad.address), '', 0);
        if (addresses.length === 0) return callback(Object.assign(new Error(`no address for ${name}`), { code: 'ENOTFOUND' }), '', 0);
        if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
        const a = addresses.find((x) => !options.family || x.family === options.family) ?? addresses[0];
        callback(null, a.address, a.family);
      },
      (e: Error) => callback(e as NodeJS.ErrnoException, '', 0),
    );
  };

  const url = `${allowHttp ? 'http' : 'https'}://${host}/.well-known/stellar.toml`;
  const res = await new Promise<IncomingMessage>((ok, fail) => {
    const get = allowHttp ? httpGet : httpsGet;
    get(url, { lookup, headers: REQUEST_HEADERS, signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000) }, ok).on('error', fail);
  });
  // No redirects: a 3xx is a failure like any other non-200.
  if (res.statusCode !== 200) {
    res.destroy();
    throw new Error(`${url} returned HTTP ${res.statusCode}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_TOML_BYTES) {
      res.destroy();
      throw new Error(`${url} is larger than ${MAX_TOML_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return parse(Buffer.concat(chunks).toString('utf8'));
}
