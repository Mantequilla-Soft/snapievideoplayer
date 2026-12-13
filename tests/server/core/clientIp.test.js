// clientIp.js: the viewer's address, believing forwarding headers only from the
// local proxy.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { require, rootPath } from './_helpers/load.js';

const { clientIp, isTrustedProxy } = require(rootPath('clientIp.js'));

const req = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

afterEach(() => { vi.unstubAllEnvs(); });

describe('isTrustedProxy', () => {
  it('trusts loopback, IPv4 and IPv6, mapped or not', () => {
    for (const a of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1']) expect(isTrustedProxy(a)).toBe(true);
  });

  it('trusts nothing else unless listed in TRUSTED_PROXY_IPS', () => {
    expect(isTrustedProxy('10.0.0.5')).toBe(false);
    expect(isTrustedProxy('')).toBe(false);
    expect(isTrustedProxy(undefined)).toBe(false);
    vi.stubEnv('TRUSTED_PROXY_IPS', ' 10.0.0.5 , 10.0.0.6');
    expect(isTrustedProxy('10.0.0.5')).toBe(true);
    expect(isTrustedProxy('::ffff:10.0.0.6')).toBe(true);
    expect(isTrustedProxy('10.0.0.7')).toBe(false);
  });
});

describe('clientIp', () => {
  it('from the local proxy: X-Real-IP first', () => {
    expect(clientIp(req('127.0.0.1', { 'x-real-ip': ' 203.0.113.7 ', 'x-forwarded-for': '198.51.100.9' }))).toBe('203.0.113.7');
  });

  it('from the local proxy: then the LAST X-Forwarded-For entry, never a client-written earlier one', () => {
    expect(clientIp(req('127.0.0.1', { 'x-forwarded-for': '1.2.3.4, 5.6.7.8, 203.0.113.7' }))).toBe('203.0.113.7');
    expect(clientIp(req('::1', { 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
  });

  it('ignores header values that are not addresses', () => {
    expect(clientIp(req('127.0.0.1', { 'x-real-ip': 'evil', 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
    expect(clientIp(req('127.0.0.1', { 'x-forwarded-for': '203.0.113.7, junk' }))).toBe('127.0.0.1');
  });

  it('a connection from anywhere else is its own address, whatever its headers say', () => {
    const h = { 'x-real-ip': '198.51.100.9', 'x-forwarded-for': '198.51.100.9', 'cf-connecting-ip': '198.51.100.9' };
    expect(clientIp(req('203.0.113.7', h))).toBe('203.0.113.7');
    expect(clientIp(req('::ffff:203.0.113.7', h))).toBe('203.0.113.7');
  });

  it('CF-Connecting-IP only with TRUST_CF_CONNECTING_IP=true, and only from the proxy', () => {
    const h = { 'cf-connecting-ip': '198.51.100.9', 'x-real-ip': '203.0.113.7' };
    expect(clientIp(req('127.0.0.1', h))).toBe('203.0.113.7');
    vi.stubEnv('TRUST_CF_CONNECTING_IP', 'true');
    expect(clientIp(req('127.0.0.1', h))).toBe('198.51.100.9');
    expect(clientIp(req('127.0.0.1', { ...h, 'cf-connecting-ip': 'x' }))).toBe('203.0.113.7');
    expect(clientIp(req('192.0.2.1', h))).toBe('192.0.2.1');
  });

  it('a trusted proxy with no headers is the proxy itself; no socket at all is unknown', () => {
    expect(clientIp(req('127.0.0.1'))).toBe('127.0.0.1');
    expect(clientIp({ headers: {} })).toBe('unknown');
    expect(clientIp(undefined)).toBe('unknown');
  });
});
