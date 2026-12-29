// Magnet Link One-Clicker — shared transport source (qBittorrent WebUI API).
//
// Loaded TWICE from the same bytes: the popup page includes it as
// <script src="qb.js">, and the background service worker includes it with
// importScripts('qb.js'). One file for both contexts, so the request builder
// and the reply reader cannot drift apart.
//
// Everything in this file is pure: no chrome.*, no DOM, no fetch. The popup
// decides WHERE a request runs; this file decides WHAT it is and how the
// reply is read, which is what lets it be unit-checked without a browser.
//
// What qBittorrent actually accepts, read from its own source
// (qBittorrent master: src/webui/api/torrentscontroller.cpp for the params,
// src/webui/webapplication.cpp for the auth gate and the CORS situation):
//
//   POST /api/v2/torrents/add        params are read as one flat map;
//       urls                          is split on '\n', so a whole page's
//                                     magnet links travel in ONE field.
//       category / tags               optional.
//
//   The gate, from WebApplication::processRequest (master, verbatim shape):
//     isUsingApiKey = (X-API-KEY header non-empty) ||
//                     (Authorization scheme == "Bearer");
//     if (!isUsingApiKey && m_isCSRFProtectionEnabled && !isWebRoot &&
//         isCrossSiteRequest(request))
//         throw UnauthorizedHTTPError();   // 401 BEFORE any credential is read
//     So a cross-site request from a browser page only gets past the CSRF gate
//     when it presents the API key. The key is read from the X-API-KEY header
//     (or an Authorization: Bearer value), never from a query parameter.
//     Then exactly one of two session paths runs:
//       isUsingApiKey -> apiKeySessionInitialize(X-API-KEY or the Bearer value):
//         it only starts a session when the value equals the client's [WebUI]
//         APIKey; a client with no key, or a wrong key, leaves no session and the
//         request answers 401 with a 'Bearer realm="qBittorrent"' challenge.
//         While a key is presented, auth/* endpoints answer 403 Forbidden by
//         design (processRequest refuses endpoint.startsWith("auth/")), so a
//         403 on the login route with a key configured says nothing is wrong.
//       otherwise    -> cookieSessionInitialize(scheme, value): it reuses the
//         QBT_SID_<port> session cookie, and WITHOUT one it honours a per-request
//         Authorization: Basic base64(user:pass) by validateBasicAuth()-ing it
//         against [WebUI] Username/Password and starting a session. So the
//         credentials are honoured on EVERY request: no cookie has to be replayed,
//         and qBittorrent's "bypass authentication for local users" (LocalHostAuth)
//         is not required - isAuthNeeded() only takes that loopback shortcut when
//         the switch is off, and otherwise falls through to the Basic header.
//     processAPIRequest then answers 403 Forbidden for a private scope (torrents/
//     add is private) when no session was started, so "it needs credentials"
//     shows up as a 403 as often as a 401.
//
//   WHAT THIS EXTENSION SENDS, decided on those facts (one rung at a time,
//   strongest proof first, first accepted wins):
//     bearer   Authorization: Bearer <the client's [WebUI] APIKey>. This is the
//              only credential this extension puts on the wire. It passes the
//              CSRF gate (isUsingApiKey true) and apiKeySessionInitialize starts
//              the session, so one value copied out of qBittorrent's own Web UI
//              settings is enough - no client switch has to be touched.
//     none     no credentials at all, LAST: only ever lands when the client
//              needs no session and CSRF protection is off, and trying it while
//              a key is configured costs at most one extra refusal per batch.
//   Deliberately NOT offered: the X-API-KEY header and the Authorization:
//   Basic user/password pair. Bearer is the spelling the client reads, so an
//   X-API-KEY rung would only add a refusal the user cannot act on; and a
//   Basic rung would make the user retype qBittorrent's Username/Password, a
//   second secret that adds nothing once the API key - which the client
//   prints for them - is what the user has to paste once. qbConfig therefore
//   carries no user/pass at all, so nothing can be invented from defaults.
//
// The add endpoint is a usable probe: a GET of it answers 405
// "Method Not Allowed" (the route exists), while /api/v2/login is not a
// route in current builds and answers 404, so probing only that URL would
// classify a working WebUI as "not qBittorrent". The parameters travel in
// the FORM body: a POST with an application/x-www-form-urlencoded body
// queues the batch, while an application/json body answers 400 with an
// EMPTY body (no parameters are seen, so nothing is queued).
//   grepping qBittorrent's WebUI for "Access-Control" returns nothing: it
//   implements no CORS at all. Consequences for a browser-initiated request:
//     * adding any custom header (X-API-KEY, application/json) makes the
//       browser preflight OPTIONS, which qBittorrent never answers with
//       Access-Control-Allow-Headers => the browser sends nothing at all;
//     * a CORS-simple request (form body, no custom headers, mode:'no-cors')
//       IS sent, but its reply is opaque, so nothing can be read back, AND
//       no-cors also strips the headers the credentials ride on: an
//       Authorization or X-API-KEY header set from a page cannot reach the
//       client that way, which is why a no-cors POST against a client that
//       needs credentials is refused (401/403) and must not be reported as
//       queued;
//     * that request only lands when qBittorrent's CSRF protection is off
//       (its own switch) and its WebUI needs no HTTP authorization.
//   None of that applies to the MV3 service worker: its fetch runs with the
//   extension's own privileges (host_permissions cover the client's origin), so
//   it sends Authorization/X-API-KEY on the wire without a preflight and READS
//   the reply. That tier is therefore the one that carries credentials, and it
//   is tried before any page-initiated request whenever the user configured
//   an API key, so the key can be sent without turning "bypass authentication
//   for local users" on.
//
// So the transport is a chain, cheapest-guarantee last, and the popup always
// says which rung actually ran.

var QBV = '1.0.0';

function qbConfig(o) {
  o = o || {};
  var c = {
    enabled: true,
    scheme: 'http',
    host: '127.0.0.1',
    port: 8080,
    category: '',
    tags: '',
    apikey: '',
  };
  if (typeof o.enabled === 'boolean') c.enabled = o.enabled;
  if (o.scheme === 'https' || o.scheme === 'http') c.scheme = o.scheme;
  if (typeof o.host === 'string' && /^[a-z0-9._:-]+$/i.test(o.host)) c.host = o.host;
  if (typeof o.port === 'number' && o.port >= 1 && o.port <= 65535) c.port = o.port;
  if (typeof o.port === 'string' && /^[0-9]{1,5}$/.test(o.port)) {
    var pn = parseInt(o.port, 10);
    if (pn >= 1 && pn <= 65535) c.port = pn;
  }
  if (typeof o.category === 'string') c.category = o.category;
  if (typeof o.tags === 'string') c.tags = o.tags;
  if (typeof o.apikey === 'string') c.apikey = o.apikey.trim();
  // A chrome.storage entry that still carries user/pass is simply dropped
  // here: the transport never reads those fields, so nothing can be invented
  // from them and no stale secret can decide what a request carries.
  return c;
}

function qbBase(cfg) {
  return cfg.scheme + '://' + cfg.host + ':' + cfg.port;
}

function qbEndpoint(cfg) {
  return qbBase(cfg) + '/api/v2/torrents/add';
}

// Where login lives in the current builds. The client declares auth/login
// (processAPIRequest routes scope "auth" to AuthController::loginAction), so
// /api/v2/login is not a route at all: it answers 404 "Not Found", while a
// GET of /api/v2/auth/login answers 405 "Method Not Allowed", proving the
// route exists there.
function qbLoginUrl(cfg) {
  return qbBase(cfg) + '/api/v2/auth/login';
}

// The URLs to probe, in order. The login route comes first because when it
// answers, its status is the most informative one (200 = the client also does
// CORS, 401/403 = it wants credentials the page cannot attach). But auth/login
// is Forbidden by design while an API key is presented
// (processRequest: isUsingApiKey && endpoint.startsWith("auth/")), so probing
// it with a key configured would be read as "credentials refused" against a
// perfectly working client: with a key there, only the add endpoint is probed.
// The add endpoint is the always-present one: it exists in every release and a
// GET of it answers 405 "Method Not Allowed", which qbProbeClass reads as "the
// API exists"; a 404 on the login route alone must never classify a good WebUI
// as "not qBittorrent".
function qbProbeEndpoints(cfg) {
  if (cfg && cfg.apikey) return [qbEndpoint(cfg)];
  return [qbLoginUrl(cfg), qbEndpoint(cfg)];
}

// The ONE credential this extension has: the API key as an Authorization:
// Bearer value. processRequest's isUsingApiKey test accepts that scheme, so it
// skips the CSRF gate and apiKeySessionInitialize starts the session when the
// value equals the client's [WebUI] APIKey - the key qBittorrent prints in its
// own Web UI settings, which is the one value the user has to copy once.
// The X-API-KEY spelling of the same key is not offered: Bearer is the
// spelling the client reads, so a rung carrying X-API-KEY could only add a
// refusal the user cannot act on.
function qbBearerHeader(cfg) {
  if (!cfg.apikey) return null;
  return 'Bearer ' + cfg.apikey;
}

// No base64 and no Authorization: Basic anywhere in this extension: the only
// credential it has is the API key, which travels as a plain 'Bearer <key>'
// string, so a second secret (qBittorrent's Username/Password pair) never has
// to be retyped into a settings form and a character set can never break a
// base64 alphabet.

// Does the user's configuration carry credentials at all? The API key is the
// only one there is, so it is the switch: without it the client is expected to
// need no session, which is the only case where the page's CORS-simple POST
// can land.
function qbNeedsCreds(cfg) {
  if (!cfg) return false;
  return !!cfg.apikey;
}

// The credential rungs to try, in the order that gives the strongest answer
// first, each with what it proves. sw.js walks this list and stops at the first
// rung the client accepts, so the popup can name the rung that actually ran
// instead of guessing from one status code.
function qbCredRungs(cfg) {
  var rungs = [];
  if (cfg && cfg.apikey) {
    rungs.push({ id: 'bearer', headers: { 'Authorization': qbBearerHeader(cfg) },
      detail: 'Authorization: Bearer <the client\'s [WebUI] APIKey>: past the CSRF gate and ' +
        'apiKeySessionInitialize starts the session' });
  }
  // LAST, and at most once per batch: a credential-free request is the only
  // shape that lands when the client needs no session, and trying it while a
  // key is configured can only ever add one refusal the popup will name.
  rungs.push({ id: 'none', headers: {},
    detail: 'no credentials: only lands when the client needs none and CSRF protection is off' });
  return rungs;
}

// JSON body for the CORS tier: the whole page in ONE request.
function qbRequestBody(cfg, uris) {
  var p = { urls: uris.join('\n') };
  if (cfg.category) p.category = cfg.category;
  if (cfg.tags) p.tags = cfg.tags;
  return JSON.stringify(p);
}

// The CORS-simple form of the same request: application/x-www-form-urlencoded
// is a "simple" content type, so no preflight is needed and the request IS
// sent even though qBittorrent answers nothing the browser can read.
function qbFormBody(cfg, uris) {
  var s = 'urls=' + encodeURIComponent(uris.join('\n'));
  if (cfg.category) s += '&category=' + encodeURIComponent(cfg.category);
  if (cfg.tags) s += '&tags=' + encodeURIComponent(cfg.tags);
  return s;
}

// Only magnet: URIs may leave the extension; anything else is rejected here so
// the caller can show the count.
function qbValidUris(uris) {
  var out = { uris: [], rejected: [] };
  if (!uris || !uris.length) return out;
  for (var i = 0; i < uris.length; i++) {
    var u = uris[i];
    if (typeof u !== 'string' || !/^magnet:/i.test(u)) out.rejected.push(String(u));
    else if (out.uris.indexOf(u) === -1) out.uris.push(u);
  }
  return out;
}

function qbMagnetName(uri) {
  var dn = /(?:[?&])dn=([^&#]*)/.exec(uri);
  if (!dn) return null;
  try {
    return decodeURIComponent(dn[1]).replace(/\+/g, ' ');
  } catch (e) {
    return dn[1];
  }
}

// Classify what a probe of the login/add routes told us.
//   corsStatus  the HTTP status of a CORS-mode probe, or -1 when fetch threw
//               (a throw means "the browser could not read this reply", which
//               is what happens against a client with no CORS support)
//   corsText    that reply's body, when it could be read
//   noCorsOk    whether a mode:'no-cors' request to the same URL was accepted
//               by the connection at all (i.e. something is listening)
//   cfg         the user's settings, consulted for one rule: qBittorrent refuses
//               auth/* while an API key is presented, which is not a credentials
//               failure and must not be reported as one.
function qbProbeClass(corsStatus, corsText, noCorsOk, cfg) {
  var body = null;
  if (typeof corsText === 'string' && corsText) {
    try { body = JSON.parse(corsText); } catch (e) { body = null; }
  } else if (corsText) body = corsText;
  var st = parseInt(corsStatus, 10);
  if (st >= 200 && st < 300) {
    if (body && body.error && /invalid_credentials|unauthorized|login/i.test(String(body.error))) {
      return { kind: 'auth', detail: 'WebUI answered but rejected the credentials' };
    }
    return { kind: 'webui', detail: 'WebUI answered a readable reply (it does CORS)' };
  }
  if (st === 401 || st === 403) {
    // 401 is the CSRF gate or a rejected credential; 403 is processAPIRequest
    // refusing a private scope (torrents/add is private) with no session. The
    // probe deliberately carries no credential, so a WebUI with authentication
    // on answers exactly this, and it means one thing: a session is needed.
    // It does NOT mean "this is not qBittorrent": a 403 with no credential
    // presented means a session is needed, so classify it as auth.
    return { kind: 'auth', detail: 'WebUI answered ' + st + ': it wants a session the page cannot start (credentials or CSRF protection)' };
  }
  if (st === 404 || st === 409) {
    return { kind: 'unknown', detail: 'answered ' + st + ': this is not qBittorrent\'s WebUI API' };
  }
  if (st >= 400) {
    return { kind: 'webui', detail: 'answered ' + st + ': the API exists (params rejected)' };
  }
  if (st < 0 && noCorsOk) {
    return { kind: 'corsless', detail: 'connection works but the reply cannot be read: the client sends no CORS headers' };
  }
  return { kind: 'off', detail: 'nothing answered at ' + (noCorsOk ? '' : 'all') };
}

// Pure route decision: what the probe said + the user's switch -> which tier
// runs. This never decides WHAT is sent, only HOW it is sent.
//   webui        the batch goes to the service worker first (its fetch is not
//                subject to CORS, so it can carry Authorization: Bearer <key> and
//                read the client's answer) and only then to the page
//   corsless     no credentials configured and the client cannot be read ->
//                fire-and-forget the CORS-simple POST from the page
//   auth         credentials are needed and none were configured -> explain,
//                never pretend, and fall to the magnet hand-off
//   off/unknown  no WebUI there -> Edge's magnet protocol handler
function qbRouteDecision(corsStatus, corsText, noCorsOk, cfg) {
  if (!cfg || !cfg.enabled) {
    return { kind: 'magnet', detail: 'WebUI transport switched off on the options page', tier: 3 };
  }
  if (typeof corsStatus !== 'number' || isNaN(corsStatus)) corsStatus = -1;
  var creds = qbNeedsCreds(cfg);
  if (corsStatus >= 0) {
    var direct = qbProbeClass(corsStatus, corsText, noCorsOk, cfg);
    if (direct.kind === 'unknown') return { kind: 'unknown', detail: direct.detail, tier: 3 };
    if (direct.kind === 'auth') {
      if (creds) {
        // The probe could not carry the credentials (a page cannot set
        // Authorization without a preflight, and qBittorrent answers no
        // Access-Control-Allow-Headers), but the service worker can, so the
        // batch is not given up on: hand it over and let the client answer.
        return { kind: 'webui', tier: 1,
          detail: direct.detail + '; the configured API key rides the service-worker POST' };
      }
      return { kind: 'auth', detail: direct.detail, tier: 3 };
    }
    return { kind: 'webui', detail: direct.detail, tier: 1 };
  }
  if (noCorsOk) {
    if (creds) {
      // A stock client sends no CORS headers at all, so the page can neither
      // read its reply nor put credentials on the wire: the no-cors POST it can
      // send is refused by a client that needs a session. The worker tier is
      // the only one that can carry them and read the answer, so it gets the
      // batch instead of a POST that would silently be rejected.
      return { kind: 'webui', tier: 1,
        detail: 'endpoint reachable, reply unreadable from the page: sending it through the service worker, which can carry the API key and read the answer' };
    }
    return { kind: 'corsless', detail: 'endpoint reachable, reply unreadable (no CORS)', tier: 2 };
  }
  return { kind: 'off', detail: 'no WebUI answered at ' + qbLoginUrl(cfg || qbConfig({})), tier: 3 };
}

// Read qBittorrent's reply to /api/v2/torrents/add. The reply is a flat map
// (an "error" key on failure; add counters otherwise), so this stays generic:
// a per-torrent list is honoured when present, otherwise the batch is taken as
// accepted when the status is 2xx.
function qbParseReply(txt, status, uris) {
  var out = { kind: 'unreadable', queued: 0, failed: [], names: [], status: null };
  var st = parseInt(status, 10);
  out.status = st;
  var obj = null;
  if (typeof txt === 'string' && txt) {
    try { obj = JSON.parse(txt); } catch (e) { obj = null; }
  } else if (txt) obj = txt;
  if (st < 0 || !txt) {
    // A 401/403 is qBittorrent's own gate speaking, not an unreadable reply: 401
    // is the CSRF gate or a rejected credential, 403 is processAPIRequest
    // refusing a private scope (torrents/add is private) with no session. Either
    // way NOTHING was queued, and the popup has to say that.
    if (st === 401 || st === 403) {
      out.kind = 'rejected';
      out.detail = 'HTTP ' + st + ': qBittorrent wants a session this request could not start';
      return out;
    }
    out.kind = 'unreadable';
    return out;
  }
  if (!obj || typeof obj !== 'object') {
    out.kind = (st >= 200 && st < 300) ? 'accepted-silent' : 'unreadable-error';
    if (st >= 200 && st < 300) out.queued = uris.length;
    return out;
  }
  if (obj.error && typeof obj.error === 'string' && obj.error) {
    out.kind = 'error';
    out.detail = String(obj.error);
    return out;
  }
  var list = obj.torrents || obj.result || obj.added;
  if (list && list.length) {
    var okc = 0;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t) continue;
      if (t.error) out.failed.push({ name: t.name || '?', error: String(t.error) });
      else {
        okc++;
        if (t.name) out.names.push(String(t.name));
      }
    }
    out.queued = okc;
    if (okc && out.failed.length) out.kind = 'partial';
    else if (okc) out.kind = 'ok';
    else out.kind = 'rejected';
    return out;
  }
  // The 5.x build reports flat counters, not a per-torrent list:
  // {"added_torrent_ids":["<hash>"],"success_count":1,"failure_count":0,
  //  "pending_count":0}. Honour them, otherwise a partly-failed batch would
  // silently be reported as fully queued.
  var hasCounters = (typeof obj.success_count === 'number') ||
    (typeof obj.failure_count === 'number') ||
    (obj.added_torrent_ids && obj.added_torrent_ids.length);
  if (hasCounters) {
    var okc2 = 0;
    if (typeof obj.success_count === 'number') okc2 = obj.success_count;
    else okc2 = obj.added_torrent_ids.length;
    var failc = typeof obj.failure_count === 'number' ? obj.failure_count : 0;
    out.queued = okc2;
    if (failc) out.failed.push({ name: '(count)', error: failc + ' rejected by the client' });
    if (okc2 && failc) out.kind = 'partial';
    else if (okc2) out.kind = 'ok';
    else out.kind = 'rejected';
    return out;
  }
  if (obj.status && /ok|success/i.test(String(obj.status))) {
    out.queued = uris.length;
    out.kind = 'ok';
    return out;
  }
  if (obj.failed && parseInt(String(obj.failed), 10) > 0) {
    out.failed.push({ name: '(count)', error: obj.failed + ' rejected by the client' });
    out.queued = uris.length - parseInt(String(obj.failed), 10);
    if (out.queued < 0) out.queued = 0;
    out.kind = out.queued ? 'partial' : 'rejected';
    return out;
  }
  out.kind = (st >= 200 && st < 300) ? 'accepted-silent' : 'rejected';
  if (st >= 200 && st < 300) out.queued = uris.length;
  return out;
}

// One line of user feedback per reply kind, so the popup and the options page
// say the same thing.
function qbReplyText(reply, freshCount) {
  if (!reply) return 'No reply from the WebUI.';
  if (reply.kind === 'ok') {
    return 'Queued ' + reply.queued + ' of ' + freshCount +
      ' torrent(s) through the WebUI API \u2713 (no browser prompts)';
  }
  if (reply.kind === 'partial') {
    return 'Queued ' + reply.queued + ' of ' + freshCount + ' through the WebUI API; ' +
      reply.failed.length + ' rejected: ' + reply.failed[0].name + ' \u2014 ' + reply.failed[0].error;
  }
  if (reply.kind === 'accepted-silent') {
    // A READABLE 2xx means the client said yes; an opaque mode:'no-cors' reply
    // only means the request was delivered, not that the client accepted it.
    if (reply.opaque === true)
      return 'Sent ' + reply.queued + ' torrent(s) to the WebUI API \u2014 the reply is unreadable ' +
        '(qBittorrent sends no CORS headers), so nothing here is verified';
    return 'WebUI accepted ' + reply.queued + ' torrent(s) (the client reports no per-torrent result)';
  }
  if (reply.kind === 'error') return 'WebUI error: ' + reply.detail;
  if (reply.kind === 'rejected') {
    // A 401/403 from the client, or a batch its own per-torrent list refused.
    // Nothing was queued either way, so the line says which.
    if (reply.detail && (!reply.failed || !reply.failed.length)) return 'WebUI refused the batch: ' + reply.detail;
    return 'WebUI rejected the batch: ' + reply.failed.length + ' torrent(s) failed';
  }
  if (reply.kind === 'cred-refused') {
    return 'WebUI did not queue anything: ' + reply.detail;
  }
  return 'WebUI reply could not be read';
}

// Badge chip text: the headline of the WebUI path is a queue count the user
// can see without any browser prompt. An unverified tier says so explicitly.
function qbBadgeText(reply) {
  if (!reply) return '';
  var n = reply.queued || 0;
  if (reply.kind === 'ok') return n + ' queued \u2713 WebUI API (verified)';
  if (reply.kind === 'partial') return n + ' queued \u2713 \u26a0 ' + reply.failed.length + ' rejected';
  if (reply.kind === 'accepted-silent') {
    // Two different things: a READABLE reply that simply carries no per-torrent
    // counters (the client said yes), and an OPAQUE one (mode:'no-cors'), where
    // the request was sent but nothing about its status could be read. A stock
    // qBittorrent answers a cross-site POST with 401 from its CSRF gate, so
    // calling that case "queued" would be a lie the user would never catch.
    if (reply.opaque === true)
      return n + ' sent \u2014 client reply unreadable, not verified';
    return n + ' queued \u2713 WebUI API (client gives no per-torrent result)';
  }
  if (reply.kind === 'unreadable' || reply.kind === 'unreadable-error') {
    return '\u26a0 WebUI reply unreadable \u2014 used the browser instead';
  }
  if (reply.kind === 'cred-refused') {
    return '\u26a0 WebUI needs credentials the page cannot send \u2014 used the browser instead';
  }
  return '\u26a0 ' + (reply.detail || reply.kind);
}

// The exact reason the CORS tier cannot run against a stock qBittorrent, so
// the options page can tell the user what to change rather than guess.
function qbWhyNoCors(cfg) {
  return 'qBittorrent\'s WebUI sends no Access-Control headers at all, so a request started ' +
    'from the page can only be a CORS-simple one (form body, no custom headers, mode:\'no-cors\'): ' +
    'the browser sends it but never lets the page read the reply, and mode:\'no-cors\' also ' +
    'strips the Authorization header, so a client that needs a session refuses it. ' +
    'That is why the API key you configured rides the service-worker POST instead: its fetch ' +
    'is not subject to CORS, so it can carry Authorization: Bearer <the key>, which is how this ' +
    'build reads the credential (Bearer is the accepted spelling; the same key in an X-API-KEY header is refused), and ' +
    'the client answers 401/403 when no session can be started. No client setting has to be ' +
    'changed and qBittorrent\'s "bypass authentication for local users" switch stays off.';
}
