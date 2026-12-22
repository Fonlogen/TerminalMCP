// Signing in with somebody else's account system.
//
// GitHub and ErvisioRepo speak the same dialect (ErvisioRepo implements
// GitHub's OAuth endpoints and REST API on purpose), so there is one client
// and two sets of addresses.
//
// The provider is asked exactly one question: who is this? The answer is a
// numeric id, because a login name can be given up and picked up by somebody
// else. The token that carried the question is handed back right after, and
// never stored: signing in here gives this machine no access to anybody's
// repositories.

import { resolveSecret } from '../plugins.js';

const PRESETS = {
  github: {
    label: 'GitHub',
    web: 'https://github.com',
    api: 'https://api.github.com',
    // No scope at all is enough for GitHub to say who somebody is.
    scope: '',
    orgScope: 'read:org',
    registerUrl: 'https://github.com/settings/applications/new',
  },
  ervisio: {
    label: 'Ervisio',
    web: 'https://git.ervisio.app',
    api: 'https://git.ervisio.app/api/v3',
    // Always spelled out: an empty scope means "the defaults" to ErvisioRepo,
    // and those include writing to repositories.
    scope: 'read:user',
    orgScope: 'read:user read:org',
    registerUrl: 'https://git.ervisio.app/settings?section=oauth-apps&app=new',
  },
};

const TIMEOUT_MS = 10000;
const HEADERS = { Accept: 'application/json', 'User-Agent': 'terminalmcp' };

/** `settings.baseUrl` points at a GitHub Enterprise or a self-hosted ErvisioRepo. */
export function providerInfo(name, settings = {}) {
  const preset = PRESETS[name];
  if (!preset) throw new Error(`Unknown provider "${name}"`);
  if (!settings.baseUrl) return { name, ...preset };
  const web = String(settings.baseUrl).replace(/\/+$/, '');
  return {
    name,
    ...preset,
    label: `${preset.label} (${new URL(web).host})`,
    web,
    api: `${web}/api/v3`,
    registerUrl: preset.registerUrl.replace(preset.web, web),
  };
}

export class Provider {
  constructor(name, settings, { fetch: fetchImpl = globalThis.fetch } = {}) {
    Object.assign(this, providerInfo(name, settings));
    this.clientId = settings.clientId;
    this.clientSecret = resolveSecret(settings.clientSecret);
    this.fetch = fetchImpl;
  }

  authorizeUrl({ redirectUri, state, challenge, needOrgs }) {
    const url = new URL(`${this.web}/login/oauth/authorize`);
    url.search = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: needOrgs ? this.orgScope : this.scope,
      // Whoever is refused with the wrong account can pick the right one.
      prompt: 'select_account',
    }).toString();
    return url.toString();
  }

  /** Code in, identity out: { id, login, orgs }. */
  async identify({ code, redirectUri, verifier, needOrgs }) {
    if (!this.clientSecret) throw new Error(`the ${this.label} client secret is not set`);
    const reply = await this._json(`${this.web}/login/oauth/access_token`, {
      method: 'POST',
      headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    // Both answer 200 with an error inside.
    if (typeof reply?.access_token !== 'string') {
      throw new Error(reply?.error_description || reply?.error || 'no access token in the reply');
    }

    const token = reply.access_token;
    try {
      const headers = { ...HEADERS, Authorization: `Bearer ${token}` };
      const user = await this._json(`${this.api}/user`, { headers });
      if (!Number.isSafeInteger(user?.id) || typeof user.login !== 'string') throw new Error('the reply does not say who the user is');
      const orgs = [];
      for (let page = 1; needOrgs && page <= 10; page++) {
        const list = await this._json(`${this.api}/user/orgs?per_page=100&page=${page}`, { headers });
        if (!Array.isArray(list)) throw new Error('the list of organizations could not be read');
        orgs.push(...list.map((o) => String(o.login).toLowerCase()));
        if (list.length < 100) break;
      }
      return { provider: this.name, id: user.id, login: user.login, orgs };
    } finally {
      await this._forget(token);
    }
  }

  /** The account behind a login name, for setup. Null when there is none. */
  static async lookup(name, settings, login, fetchImpl = globalThis.fetch) {
    const info = providerInfo(name, settings);
    const res = await fetchImpl(`${info.api}/users/${encodeURIComponent(login)}`, {
      headers: HEADERS,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${info.label} answered ${res.status}`);
    const user = await res.json();
    if (!Number.isSafeInteger(user?.id)) throw new Error(`${info.label} did not return an id`);
    return { id: user.id, login: user.login };
  }

  async _json(url, init) {
    const res = await this.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${this.label} answered ${res.status}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${this.label} did not answer with JSON`);
    }
  }

  /** Hand the token back. Best effort: it expires on its own if this fails. */
  async _forget(token) {
    try {
      await this.fetch(`${this.api}/applications/${encodeURIComponent(this.clientId)}/token`, {
        method: 'DELETE',
        headers: {
          ...HEADERS,
          'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')}`,
        },
        body: JSON.stringify({ access_token: token }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      /* the login itself worked */
    }
  }
}
