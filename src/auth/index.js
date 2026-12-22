// Authentication for the HTTP transport.
//
// Two ways in, one result (a "principal": who is calling, and what they may do):
//
//   an access key   made on the command line, pasted into the client
//   OAuth 2.1       the client opens a browser, the person signs in with
//                   GitHub or Ervisio, and picks what the client may do
//
// For OAuth this process is both the MCP server and its authorization server.
// It has to be: GitHub knows nothing about MCP (no audience, no client
// registration), so its token could not be accepted here even if we wanted to.
// It is used once, to learn who somebody is; what the client gets is ours.
//
//   GET  /.well-known/oauth-protected-resource[/mcp]   RFC 9728
//   GET  /.well-known/oauth-authorization-server       RFC 8414
//   POST /oauth/register      RFC 7591, for clients without a metadata document
//   GET  /oauth/authorize     -> login page
//   POST /oauth/login         -> GitHub or Ervisio
//   GET  /oauth/callback/:provider
//   GET  /oauth/consent, POST /oauth/consent -> back to the client with a code
//   POST /oauth/token         code or refresh token -> access token
//   POST /oauth/revoke        RFC 7009

import { createHash, timingSafeEqual } from 'node:crypto';
import { hostname } from 'node:os';
import { LEVELS, expandLevels, grantableFolders, intersectLevels, limitRights, mayUse, normaliseLevels, normaliseMachines } from '../access.js';
import { ClientDirectory, ClientError, redirectMatches, registerClient } from './clients.js';
import { consentPage, loginPage, messagePage } from './pages.js';
import { Provider } from './providers.js';
import { AuthStore, isLoopbackName, randomToken, sha256, whoIs } from './store.js';

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
// A client that never got the answer to a refresh asks again with the old
// token. Inside this window that is a retry; after it, it is a stolen copy.
const REFRESH_GRACE_MS = 60 * 1000;
const MAX_PENDING = 500;
const MAX_BODY = 64 * 1024;
const BODY_TIMEOUT_MS = 10 * 1000;
const TOUCH_EVERY_MS = 60 * 1000;
const PROXY_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-host', 'forwarded'];

class OAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const s256 = (text) => createHash('sha256').update(text).digest('base64url');

function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

/** One value per name: a repeated parameter is an attempt at something. */
function single(params, name) {
  const all = params.getAll(name);
  if (all.length > 1) throw new OAuthError('invalid_request', `"${name}" is repeated.`);
  return all[0] ?? '';
}

export class Authenticator {
  constructor({
    store = new AuthStore(), mcpPath = '/mcp', ssePath = '/sse', log = () => {}, audit = () => {},
    defaultFolder = null, privatePaths = [store.home], fetch: fetchImpl, fetchJson,
  } = {}) {
    this.store = store;
    this.mcpPath = mcpPath;
    this.ssePath = ssePath;
    this.log = log;
    this.audit = audit;
    this.fetch = fetchImpl;
    // Where somebody with the whole machine sends a client that may not have it.
    this.defaultFolder = defaultFolder;
    this.privatePaths = privatePaths;
    // The address of a running tunnel, when it is not in the settings.
    this.tunnelUrl = null;
    this.clients = new ClientDirectory({ key: () => this.store.state().key, log, ...(fetchJson ? { fetchJson } : {}) });
    // Sign-ins under way and codes not redeemed yet. In memory: both are gone
    // in minutes, and a restart in the middle of a login means starting over.
    this.requests = new Map();
    this.codes = new Map();
    this.used = new Map();
    this.lastTouch = 0;
    this.lastProblem = null;
    // Writes the state file the first time, so that its key is settled.
    this.store.updateState(() => {});
  }

  // ------------------------------------------------------------- addresses

  /**
   * The address this request came to, as `https://host` — or null for one that
   * OAuth cannot work on: plain http across a network.
   *
   * Host is the caller's word, so it only ever picks between addresses that
   * are ours to begin with.
   */
  baseFor(req) {
    const settings = this.store.settings();
    const host = String(req.headers.host ?? '').toLowerCase();
    const known = [settings?.publicUrl, this.tunnelUrl].filter(Boolean);
    const match = known.find((u) => new URL(u).host === host);
    if (match) return match;
    // A proxy that rewrites Host: the request did not start on this machine.
    if (known.length && PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) return known[0];
    try {
      const url = new URL(`http://${host}`);
      if (url.host === host && isLoopbackName(url.hostname)) return url.origin;
    } catch {
      /* not a host */
    }
    return null;
  }

  /** Addresses whose pages may call this server from a browser. */
  ownOrigins() {
    let publicUrl = null;
    try { publicUrl = this.store.settings()?.publicUrl; } catch { /* reported by authenticate() */ }
    return [publicUrl, this.tunnelUrl].filter(Boolean);
  }

  providers() {
    const settings = this.store.settings();
    return Object.entries(settings?.providers ?? {}).map(
      ([name, p]) => new Provider(name, p, this.fetch ? { fetch: this.fetch } : {}),
    );
  }

  // --------------------------------------------------------- who is calling

  /** { principal } or { problem: 'missing' | 'invalid' }. */
  authenticate(req) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header) return { problem: 'missing' };
    const m = /^Bearer +([\x21-\x7e]+) *$/i.exec(header);
    if (!m) return { problem: 'invalid' };
    let principal = null;
    try {
      principal = this._principalOf(m[1]);
    } catch (err) {
      // Broken settings: nobody gets in until they are fixed.
      if (this.lastProblem !== err.message) this.log(`authentication is unavailable: ${err.message}`);
      this.lastProblem = err.message;
      return { problem: 'invalid' };
    }
    this.lastProblem = null;
    return principal ? { principal } : { problem: 'invalid' };
  }

  _principalOf(secret) {
    const settings = this.store.settings();
    if (!settings) return null;
    const state = this.store.state();
    const hash = sha256(secret);
    const now = Date.now();

    const token = state.tokens.find((t) => t.hash === hash);
    if (token) {
      if (token.expiresAt && token.expiresAt <= now) return null;
      const person = settings.people.find((p) => p.name === token.person);
      if (!person) return null;
      this._touch(token.id, now);
      return {
        user: person.name,
        realm: person.uid,
        ...this._reach([person], token),
        folders: this._foldersOf(person),
        client: token.name,
        via: 'key',
        id: token.id,
      };
    }

    const grant = state.grants.find((g) => g.access.some((a) => a.hash === hash && a.expiresAt > now));
    if (!grant || (grant.expiresAt && grant.expiresAt <= now)) return null;
    // Asked again on every request: taking somebody off the list, or a
    // permission off somebody, must not wait for a token to run out.
    const who = this._whoIs(settings, grant.identity);
    if (!who) return null;
    this._touch(grant.id, now);
    return {
      user: who.user,
      realm: who.person?.uid,
      ...this._reach(who.rules, grant),
      folders: who.folders,
      client: grant.clientName,
      via: grant.identity.provider,
      id: grant.id,
    };
  }

  /** What a key or a login comes to, given the rules its owner is under today. */
  _reach(rules, given) {
    const rights = this.store.hub ? limitRights(rules, given) : null;
    const all = rights ?? rules.map((r) => ({ levels: intersectLevels(given.levels, r.levels) }));
    return {
      levels: LEVELS.filter((l) => all.some((r) => r.levels.includes(l))),
      ...(rights ? { rights } : {}),
      // In two organizations, one that lets them look and one that lets them
      // write: each in its own folders.
      ...(rules.length > 1 && !rules.some((r) => r.levels.includes('shell')) ? { writable: rules.filter((r) => expandLevels(r.levels).includes('files')).flatMap((r) => r.folders) } : {}),
    };
  }

  /** Who an account is here, with the folders its weaker clients see. */
  _whoIs(settings, identity) {
    const who = whoIs(settings, identity);
    return who?.person ? { ...who, folders: this._foldersOf(who.person) } : who;
  }

  /** On a hub, the names of the machines somebody may use. Null elsewhere. */
  _machinesFor(who) {
    if (!this.store.hub) return null;
    return this.store.state().machines.map((m) => m.name).filter((n) => mayUse(who.machines, n));
  }

  /** Which machines those names stand for right now. */
  _hashesOf(names) {
    const wanted = new Set(normaliseMachines(names));
    return Object.fromEntries(this.store.state().machines.filter((m) => wanted.has(m.name.toLowerCase())).map((m) => [m.name.toLowerCase(), m.hash]));
  }

  /**
   * The folders a client of this person sees when it is not given `shell`.
   * Somebody with `shell` has no list of their own to begin with, and "none"
   * would make every weaker client useless, so it is the server's folder.
   */
  _foldersOf(person) {
    if (person.folders.length || !this.defaultFolder || !person.levels.includes('shell')) return person.folders;
    return [this.defaultFolder];
  }

  /** "Last used", written at most once a minute rather than on every call. */
  _touch(id, now) {
    this.used.set(id, now);
    if (now - this.lastTouch < TOUCH_EVERY_MS) return;
    this.lastTouch = now;
    setImmediate(() => {
      const used = new Map(this.used);
      this.used.clear();
      try {
        this.store.updateState((s) => {
          for (const item of [...s.tokens, ...s.grants]) if (used.has(item.id)) item.lastUsedAt = used.get(item.id);
        });
      } catch (err) {
        this.log(`could not record last use: ${err.message}`);
      }
    });
  }

  /** The WWW-Authenticate value that sends a client to the login, if there is one. */
  challenge(req, problem, path) {
    const parts = [];
    let base = null;
    let oauth = false;
    try {
      base = this.baseFor(req);
      oauth = this.providers().length > 0;
    } catch { /* broken settings: no login to offer */ }
    if (base && oauth) {
      parts.push(`resource_metadata="${base}/.well-known/oauth-protected-resource${path === this.ssePath ? this.ssePath : this.mcpPath}"`);
      parts.push(`scope="${LEVELS.join(' ')}"`);
    } else {
      parts.push('realm="terminalmcp"');
    }
    if (problem === 'invalid') parts.push('error="invalid_token"', 'error_description="Unknown, expired or revoked"');
    return `Bearer ${parts.join(', ')}`;
  }

  _place() {
    return this.store.hub ? `the hub on ${hostname()}` : hostname();
  }

  // ----------------------------------------------------------------- routes

  /** Serve an OAuth request. Returns false when the path is not one of ours. */
  async handle(req, res, url) {
    const path = url.pathname;
    if (!path.startsWith('/.well-known/oauth-') && !path.startsWith('/oauth/')) return false;
    let base;
    let providers;
    try {
      base = this.baseFor(req);
      providers = this.providers();
    } catch (err) {
      this.log(`login is unavailable: ${err.message}`);
      this._json(res, 503, { error: 'temporarily_unavailable' });
      return true;
    }
    if (!base || !providers.length) {
      this._json(res, 404, {
        error: 'not_found',
        error_description: providers.length
          ? 'Signing in needs the public https address of this server, or a loopback one.'
          : 'No sign-in is configured here; use an access key.',
      });
      return true;
    }

    try {
      if (path.startsWith('/.well-known/')) return this._metadata(res, path, base);
      const route = `${req.method} ${path}`;
      if (route === 'GET /oauth/authorize') await this._authorize(req, res, url, base, providers);
      else if (route === 'POST /oauth/login') await this._login(req, res, base, providers);
      else if (req.method === 'GET' && path.startsWith('/oauth/callback/')) await this._callback(req, res, url, path.slice(16), providers);
      else if (route === 'GET /oauth/consent') this._consent(req, res, url, providers);
      else if (route === 'POST /oauth/consent') await this._decide(req, res, base);
      else if (route === 'POST /oauth/token') await this._token(req, res);
      else if (route === 'POST /oauth/register') await this._register(req, res);
      else if (route === 'POST /oauth/revoke') await this._revoke(req, res);
      else this._json(res, 404, { error: 'not_found' });
    } catch (err) {
      if (!(err instanceof OAuthError) && !(err instanceof ClientError)) throw err;
      if (['/oauth/token', '/oauth/register', '/oauth/revoke'].includes(path)) {
        this._json(res, err.status ?? 400, { error: err.code, error_description: err.message });
      } else {
        messagePage(res, err.status ?? 400, 'This cannot continue', err.message);
      }
    }
    return true;
  }

  _metadata(res, path, base) {
    const open = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    const prefix = '/.well-known/oauth-protected-resource';
    if (path === prefix || path === prefix + this.mcpPath || path === prefix + this.ssePath) {
      this._json(res, 200, {
        resource: base + (path === prefix ? this.mcpPath : path.slice(prefix.length)),
        authorization_servers: [base],
        scopes_supported: LEVELS,
        bearer_methods_supported: ['header'],
        resource_name: this.store.hub ? 'TerminalMCP hub' : `TerminalMCP on ${hostname()}`,
      }, open);
      return true;
    }
    if (path === '/.well-known/oauth-authorization-server') {
      this._json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        revocation_endpoint: `${base}/oauth/revoke`,
        scopes_supported: LEVELS,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      }, open);
      return true;
    }
    this._json(res, 404, { error: 'not_found' }, open);
    return true;
  }

  async _register(req, res) {
    let body;
    try {
      body = JSON.parse(await this._body(req));
    } catch (err) {
      if (err instanceof OAuthError) throw err;
      throw new OAuthError('invalid_client_metadata', 'The body must be JSON.');
    }
    this._json(res, 201, registerClient(this.store.state().key, body));
  }

  // --------------------------------------------------------------- sign-in

  async _authorize(req, res, url, base, providers) {
    // The provider comes back to 127.0.0.1, and a cookie set for "localhost"
    // would not come along. So the browser moves there before it gets one.
    const here = new URL(base);
    if (here.protocol === 'http:' && here.hostname !== '127.0.0.1') {
      here.hostname = '127.0.0.1';
      this._redirect(res, `${here.origin}${url.pathname}${url.search}`);
      return;
    }

    const q = url.searchParams;
    // Until client and redirect_uri are known to belong together, an error is
    // shown here: sending it on would make this server an open redirect.
    const client = await this.clients.resolve(single(q, 'client_id'));
    const asked = single(q, 'redirect_uri');
    const redirectUri = asked || (client.redirectUris.length === 1 ? client.redirectUris[0] : '');
    if (!redirectMatches(redirectUri, client.redirectUris)) {
      throw new OAuthError('invalid_request', 'The address to go back to (redirect_uri) is not one this client registered.');
    }

    const state = q.getAll('state')[0] ?? '';
    const resource = single(q, 'resource');
    let problem = null;
    if (single(q, 'response_type') !== 'code') problem = ['unsupported_response_type', 'response_type must be "code"'];
    else if (single(q, 'code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(single(q, 'code_challenge'))) {
      problem = ['invalid_request', 'PKCE with code_challenge_method=S256 is required'];
    } else if (resource && !this._ownResource(resource, base)) problem = ['invalid_target', `this server is ${base}${this.mcpPath}`];
    else if (state.length > 4096) problem = ['invalid_request', 'state is too long'];
    if (problem) {
      this._backToClient(res, { redirectUri, state, base }, { error: problem[0], error_description: problem[1] });
      return;
    }

    this._sweep(this.requests);
    const id = randomToken();
    this.requests.set(id, {
      expiresAt: Date.now() + REQUEST_TTL_MS,
      browser: null,
      base, client, redirectUri, state,
      redirectGiven: Boolean(asked),
      challenge: single(q, 'code_challenge'),
      // No scope asked for means no opinion: the person decides anyway.
      wanted: normaliseLevels(single(q, 'scope')),
    });

    this._bind(res, id);
    loginPage(res, { request: id, client, redirectUri, providers, machine: this._place() });
  }

  _ownResource(resource, base) {
    let url;
    try { url = new URL(resource); } catch { return false; }
    if (url.search || url.hash) return false;
    // The authorize step may have moved from localhost to 127.0.0.1.
    const mine = new URL(base);
    const sameHost = url.origin === mine.origin
      || (url.protocol === 'http:' && mine.protocol === 'http:' && isLoopbackName(url.hostname) && url.port === mine.port);
    return sameHost && ['', this.mcpPath, this.ssePath].includes(url.pathname.replace(/\/+$/, ''));
  }

  async _login(req, res, base, providers) {
    const form = await this._form(req, base);
    const request = this._pending(req, single(form, 'request'));
    const provider = providers.find((p) => p.name === single(form, 'provider'));
    if (!provider) throw new OAuthError('invalid_request', 'Unknown sign-in.');

    const verifier = randomToken();
    // Overwritten by a second click: only the latest attempt can come back.
    request.upstream = {
      provider: provider.name,
      state: randomToken(),
      verifier,
      redirectUri: `${request.base}/oauth/callback/${provider.name}`,
      needOrgs: this.store.settings().orgs.some((o) => o.provider === provider.name),
    };
    this._redirect(res, provider.authorizeUrl({ ...request.upstream, challenge: s256(verifier) }));
  }

  async _callback(req, res, url, name, providers) {
    const state = single(url.searchParams, 'state');
    const entry = [...this.requests].find(([, r]) => r.upstream && r.upstream.provider === name && sameText(r.upstream.state, state));
    const provider = providers.find((p) => p.name === name);
    if (!entry || !provider) throw new OAuthError('invalid_request', 'This sign-in has expired or was already used. Start again from the client.');
    const id = entry[0];
    const request = this._pending(req, id);
    const { upstream } = request;
    request.upstream = null;

    if (single(url.searchParams, 'error')) {
      this.requests.delete(id);
      this._backToClient(res, request, { error: 'access_denied', error_description: 'The sign-in was cancelled.' });
      return;
    }

    let identity;
    try {
      identity = await provider.identify({ ...upstream, code: single(url.searchParams, 'code') });
    } catch (err) {
      this.log(`sign-in with ${provider.label} failed: ${err.message}`);
      throw new OAuthError('server_error', `The sign-in with ${provider.label} did not work: ${err.message}. The server's log says the same.`, 502);
    }

    // Only the organizations the settings ask about: the others are not ours to keep.
    const relevant = new Set(this.store.settings().orgs.filter((o) => o.provider === name).map((o) => o.org.toLowerCase()));
    identity = { ...identity, orgs: identity.orgs.filter((o) => relevant.has(o)) };

    this._pinAccount(identity);
    const who = this._whoIs(this.store.settings(), identity);
    const label = `${identity.login} (id ${identity.id}) on ${provider.label}`;
    if (!who || !who.levels.length) {
      this.log(`refused: ${label} is not on the list`);
      this.audit({ event: 'login_refused', account: label, client: request.client.name });
      throw new OAuthError(
        'access_denied',
        `You are signed in as ${label}, and that account may not use this machine. To change that, its owner runs "${this.store.command} setup".`,
        403,
      );
    }
    request.identity = identity;
    request.providerLabel = provider.label;
    // From here on it takes a new cookie, which only the browser that has just
    // signed in receives. Whoever started this sign-in and planted theirs there
    // must not be the one to answer the question on the next page.
    this._bind(res, id);
    this._redirect(res, `${request.base}/oauth/consent?request=${encodeURIComponent(id)}`);
  }

  /**
   * An account that setup could only write down by login name gets its id the
   * first time it signs in. From then on the name does not matter.
   */
  _pinAccount(identity) {
    const same = (p) => {
      const account = p.accounts?.[identity.provider];
      return account && (account.id === null || account.id === undefined)
        && String(account.login ?? '').toLowerCase() === identity.login.toLowerCase();
    };
    if (!this.store.settings().people.some(same)) return;
    this.store.updateSettings((s) => {
      for (const p of s.people) if (same(p)) p.accounts[identity.provider] = { id: identity.id, login: identity.login };
    });
    this.log(`${identity.login} on ${identity.provider} is now known by its id, ${identity.id}`);
  }

  // --------------------------------------------------------------- consent

  _consent(req, res, url, providers) {
    const id = single(url.searchParams, 'request');
    const request = this._pending(req, id);
    const who = request.identity && this._whoIs(this.store.settings(), request.identity);
    if (!who) throw new OAuthError('invalid_request', 'Sign in first.');
    const days = this.store.settings().sessionDays;
    const offered = expandLevels(who.levels);
    consentPage(res, {
      request: id,
      client: request.client,
      redirectUri: request.redirectUri,
      login: request.identity.login,
      providerLabel: request.providerLabel ?? providers[0].label,
      machine: this._place(),
      offered,
      preset: request.wanted.length ? intersectLevels(offered, request.wanted) : offered.filter((l) => l === 'read'),
      folders: grantableFolders(who.folders, this.privatePaths),
      machines: this._machinesFor(who),
      until: days ? `${days} day${days === 1 ? '' : 's'}, or until revoked` : 'Until revoked',
    });
  }

  async _decide(req, res, base) {
    const form = await this._form(req, base);
    const id = single(form, 'request');
    const request = this._pending(req, id);
    const who = request.identity && this._whoIs(this.store.settings(), request.identity);
    if (!who) throw new OAuthError('invalid_request', 'Sign in first.');
    const mine = this._machinesFor(who);
    const ticked = (mine ?? []).filter((n) => form.getAll('machine').includes(n));
    if (mine?.length && !ticked.length && single(form, 'decision') === 'allow') {
      throw new OAuthError('invalid_request', 'Choose at least one machine: go back and tick it.');
    }
    // All of them means just that, with the ones to come.
    const machines = !mine || ticked.length === mine.length ? who.machines : normaliseMachines(ticked);
    this.requests.delete(id);

    const levels = intersectLevels(normaliseLevels(form.getAll('level')), who.levels);
    if (single(form, 'decision') !== 'allow' || !levels.length) {
      this._backToClient(res, request, { error: 'access_denied', error_description: 'Access was not granted.' });
      return;
    }
    this._sweep(this.codes);
    const code = randomToken('tmcp_c_');
    this.codes.set(sha256(code), {
      expiresAt: Date.now() + CODE_TTL_MS,
      clientId: request.client.id,
      clientName: request.client.name,
      redirectUri: request.redirectUri,
      redirectGiven: request.redirectGiven,
      challenge: request.challenge,
      identity: request.identity,
      levels,
      machines,
      // By more than their names: until this is used, one may be taken out
      // and another one come in under the same name.
      hashes: this._hashesOf(machines),
      grantId: null,
    });
    this._backToClient(res, request, { code });
  }

  // ---------------------------------------------------------------- tokens

  async _token(req, res) {
    const form = await this._form(req);
    const type = single(form, 'grant_type');
    if (type === 'authorization_code') this._json(res, 200, this._redeemCode(form));
    else if (type === 'refresh_token') this._json(res, 200, this._refresh(form));
    else throw new OAuthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
  }

  _redeemCode(form) {
    const key = sha256(single(form, 'code'));
    const code = this.codes.get(key);
    const invalid = () => new OAuthError('invalid_grant', 'The code is wrong, expired or already used.');
    if (!code) throw invalid();
    if (code.grantId) {
      // Used twice: one of the two is not the client. Neither keeps access.
      this.codes.delete(key);
      this.store.revoke(code.grantId);
      this.log(`a sign-in code of ${code.clientName} was used twice; that connection is revoked`);
      this.audit({ event: 'code_reused', client: code.clientName });
      throw invalid();
    }
    if (code.expiresAt <= Date.now()) { this.codes.delete(key); throw invalid(); }
    if (single(form, 'client_id') !== code.clientId) throw invalid();
    const redirectUri = single(form, 'redirect_uri');
    if ((code.redirectGiven || redirectUri) && redirectUri !== code.redirectUri) throw invalid();
    const verifier = single(form, 'code_verifier');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !sameText(s256(verifier), code.challenge)) throw invalid();

    const hashes = this._hashesOf(code.machines);
    const machines = normaliseMachines(code.machines).filter((n) => n === '*' || hashes[n] === code.hashes[n]);
    if (!machines.length) throw invalid();

    const now = Date.now();
    const days = this.store.settings()?.sessionDays ?? 1;
    const grant = {
      id: sha256(randomToken()).slice(0, 8),
      clientId: code.clientId,
      clientName: code.clientName,
      identity: { provider: code.identity.provider, id: code.identity.id, login: code.identity.login, orgs: code.identity.orgs },
      levels: code.levels,
      ...(this.store.hub ? { machines } : {}),
      createdAt: now,
      expiresAt: days ? now + days * 86400000 : null,
      lastUsedAt: now,
      access: [],
      refresh: [],
      spent: [],
    };
    const reply = this._issue(grant, now);
    this.store.updateState((s) => { s.grants.push(grant); });
    // Kept until it expires, so that a second use can be recognised.
    code.grantId = grant.id;
    this.log(`${grant.identity.login} (${grant.identity.provider}) connected ${grant.clientName}: ${grant.levels.join(', ')}`);
    this.audit({ event: 'login', account: `${grant.identity.provider}:${grant.identity.id}`, login: grant.identity.login, client: grant.clientName, levels: grant.levels });
    return reply;
  }

  _refresh(form) {
    const hash = sha256(single(form, 'refresh_token'));
    const clientId = single(form, 'client_id');
    const now = Date.now();
    const invalid = () => new OAuthError('invalid_grant', 'The refresh token is wrong, expired or revoked. Sign in again.');
    let stolen = null;
    const reply = this.store.updateState((s) => {
      const grant = s.grants.find((g) => g.refresh.includes(hash) || g.spent.some((r) => r.hash === hash));
      if (!grant || grant.clientId !== clientId) return null;
      const spent = grant.spent.find((r) => r.hash === hash);
      if (spent && spent.until <= now) {
        s.grants = s.grants.filter((g) => g !== grant);
        stolen = grant;
        return null;
      }
      if (!this._whoIs(this.store.settings(), grant.identity)) return null;
      return this._issue(grant, now, spent ? null : hash);
    });
    if (stolen) {
      this.log(`an old refresh token of ${stolen.clientName} was presented again; that connection is revoked`);
      this.audit({ event: 'refresh_reused', client: stolen.clientName, login: stolen.identity.login });
    }
    if (!reply) throw invalid();
    return reply;
  }

  /**
   * New tokens for a grant, in exchange for refresh token `spend`.
   *
   * A grant can hold a few live refresh tokens at once: when two processes of
   * the same client refresh together, both answers are good, and neither may
   * sign the other out.
   */
  _issue(grant, now, spend = null) {
    const access = randomToken('tmcp_a_');
    const refresh = randomToken('tmcp_r_');
    const ttl = grant.expiresAt ? Math.min(ACCESS_TTL_MS, grant.expiresAt - now) : ACCESS_TTL_MS;
    // The access tokens before this one stay good until they expire: a request
    // that is already on its way must not fail because of a refresh.
    grant.access = [...grant.access.filter((a) => a.expiresAt > now), { hash: sha256(access), expiresAt: now + ttl }].slice(-5);
    if (spend) grant.spent = [...grant.spent, { hash: spend, until: now + REFRESH_GRACE_MS }].slice(-50);
    grant.refresh = [...grant.refresh.filter((h) => h !== spend), sha256(refresh)].slice(-5);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(1, Math.floor(ttl / 1000)),
      refresh_token: refresh,
      scope: grant.levels.join(' '),
    };
  }

  async _revoke(req, res) {
    const form = await this._form(req);
    const hash = sha256(single(form, 'token'));
    this.store.updateState((s) => {
      s.grants = s.grants.filter((g) => !g.refresh.includes(hash) && !g.access.some((a) => a.hash === hash));
    });
    // The same answer whether or not it existed (RFC 7009).
    this._json(res, 200, {});
  }

  // --------------------------------------------------------------- plumbing

  /** Tie a request to the browser this response goes to, and to no other. */
  _bind(res, id) {
    const request = this.requests.get(id);
    const cookie = randomToken();
    request.browser = sha256(cookie);
    const secure = request.base.startsWith('https:');
    // __Host-: not to be set by a neighbouring subdomain. It needs https.
    res.setHeader(
      'Set-Cookie',
      `${this._cookieName(request, id)}=${cookie}; Path=${secure ? '/; Secure' : '/oauth'}; HttpOnly; SameSite=Lax; Max-Age=${REQUEST_TTL_MS / 1000}`,
    );
  }

  /** One per request, so that two sign-ins at once do not get in each other's way. */
  _cookieName(request, id) {
    return `${request.base.startsWith('https:') ? '__Host-' : ''}tmcp_${sha256(id).slice(0, 12)}`;
  }

  _pending(req, id) {
    this._sweep(this.requests);
    const request = this.requests.get(id);
    const cookie = request ? this._cookie(req, this._cookieName(request, id)) : null;
    // Bound to the browser that started it, or a link could sign somebody in
    // on behalf of a client they have never seen.
    if (!request || !cookie || !sameText(sha256(cookie), request.browser)) {
      throw new OAuthError('invalid_request', 'This sign-in has expired, or was started in another browser. Start again from the client.');
    }
    return request;
  }

  _cookie(req, name) {
    const found = String(req.headers.cookie ?? '').split(/;\s*/).filter((c) => c.startsWith(`${name}=`));
    // Two with the same name: one of them is not ours, and there is no telling which.
    return found.length === 1 ? found[0].slice(name.length + 1) : null;
  }

  _sweep(map) {
    const now = Date.now();
    for (const [key, v] of map) if (v.expiresAt <= now) map.delete(key);
    while (map.size >= MAX_PENDING) map.delete(map.keys().next().value);
  }

  async _body(req) {
    const chunks = [];
    let size = 0;
    // Nobody has shown who they are yet, so nobody gets to take their time.
    const timer = setTimeout(() => req.destroy(), BODY_TIMEOUT_MS);
    try {
      for await (const c of req) {
        size += c.length;
        if (size > MAX_BODY) throw new OAuthError('invalid_request', 'The request is too large.', 413);
        chunks.push(c);
      }
    } finally {
      clearTimeout(timer);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  /** A form post. With `origin`, one that must come from our own page. */
  async _form(req, origin = null) {
    if (origin !== null && req.headers.origin !== origin) {
      throw new OAuthError('invalid_request', 'This form was not sent from this page.', 403);
    }
    if (!/^application\/x-www-form-urlencoded\b/i.test(String(req.headers['content-type'] ?? ''))) {
      throw new OAuthError('invalid_request', 'Send application/x-www-form-urlencoded.', 415);
    }
    return new URLSearchParams(await this._body(req));
  }

  _backToClient(res, { redirectUri, state, base }, params) {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries({ ...params, state, iss: base })) if (v) url.searchParams.set(k, v);
    this._redirect(res, url.toString());
  }

  _redirect(res, location) {
    // 303, so that a browser arriving with a POST leaves with a GET.
    res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Length': 0 });
    res.end();
  }

  _json(res, status, body, headers = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(text);
  }
}
