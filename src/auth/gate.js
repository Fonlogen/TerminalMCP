// Whether a request needs to prove who it is — asked again for every request,
// so that turning authentication on closes the door at once, whether it was
// done in the panel, on the command line or in the file.
//
// Turning it off takes an explicit "enabled": false. Settings that have gone
// missing or stopped making sense leave the door shut, and so does an open
// tunnel: nobody turns a login off in order to publish a shell.

/**
 * End what a key or a login is still doing once it is no longer there. The next
 * request is refused anyway; this is for the one that has been let in.
 */
export function endRevoked({ store, monitor, everyMs = 1000 }) {
  let seen = null;
  const timer = setInterval(() => {
    let state;
    try { state = store.state(); } catch { return; }
    if (state === seen) return;
    seen = state;
    const ids = new Set([...state.tokens, ...state.grants].map((x) => x.id));
    for (const call of [...monitor.calls.values()]) {
      const { who } = call;
      if (!call.parent && ['key', 'github', 'ervisio'].includes(who.via) && !ids.has(who.id)) monitor.stop(call.id);
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function createGate({ store, make, disabled = false, always = false, tunnelOpen = () => false, log = () => {} }) {
  let auth = null;
  return () => {
    if (disabled) return null;
    let settings;
    try {
      settings = store.settings();
    } catch (err) {
      if (!auth) log(`authentication settings cannot be read, so nobody gets in: ${err.message}`);
      auth ??= make();
      return auth;
    }
    // A hub is a way into other computers: there it is not a choice.
    if (settings?.enabled || always) {
      if (!auth) log('authentication: required');
      auth ??= make();
      return auth;
    }
    if (!auth || settings === null || tunnelOpen()) return auth;
    auth = null;
    log('authentication: turned OFF; whoever can reach the port has a shell on this machine');
    return null;
  };
}
