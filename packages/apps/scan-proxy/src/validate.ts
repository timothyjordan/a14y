export type ValidationResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

export const BLOCKED_HOST_ERROR_CODE = 'ERR_BLOCKED_HOST';

export class BlockedHostError extends Error {
  readonly code = BLOCKED_HOST_ERROR_CODE;
  constructor(message = 'blocked host') {
    super(message);
    this.name = 'BlockedHostError';
  }
}

export function isBlockedHostError(err: unknown): err is BlockedHostError {
  return (
    err instanceof BlockedHostError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { code?: unknown }).code === BLOCKED_HOST_ERROR_CODE)
  );
}

const BLOCKED_HOSTNAMES = new Set(['localhost', '0.0.0.0', '::', '[::]']);

/**
 * Validate a user-supplied target URL before the proxy will fetch it.
 *
 * Guards against SSRF vectors: non-http(s) schemes, non-default ports (port
 * scanning), internal/localhost hostnames (including trailing-dot and
 * subdomain variants), and literal IPv4/IPv6 addresses inside loopback /
 * private / link-local / multicast / embedded-IPv4 ranges or cloud-metadata
 * hosts. For non-literal hostnames, `handleProxy` additionally checks resolved
 * DNS addresses via `isPrivateOrLoopbackIp` when `deps.lookupHost` is wired
 * (always enabled in `server.ts`).
 */
export function validateTargetUrl(raw: string | null): ValidationResult {
  if (!raw) return { ok: false, reason: 'missing url parameter' };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid url' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported protocol' };
  }

  // Only default web ports. Blocks using the proxy to scan arbitrary ports.
  if (url.port && url.port !== '80' && url.port !== '443') {
    return { ok: false, reason: 'non-default port not allowed' };
  }

  const host = normalizeHostname(url.hostname);
  if (isBlockedHostname(host)) {
    return { ok: false, reason: 'blocked host' };
  }

  return { ok: true, url };
}

/**
 * True when a normalized hostname is empty, reserved/internal (`localhost`,
 * `*.localhost`, `*.local`, `*.internal`, `0.0.0.0`, `::`), or a literal
 * private/loopback/link-local/multicast IP address.
 */
export function isBlockedHostname(normalizedHost: string): boolean {
  return (
    !normalizedHost ||
    BLOCKED_HOSTNAMES.has(normalizedHost) ||
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    isPrivateOrLoopbackIp(normalizedHost)
  );
}

/** Lowercase, strip IPv6 brackets and trailing DNS root dots. */
export function normalizeHostname(raw: string): string {
  return stripBrackets(raw.toLowerCase()).replace(/\.+$/, '');
}

/** True when `host` is a literal IPv4 or IPv6 address (with or without brackets). */
export function isIpLiteral(host: string): boolean {
  const clean = stripZone(stripBrackets(host.toLowerCase()));
  return parseIpv4(clean) !== null || parseIpv6(clean) !== null;
}

/**
 * True when `ip` is a literal IPv4 or IPv6 address in a loopback, unspecified,
 * private, link-local, CGNAT, multicast, discard, or embedded-private-IPv4
 * range (including IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`,
 * IPv4-translated `::ffff:0:0:0/96`, and NAT64 `64:ff9b::/96`).
 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = stripZone(stripBrackets(ip.trim().toLowerCase()));
  const v4 = parseIpv4(clean);
  if (v4) return isPrivateIpv4(v4);

  const v6 = parseIpv6(clean);
  if (v6) return isPrivateIpv6(v6);

  return false;
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function stripZone(host: string): string {
  const idx = host.indexOf('%');
  return idx === -1 ? host : host.slice(0, idx);
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1, 5).map((n) => Number(n)) as [number, number, number, number];
  if (octets.some((o) => o > 255)) return null;
  return octets;
}

function parseIpv6(raw: string): Uint16Array | null {
  if (!raw.includes(':')) return null;

  let addr = raw;
  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two hex hextets.
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4 = parseIpv4(addr.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;

  let parts: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    parts = [...left, ...new Array<string>(missing).fill('0'), ...right];
  } else {
    parts = addr.split(':');
    if (parts.length !== 8) return null;
  }

  const groups = new Uint16Array(8);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(parts[i])) return null;
    groups[i] = parseInt(parts[i], 16);
  }
  return groups;
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast (224.0.0.0/4) + reserved/broadcast (240.0.0.0/4)
  return false;
}

function embeddedIpv4(g: Uint16Array): [number, number, number, number] {
  return [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
}

function isPrivateIpv6(g: Uint16Array): boolean {
  const firstFiveZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;

  // Unspecified (::) and loopback (::1)
  if (firstFiveZero && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return true;
  }

  // IPv4-mapped (::ffff:0:0/96)
  if (firstFiveZero && g[5] === 0xffff) {
    return isPrivateIpv4(embeddedIpv4(g));
  }

  // IPv4-compatible (::/96)
  if (firstFiveZero && g[5] === 0) {
    return isPrivateIpv4(embeddedIpv4(g));
  }

  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateIpv4(embeddedIpv4(g));
  }

  // NAT64 well-known prefix (64:ff9b::/96, RFC 6052)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4(embeddedIpv4(g));
  }

  // NAT64 local-use prefix (64:ff9b:1::/48, RFC 8215)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return true;
  }

  // Discard-only prefix (100::/64, RFC 6666)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }

  // Unique local addresses (fc00::/7)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // Link-local unicast (fe80::/10)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // Deprecated site-local (fec0::/10)
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // Multicast (ff00::/8)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}
