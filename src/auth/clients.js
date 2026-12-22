// Which program is asking for access, and where it may be sent back to.
//
// Two ways to be known, neither of which stores anything here:
//
//   Client ID Metadata Documents — the client id IS an https URL, and the
//     document at that URL says who the client is. The current way.
//   Dynamic registration (RFC 7591) — deprecated in MCP since 2026-07-28 but
//     still what many clients speak. The id handed out is the registration
//     itself, signed: registering is open to anybody who can reach the server,
//     so it must not be a way to fill the disk.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isLoopbackName } from './store.js';

const DCR_PREFIX = 'tmcp-client.';
const MAX_REDIRECTS = 10;
const MAX_URL = 500;
const MAX_DOCUMENT = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const CACHE_MS = 10 * 60 * 1000;
const MAX_FETCHES = 8;

export class ClientError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ------------------------------------------------------------ redirect URIs

// Schemes a browser would execute or open locally instead of handing over.
const UNSAFE_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'view-source:', 'ws:', 'wss:', 'ftp:']);

/**
 * https anywhere, http on this machine, or an application's own scheme
 * (cursor://…), which is how desktop clients are called back.
 */
export function validRedirect(value) {
  if (typeof value !== 'string' || value.length > MAX_URL || /[\s\\#]/.test(value) || /[^\x21-\x7e]/.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return Boolean(url.hostname);
  if (url.protocol === 'http:') return isLoopbackName(url.hostname);
  return !UNSAFE_SCHEMES.has(url.protocol) && /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

/** Exact, except that a program listening on this machine cannot know its port in advance. */
export function redirectMatches(requested, registered) {
  if (!validRedirect(requested)) return false;
  if (registered.includes(requested)) return true;
  const want = new URL(requested);
  if (want.protocol !== 'http:') return false;
  return registered.some((r) => {
    if (!validRedirect(r)) return false;
    const have = new URL(r);
    return have.protocol === 'http:' && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
  });
}

function cleanName(value, fallback) {
  const name = String(value ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 80);
  return name || fallback;
}

function redirectList(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_REDIRECTS || !value.every(validRedirect)) {
    throw new ClientError(
      'invalid_redirect_uri',
      `redirect_uris must be 1 to ${MAX_REDIRECTS} addresses: https, http on this machine, or an application's own scheme.`,
    );
  }
  return [...new Set(value)];
}

// ------------------------------------------------------ dynamic registration

const sign = (key, payload) => createHmac('sha256', key).update(payload).digest();

/** Answer a registration with an id that carries it. */
export function registerClient(key, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ClientError('invalid_client_metadata', 'The body must be a JSON object.');
  const redirects = redirectList(body.redirect_uris);
  const name = cleanName(body.client_name, 'MCP client');
  const payload = Buffer.from(JSON.stringify({ n: name, r: redirects })).toString('base64url');
  return {
    client_id: `${DCR_PREFIX}${payload}.${sign(key, payload).toString('base64url')}`,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: redirects,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

function registeredClient(key, id) {
  const [payload, mac, rest] = id.slice(DCR_PREFIX.length).split('.');
  const got = Buffer.from(mac ?? '', 'base64url');
  const want = sign(key, payload ?? '');
  if (rest !== undefined || got.length !== want.length || !timingSafeEqual(got, want)) {
    throw new ClientError('invalid_client', 'This client is not registered here. Remove the connection from the client and add it again.');
  }
  const { n, r } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  return { id, name: n, redirectUris: r, verified: null };
}

// ------------------------------------------------------- metadata documents

// Everything that is not the public internet. The URL comes from a stranger,
// and this server sits inside somebody's network.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE.addSubnet(net, bits, 'ipv4');
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const NOT_GLOBAL_V6 = new BlockList();
// Documentation, and the two ranges that wrap an IPv4 address.
for (const [net, bits] of [['2001:db8::', 32], ['2002::', 16], ['2001::', 32]]) NOT_GLOBAL_V6.addSubnet(net, bits, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !PRIVATE.check(address, 'ipv4');
  if (family === 6) return GLOBAL_V6.check(address, 'ipv6') && !NOT_GLOBAL_V6.check(address, 'ipv6');
  return false;
}

/** dns.lookup that refuses to resolve to the inside of the network. */
function publicLookup(hostname, options, callback) {
  dnsLookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    // One bad address spoils the lot: which one gets used is not ours to pick.
    if (!list.length || list.some((a) => !isPublicAddress(a.address))) {
      return callback(new Error(`${hostname} is not a public address`));
    }
    return options.all ? callback(null, list) : callback(null, list[0].address, list[0].family);
  });
}

/** Fetch a small JSON document from the public internet. No redirects. */
export function fetchPublicJson(target) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    if (isIP(url.hostname.replace(/^\[|\]$/g, ''))) { reject(new Error('an address, not a name')); return; }
    const req = httpsRequest(
      url,
      { lookup: publicLookup, agent: false, headers: { Accept: 'application/json', 'User-Agent': 'terminalmcp' } },
      (res) => {
        if (res.statusCode !== 200) { res.destroy(); reject(new Error(`answered ${res.statusCode}`)); return; }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_DOCUMENT) { res.destroy(); reject(new Error('too large')); return; }
          chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('not JSON'));
          }
        });
      },
    );
    // The whole exchange, not just silence on the socket.
    const timer = setTimeout(() => req.destroy(new Error('timed out')), FETCH_TIMEOUT_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end();
  });
}

export function isMetadataUrl(id) {
  if (typeof id !== 'string' || !id.startsWith('https://') || id.length > MAX_URL) return false;
  try {
    const url = new URL(id);
    // Only the canonical spelling: the id is compared as a string.
    return url.href === id && url.pathname !== '/' && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export class ClientDirectory {
  constructor({ key, fetchJson = fetchPublicJson, log = () => {} }) {
    this.key = key;
    this.log = log;
    this.fetchJson = fetchJson;
    this.cache = new Map();
    this.fetching = 0;
  }

  /** { id, name, redirectUris, verified }, or a ClientError. `verified` is the host that vouches for it. */
  async resolve(id) {
    if (typeof id === 'string' && id.startsWith(DCR_PREFIX)) return registeredClient(this.key(), id);
    if (!isMetadataUrl(id)) throw new ClientError('invalid_client', 'Unknown client_id.');

    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.client;

    // Anybody can ask for this, so it must not become a way to send traffic.
    if (this.fetching >= MAX_FETCHES) throw new ClientError('temporarily_unavailable', 'Too many sign-ins at once. Try again in a moment.');
    let doc;
    this.fetching++;
    try {
      doc = await this.fetchJson(id);
    } catch (err) {
      // The reason stays here: told to whoever asked, it would let anybody
      // find out from this machine which addresses answer, and how.
      this.log(`the client description at ${id} could not be read: ${err.message}`);
      throw new ClientError('invalid_client', `The client's description at ${id} could not be read. The server's log says why.`);
    } finally {
      this.fetching--;
    }
    if (doc?.client_id !== id) throw new ClientError('invalid_client', `The document at ${id} describes a different client.`);
    const host = new URL(id).host;
    const client = { id, name: cleanName(doc.client_name, host), redirectUris: redirectList(doc.redirect_uris), verified: host };
    if (this.cache.size > 100) this.cache.clear();
    this.cache.set(id, { client, until: Date.now() + CACHE_MS });
    return client;
  }
}
