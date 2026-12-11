import { describe, it, expect } from 'vitest';
import { isPrivateOrLoopbackIp, validateTargetUrl } from '../src/validate';

describe('validateTargetUrl', () => {
  it('accepts a normal https url', () => {
    const r = validateTargetUrl('https://example.com/robots.txt');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.url.href).toBe('https://example.com/robots.txt');
  });

  it('accepts http on the default port', () => {
    expect(validateTargetUrl('http://example.com/').ok).toBe(true);
  });

  it('rejects a missing url', () => {
    expect(validateTargetUrl(null).ok).toBe(false);
    expect(validateTargetUrl('').ok).toBe(false);
  });

  it('rejects an unparseable url', () => {
    expect(validateTargetUrl('not a url').ok).toBe(false);
  });

  it('rejects non-http(s) protocols', () => {
    for (const u of ['ftp://example.com/', 'file:///etc/passwd', 'gopher://x/']) {
      expect(validateTargetUrl(u).ok).toBe(false);
    }
  });

  it('rejects non-default ports (port-scan guard)', () => {
    expect(validateTargetUrl('http://example.com:8080/').ok).toBe(false);
    expect(validateTargetUrl('https://example.com:22/').ok).toBe(false);
    // explicit default ports are fine
    expect(validateTargetUrl('http://example.com:80/').ok).toBe(true);
    expect(validateTargetUrl('https://example.com:443/').ok).toBe(true);
  });

  it('rejects localhost and loopback (SSRF guard)', () => {
    for (const u of [
      'http://localhost/',
      'http://127.0.0.1/',
      'http://127.5.5.5/',
      'http://[::1]/',
      'http://0.0.0.0/',
    ]) {
      expect(validateTargetUrl(u).ok).toBe(false);
    }
  });

  it('rejects private and link-local ranges (SSRF guard)', () => {
    for (const u of [
      'http://10.0.0.1/',
      'http://192.168.1.1/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://169.254.169.254/', // cloud metadata
      'http://[fc00::1]/',
      'http://[fe80::1]/',
    ]) {
      expect(validateTargetUrl(u).ok).toBe(false);
    }
  });

  it('allows public 172 addresses outside the private block', () => {
    expect(validateTargetUrl('http://172.32.0.1/').ok).toBe(true);
  });

  it('rejects internal-only hostnames', () => {
    for (const u of [
      'http://printer.local/',
      'http://metadata.google.internal/',
      'http://service.internal/',
    ]) {
      expect(validateTargetUrl(u).ok).toBe(false);
    }
  });

  it('rejects trailing-dot and subdomain localhost/internal bypasses', () => {
    for (const u of [
      'http://localhost./',
      'http://localhost../',
      'http://foo.localhost/',
      'http://foo.localhost./',
      'http://printer.local./',
      'http://metadata.google.internal./',
      'http://./',
    ]) {
      expect(validateTargetUrl(u).ok).toBe(false);
    }
  });

  it('rejects IPv6 loopback, mapped/compatible/NAT64 embedded private IPv4, multicast, and discard', () => {
    for (const u of [
      'http://[::]/',
      'http://[0:0:0:0:0:0:0:1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[::ffff:192.168.1.1]/',
      'http://[::ffff:172.16.0.1]/',
      'http://[::127.0.0.1]/',
      'http://[::7f00:1]/',
      'http://[::ffff:0:127.0.0.1]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[64:ff9b::127.0.0.1]/',
      'http://[64:ff9b:1::1]/',
      'http://[fd12:3456::1]/',
      'http://[febf::1]/',
      'http://[ff02::1]/',
      'http://[100::1]/',
    ]) {
      expect(validateTargetUrl(u).ok, `expected ${u} to be blocked`).toBe(false);
    }
  });

  it('allows public IPv6 addresses', () => {
    expect(validateTargetUrl('http://[2606:4700:4700::1111]/').ok).toBe(true);
  });
});

describe('isPrivateOrLoopbackIp', () => {
  it('blocks private, loopback, link-local, multicast, and embedded private IPv4 forms', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.0.1',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      'fc00::1',
      'fd00::1',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
      '100::1',
    ]) {
      expect(isPrivateOrLoopbackIp(ip), `expected ${ip} to be private/loopback`).toBe(true);
    }
  });

  it('allows public IPv4 and IPv6 addresses (including public embedded IPv4)', () => {
    for (const ip of [
      '93.184.216.34',
      '1.1.1.1',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '64:ff9b::8.8.8.8',
    ]) {
      expect(isPrivateOrLoopbackIp(ip), `expected ${ip} to be public`).toBe(false);
    }
  });
});
