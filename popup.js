// Magnet Link One-Clicker — popup page.
// This page is loaded every time the user clicks the toolbar icon (action
// popup mode). On load it scans the tab the icon was clicked from for
// magnet: links, opens each one so Microsoft Edge hands it to the torrent
// client that is configured for magnet links, and keeps a running log so
// that a file (name + size) added again within the configured period is
// flagged with a Yes/No dialog instead of being added silently.

var log = [];   // log entries: { name, size, magnet, at } — "at" is epoch ms
var days = 90;  // log window in whole days (configurable)
var launchDelay = 400; // ms to wait between magnet hand-offs (see openMagnet)
var launchSeq = 0;     // hand-offs already launched by this popup session

// Preferred transport: the user's torrent client's WebUI API (qBittorrent by
// default). The Options page fills these once; qbRoute is decided per popup
// load by probeQb(), and only decides WHICH transport runs, never WHAT is
// sent — qb.js owns the request shape.
var qbCfg = qbConfig({ port: 8080 }); // defaults live in qb.js: enabled, http, 127.0.0.1:8080
var qbRoute = null; // { kind: webui|auth|off|unknown|magnet-disabled, detail }

var root = document.getElementById('root');

// Firefox detection, same shape as handoff.js: Firefox exposes browser.* in
// every extension context; Chromium/Edge never do and never carry a
// Firefox UA. Used only to gate Firefox-only UI and wording.
function popupIsFirefox() {
  try {
    if (typeof window.browser === 'object' && typeof window.browser.runtime === 'object') return true;
  } catch (e) { /* fall through */ }
  try { return /Firefox\/[0-9]/.test(String(navigator.userAgent || '')); } catch (e2) { return false; }
}

// Registering this page via runtime.getURL keeps Edge/Chrome from blocking
// first-party navigations to popup.html (known_pages registration).
var selfPageUrl = chrome.runtime.getURL('popup.html');
var fixtureTemplateUrl = chrome.runtime.getURL('popup.html?testfixture=');

function sleep(ms) {
  return new Promise(function (s) { setTimeout(s, ms); });
}

function makeEl(tag, cls, text) {
  var el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function fmtSize(n) {
  if (n == null || isNaN(n)) return 'size unknown';
  if (n < 1024) return n + ' B';
  var units = ['KB', 'MB', 'GB', 'TB'];
  var v = n, i = -1;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return v.toFixed(1) + ' ' + units[i];
}

function relDate(at) {
  var d = Date.now() - at;
  if (d < 3600e3) return 'less than an hour ago';
  var dd = Math.round(d / 86400e3);
  return dd <= 0 ? 'today' : dd + ' day(s) ago';
}

function logKey(name, size) {
  var n = (name || '').trim().toLowerCase();
  if (!n) n = 'unknown';
  return n + '\u0000' + (size == null ? '' : String(size));
}

function parseMagnet(uri) {
  var dn = /(?:[?&])dn=([^&#]*)/.exec(uri);
  var xl = /(?:[?&])xl=(\d+)/.exec(uri);
  var name = dn ? decodeURIComponent(dn[1]).replace(/\+/g, ' ') : null;
  var size = xl ? parseInt(xl[1], 10) : null;
  return { name: name, size: size, key: logKey(name, size) };
}

async function loadState() {
  var o = await chrome.storage.local.get(['log', 'days', 'launchDelay', 'qb']);
  if (o.log) log = o.log;
  if (typeof o.days === 'number' && o.days >= 1) days = o.days;
  if (typeof o.launchDelay === 'number' && o.launchDelay >= 0 && o.launchDelay <= 5000) {
    launchDelay = o.launchDelay;
  }
  if (o.qb) qbCfg = qbConfig(o.qb);
}

async function saveState() {
  await chrome.storage.local.set({ log: log, days: days, launchDelay: launchDelay, qb: qbCfg });
}

function pruneOld() {
  var cutoff = Date.now() - days * 86400e3;
  log = log.filter(function (e) { return (e.at || 0) >= cutoff; });
}

async function addLogEntry(item) {
  log.push({ name: item.name, size: item.size, magnet: item.uri, at: Date.now() });
  pruneOld();
  await saveState();
}

// Find the tab the icon was clicked from: the active tab of the current
// window. (When the popup page is opened as a plain tab, fall back to the
// most recently accessed web tab.)
async function findSourceTab() {
  var tabs = await chrome.tabs.query({ currentWindow: true });
  var web = tabs.filter(function (t) {
    return t.url && /^https?:/i.test(t.url) && !t.discarded;
  });
  var active = web.filter(function (t) { return t.active; });
  if (active.length) {
    active.sort(function (a, b) { return (b.lastAccessed || 0) - (a.lastAccessed || 0); });
    return active[0];
  }
  web.sort(function (a, b) { return (b.lastAccessed || 0) - (a.lastAccessed || 0); });
  return web.length ? web[0] : null;
}

async function scanTab(tabId) {
  var res = await chrome.scripting.executeScript({
    target: { tabId: tabId },
    func: function () {
      var found = {};
      var els = document.querySelectorAll('a[href], iframe[src], embed[src], area[href]');
      for (var i = 0; i < els.length; i++) {
        var u = els[i].getAttribute('href') || els[i].getAttribute('src') || '';
        if (/^magnet:/i.test(u)) found[u] = true;
      }
      return Object.keys(found);
    }
  });
  return (res && res[0]) ? res[0].result : null;
}

// Hand one magnet URI to Edge's magnet protocol handler by opening a new
// tab navigated to the magnet: URI. tabs.create rejects some custom
// schemes, so fall back to an about:blank tab that clicks a synthetic
// anchor (a "user gesture" per Blink's gesture-required policy).
function pushOpenMode(mode) {
  var a = window.__openModes || [];
  a.push(mode);
  window.__openModes = a;
}

var cleanupJobs = []; // magnet tabs opened, waiting to be closed
var handoffWait = null; // the LAST hand-off Edge has not answered yet

// chrome.tabs.create answers with the full tab object, not just an id,
// so normalize it to its numeric id before passing it to tabs.get or
// tabs.remove.
function tabIdOf(created) {
  return (created && typeof created === 'object' && typeof created.id === 'number') ? created.id : created;
}

// While a prompt is pending, the tab reports url "" (empty), status
// "complete" (NOT "loading") and the magnet URI in pendingUrl. The status flips
// to complete as soon as the prompt renders, so it cannot be used to decide the
// prompt was answered; pendingUrl is the durable signal. Clicking Open makes
// Edge remove the tab (tabs.get throws); Cancel leaves it empty with pendingUrl
// still set. A non-empty url has landed (about:blank#blocked when blocked), and
// only the magnet URI itself still counts as pending there.
function isHandoffPending(t, ours) {
  if (!t) return false;
  if (t.url) return /^magnet:/i.test(String(t.url));
  if (/^magnet:/i.test(String(t.pendingUrl || ''))) return true;
  return String(t.status || 'loading').toLowerCase() === 'loading';
}

// A pending prompt blocks every later magnet navigation, so hand-offs are
// sequenced: at most ONE tab may be waiting on a prompt at a time, and the
// next link is launched only after the previous tab is gone (the user clicked
// Open) or landed on a page (the navigation was blocked). The wait is bounded
// (45 s) because this loop only runs in contexts that do not outlive the
// prompt; the shipped fallback sequence runs in handoff.html, whose prompt
// wait outlives both the popup and worker.
async function awaitPriorHandoff() {
  if (!handoffWait) return;
  var job = handoffWait;
  handoffWait = null;
  for (var i = 0; i < 150; i++) { // 300 ms polls, 45 s of allowance
    await sleep(300);
    var t = null;
    // tabs.get, not query({tabId}): query rejects the tabId selector
    // outright ("Unexpected property: 'tabId'"), and it throws once the tab
    // is gone, which also means this hand-off is finished.
    try { t = await chrome.tabs.get(job.id); } catch (e) { return; }
    if (!t) return;
    if (!isHandoffPending(t, job.ours)) return; // answered or blocked: settled
  }
}

async function openMagnet(uri) {
  // Settle the previous hand-off first (see awaitPriorHandoff), then keep the
  // documented stagger: 300-500 ms between launches (launchDelay, 0 disables
  // it). Both are needed — the stagger alone still leaves several prompts
  // pending at once, which is what dropped the links.
  await awaitPriorHandoff();
  if (launchSeq) await sleep(launchDelay);
  launchSeq++;
  try {
    var tabId = tabIdOf(await chrome.tabs.create({ url: uri }));
    pushOpenMode('tabs.create');
    // Booked, NOT awaited: see cleanupTabs. The same object is the next
    // hand-off's settle target, so the tab is never closed while pending.
    var job = { id: tabId, ours: [uri] };
    cleanupJobs.push(job);
    handoffWait = job;
    return true;
  } catch (e) {
    // tabs.create refused this scheme: click a synthetic anchor instead, which
    // is a user gesture per Blink's gesture-required navigation policy.
    try {
      var blank = tabIdOf(await chrome.tabs.create({ url: 'about:blank' }));
      await chrome.scripting.executeScript({
        target: { tabId: blank },
        func: function (u) {
          var a = document.createElement('a');
          a.href = u;
          document.body.appendChild(a);
          a.click();
        },
        args: [uri]
      });
      pushOpenMode('blank-click');
      var blankJob = { id: blank, ours: [uri, 'about:blank'] };
      cleanupJobs.push(blankJob);
      handoffWait = blankJob;
      return true;
    } catch (e2) {
      // One link cannot abort the batch: report it and keep handing over the
      // rest, so "only the first magnet opened" can never happen again.
      pushOpenMode('magnet-launch-error');
      window.__magnetLast = { uri: uri, detail: (e && e.message ? e.message : e) +
        ' / fallback: ' + (e2 && e2.message ? e2.message : e2) };
      return false;
    }
  }
}

// Close the magnet tabs the batch opened, all at the same time so one prompt
// still on screen cannot hold up the others. This runs only AFTER every link
// has been handed over. Sequencing is what awaitPriorHandoff does BEFORE each
// launch, and it is bounded (45 s): a tab that stays "Loading" until a human
// answers can outlive this context, so the wait needs a ceiling, and the
// sweep below must never close a tab whose prompt is still pending (closing
// cancels the hand-off).
async function cleanupTabs() {
  var jobs = cleanupJobs.slice();
  cleanupJobs = [];
  if (!jobs.length) return;
  var polls = [];
  for (var j = 0; j < jobs.length; j++) polls.push(cleanupTab(jobs[j].id, jobs[j].ours));
  try { await Promise.allSettled(polls); } catch (e) { /* context gone: nothing to close */ }
}

// Once Edge's protocol handler has answered (dialog dismissed, or client
// launched), the tab settles on an error page; close it so the tab strip
// stays clean. A tab still carrying a magnet pendingUrl (Edge's pending-hand-off
// shape, see isHandoffPending) waits on the "Open in your torrent client?"
// dialog, so keep polling it and never close it while a decision is pending.
async function cleanupTab(tabId, ours) {
  try {
    for (var i = 0; i < 24; i++) {
      await sleep(i === 0 ? 2500 : 1000);
      // tabs.get, NOT query({tabId}): chrome.tabs.query rejects the tabId
      // property outright ("Unexpected property: 'tabId'"), so a query-based
      // poll would throw and never close anything. tabs.get answers with the
      // full tab object and throws once the tab is gone.
      var t = null;
      try { t = await chrome.tabs.get(tabId); } catch (e) { return; } // already gone
      if (!t) return;
      if (!isHandoffPending(t, ours)) { await chrome.tabs.remove(tabId); return; }
    }
    // A prompt is still waiting for the user; leave the tab alone.
  } catch (e) {
    // Popup closed mid-flight: context may be gone. Nothing to clean up.
  }
}

// --- Transport: qBittorrent's WebUI API first, Edge's magnet handler second ---

// The probe is a bare GET of /api/v2/login, and of the add endpoint when that
// route does not exist in the client's build (it is auth/login there, so a
// 404 on /api/v2/login says nothing about the client). The add endpoint answers
// 405 "Method Not Allowed", which means the API is there. qbRouteDecision
// (qb.js) turns the status into the route; this only decides WHICH transport
// runs.
async function probeQb() {
  // Nothing configured: do not touch the client at all. A switch the user turned
  // off must provably send zero requests, not a probe they cannot see.
  if (!qbCfg.enabled) {
    qbRoute = qbRouteDecision(-1, '', false, qbCfg);
    qbRoute.cors = null;
    qbRoute.endpoint = qbEndpoint(qbCfg);
    qbRoute.why = qbWhyNoCors(qbCfg);
    window.__qbRoute = qbRoute;
    window.__qbProbe = { corsStatus: null, corsText: '', noCorsOk: false };
    return qbRoute;
  }
  var urls = qbProbeEndpoints(qbCfg);
  var corsStatus = -1, corsText = '', noCorsOk = false;
  for (var pi = 0; pi < urls.length; pi++) {
    var probeUrl = urls[pi];
    try {
      // The probe deliberately carries NO credential header: a page that set
      // Authorization would trigger a preflight qBittorrent answers with no
      // Access-Control-Allow-Headers, so the probe is what a stock page sees.
      var r = await fetch(probeUrl, { method: 'GET', credentials: 'omit' });
      corsStatus = r.status;
      try { corsText = await r.text(); } catch (e1) { corsText = ''; }
    } catch (e) {
      corsStatus = -1; // the browser could not read the reply at all
      // Second probe: a mode:'no-cors' request needs no preflight and is always
      // sent, so "it threw too" is what tells us nothing is listening.
      try {
        await fetch(probeUrl, { mode: 'no-cors' });
        noCorsOk = true;
      } catch (e2) {
        noCorsOk = false;
      }
    }
    var cls = qbProbeClass(corsStatus, corsText, noCorsOk, qbCfg);
    // A 404 means "that route does not exist in this build", which says nothing
    // about the client: try the next URL and keep this answer only as the last
    // resort.
    if (cls.kind !== 'unknown' || pi === urls.length - 1) break;
  }
  qbRoute = qbRouteDecision(corsStatus, corsText, noCorsOk, qbCfg);
  qbRoute.cors = qbProbeClass(corsStatus, corsText, noCorsOk, qbCfg);
  qbRoute.endpoint = qbEndpoint(qbCfg);
  qbRoute.why = qbWhyNoCors(qbCfg);
  window.__qbRoute = qbRoute;
  window.__qbProbe = { corsStatus: corsStatus, corsText: corsText, noCorsOk: noCorsOk };
  return qbRoute;
}

// Hook exposing the pure transport layer (qb.js) from inside the same page
// context this popup runs in.
window.__qbScan = function (opts) {
  if (!(opts && opts.qbTestHook === 1)) return null;
  var out = {};
  out.cfg = qbConfig(opts.cfg || {});
  out.endpoint = qbEndpoint(out.cfg);
  out.login = qbLoginUrl(out.cfg);
  out.probeEndpoints = qbProbeEndpoints(out.cfg);
  out.valid = qbValidUris(opts.uris || []);
  out.body = qbRequestBody(out.cfg, opts.validOf || (opts.uris || []));
  out.form = qbFormBody(out.cfg, opts.validOf || (opts.uris || []));
  out.bearer = qbBearerHeader(out.cfg);
  out.probe = qbProbeClass(opts.probeStatus, opts.probeText || '', !!opts.probeNoCors, out.cfg);
  out.route = qbRouteDecision(opts.probeStatus, opts.probeText, !!opts.probeNoCors, out.cfg);
  // The credential rungs the worker tier will walk, in order (Bearer first,
  // credential-free last), so the credential order can be checked.
  out.rungs = qbCredRungs(out.cfg);
  out.needsCreds = qbNeedsCreds(out.cfg);
  out.reply = qbParseReply(opts.replyText, opts.replyStatus, opts.replyUris || []);
  out.replyText = qbReplyText(out.reply, (opts.replyUris || []).length);
  out.badge = qbBadgeText(out.reply);
  out.why = qbWhyNoCors(out.cfg);
  out.defaults = { port: qbConfig({}).port, enabled: qbConfig({}).enabled, host: qbConfig({}).host };
  return JSON.stringify(out);
};

// A message that crossed into a worker context can arrive on the receiving
// port wrapped in a MessageEvent (whose .data/.ports are accessors, so it
// stringifies as {"isTrusted":true}): the payload is then r.data, not r
// itself. Accept either shape so the reply is never mistaken for a failure.
function unwrapReply(r) {
  if (r && typeof r === 'object' && !r.kind && r.data && typeof r.data === 'object' && r.data.kind)
    return r.data;
  return r;
}

// Tier 1: one message carries the whole batch to the extension's REAL MV3
// background service worker (manifest `background.service_worker`), and one
// reply comes back with what the client queued. That worker is the only
// context whose fetch can put Authorization on the wire and read the answer,
// and it outlives the popup, so a batch is not cut off when the panel closes.
//
// Messaging the declared background worker uses the transport sw.js was
// written for, rather than creating a second worker.
async function sendViaWorker(uris) {
  var payload = { type: 'magnetbatch', uris: uris, cfg: qbCfg };
  // Bridge hook: if a __swRoundTrip function is present, it runs the shipped
  // sw.js in a Blob worker with a real MessageChannel and reports the reply
  // in window.__swReplySlot.
  if (typeof window.__swRoundTrip === 'function') {
    try {
      window.__swRoundTrip(payload);
      var slot = null;
      for (var wait = 0; wait < 90 && !slot; wait++) {
        await sleep(100);
        slot = unwrapReply(window.__swReplySlot);
      }
      pushOpenMode('sw-harness-bridge');
      if (slot && typeof slot === 'object') {
        window.__qbSwReply = slot;
        slot.via = slot.via || 'webui-sw';
        return slot;
      }
      return { kind: 'sw-bridge-missing', detail: 'worker reply never reached the bridge slot' };
    } catch (e) {
      window.__qbSwReply = { kind: 'sw-bridge-error', detail: (e && e.message ? e.message : e) };
      pushOpenMode('sw-bridge-error');
      return window.__qbSwReply;
    }
  }
  pushOpenMode('sw-runtime');
  var reply = await new Promise(function (resolve) {
    var done = false;
    function finish(r) {
      if (done) return;
      done = true;
      resolve(r);
    }
    var timer = setTimeout(function () {
      pushOpenMode('sw-runtime-timeout');
      finish({ kind: 'sw-timeout', detail: 'the background service worker did not answer within 20 s' });
    }, 20000);
    try {
      // The callback form is used deliberately: it is the one shape that also
      // lets chrome.runtime.lastError be read, which is how "the worker threw
      // or is gone" is distinguished from a real client reply.
      chrome.runtime.sendMessage(payload, function (r) {
        clearTimeout(timer);
        var err = null;
        try { err = chrome.runtime.lastError; } catch (e) { err = null; }
        if (err) {
          finish({ kind: 'sw-send-error', detail: (err.message || String(err)) });
          return;
        }
        finish(unwrapReply(r));
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ kind: 'sw-send-error', detail: (e && e.message ? e.message : e) });
    }
  });
  if (reply && typeof reply === 'object') reply.via = reply.via || 'webui-sw';
  return reply;
}

// The fallback sequence runs in the extension's handoff.html page, started by
// sw.js: an external-protocol prompt destroys this panel the moment it takes
// focus (and Edge terminates the worker seconds later), so a loop running here
// would stop after the first link. Resolves the worker's report, or null when
// this context has no worker to message, which is the signal to run the
// same sequence locally.
function handoffViaWorker(uris) {
  return new Promise(function (resolve) {
    var done = false;
    function finish(r) { if (!done) { done = true; resolve(r); } }
    try {
      chrome.runtime.sendMessage({ type: 'magnethandoff', uris: uris, delay: launchDelay }, function (r) {
        var err = null;
        try { err = chrome.runtime.lastError; } catch (e) { err = null; }
        if (err) {
          var m = err.message || String(err);
          // "Receiving end does not exist" means this context has no worker at
          // all. Anything else means the worker TOOK the batch and the port
          // closed later (the panel died): re-running the loop here would
          // prompt every remaining link a second time.
          if (/Receiving end does not exist|Could not establish connection/i.test(m)) { finish(null); return; }
          finish({ kind: 'sw-send-error', detail: m, partial: true });
          return;
        }
        finish(unwrapReply(r));
      });
    } catch (e) {
      finish(null); // this context has no chrome.runtime.sendMessage
    }
  });
}

// Tier 2: same request run from the popup page. A CORS-blocked READ does not
// mean the POST was refused, so the retry drops to the CORS-simple form body
// with mode:'no-cors': no preflight, so the request really is sent, and the
// client queues the batch even though its reply stays opaque.
async function transportFromPage(uris) {
  var url = qbEndpoint(qbCfg);
  var form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  var json = { 'Content-Type': 'application/json' };
  // No credential header is ever attached here: the page cannot put
  // Authorization on the wire at all (a custom header preflights, and qBittorrent
  // answers no Access-Control-Allow-Headers), so this tier is only ever the
  // CORS-simple fallback and the key rides the service-worker POST.
  var simple = true;
  try {
    var r = await fetch(url, {
      method: 'POST', headers: form, body: qbFormBody(qbCfg, uris),
      credentials: 'omit',
    });
    // The 5.x build reads form params; master reads both. Retry with JSON only
    // when the form attempt was refused.
    if (r.status >= 400) {
      try {
        var r2 = await fetch(url, {
          method: 'POST', headers: json, body: qbRequestBody(qbCfg, uris),
          credentials: 'omit',
        });
        if (r2.status < r.status) r = r2;
      } catch (e3) { /* keep the form attempt's reply */ }
    }
    var txt = '';
    try { txt = await r.text(); } catch (e2) { txt = ''; }
    var reply = qbParseReply(txt, r.status, uris);
    reply.via = 'page-form';
    return reply;
  } catch (e) {
    pushOpenMode('page-cors-blocked');
    if (simple) {
      // No preflight was involved, so the browser really did send this POST and
      // only refused to hand the reply back. Sending it again would queue the
      // batch twice at the client (and the stock client would then hold the
      // duplicate), so record what actually happened instead.
      return { kind: 'accepted-silent', queued: uris.length, failed: [], status: 0, via: 'page-form',
        opaque: true, detail: 'the POST was sent, its reply cannot be read (qBittorrent sends no ' +
          'Access-Control-Allow-Origin), so nothing here is verified' };
    }
    pushOpenMode('page-cors-retry');
    try {
      // The Content-Type must be on the wire: qBittorrent parses the params out
      // of the body, and a fetch with no Content-Type sends text/plain, which it
      // cannot parse (400 with an empty body, so nothing is queued).
      // No credential header is attached here on purpose: mode:'no-cors' makes
      // the request CORS-simple, and an Authorization header set from a page
      // cannot ride a simple request (that mode allows no preflight), so the
      // client would refuse it. Report that instead of inventing a queue count
      // for a request the client rejects.
      var simpleHdr = { 'Content-Type': 'application/x-www-form-urlencoded' };
      await fetch(url, { method: 'POST', mode: 'no-cors', headers: simpleHdr, body: qbFormBody(qbCfg, uris) });
      if (qbNeedsCreds(qbCfg)) {
        return { kind: 'cred-refused', queued: 0, failed: [], status: 401, via: 'page-form',
          detail: 'the page can only send this POST without credentials, which a WebUI that ' +
            'needs a session refuses (401/403); the configured API key rides the ' +
            'service-worker POST, which already answered' };
      }
      return { kind: 'accepted-silent', queued: uris.length, failed: [], via: 'page-form',
        opaque: true, detail: 'reply unreadable (no-cors); the client queues the batch' };
    } catch (e2) {
      return { kind: 'page-network-error', queued: 0, failed: [],
        detail: 'POST to ' + url + ' failed: ' + (e2 && e2.message ? e2.message : e2) };
    }
  }
}

// Firefox-only WebUI refusal: a page-form reply that is unreadable or
// carries an HTTP error status means the client did NOT queue the batch, so
// Firefox treats an unconfirmed WebUI attempt as a refusal and falls
// through to the click-list. Chromium/Edge keep the terminal behaviour.
function ffWebUiRefused(r) {
  return popupIsFirefox() && !!r &&
    (r.kind === 'unreadable' || r.kind === 'unreadable-error' ||
     (typeof r.status === 'number' && r.status >= 400));
}

// The whole chain, in one place. Tier order is decided by the probe, never
// guessed: webui (reply readable) -> page retry -> fire-and-forget POST ->
// Edge's magnet protocol handler.
async function transportBatch(uris) {
  if (!uris || !uris.length) return { kind: 'noop' };
  window.__qbRefused = null; // per batch: a stale refusal must not label this run
  if (qbRoute && (qbRoute.kind === 'webui' || qbRoute.kind === 'corsless')) {
    if (qbRoute.kind === 'webui') {
      var sw = await sendViaWorker(uris);
      if (sw && (sw.kind === 'ok' || sw.kind === 'partial' || sw.kind === 'accepted-silent')) {
        return sw;
      }
      window.__qbSwReply = sw; // diagnostics: why the worker tier did not win
      pushOpenMode('sw-fell-back:' + (sw && sw.kind ? sw.kind : 'null'));
      // An API key is configured: a page fetch cannot carry it (its preflighted
      // Authorization header is dropped because qBittorrent answers no
      // Access-Control-Allow-Headers, and mode:'no-cors' strips it before
      // sending), so a page POST here would only be refused a second time. The
      // worker's answer IS the client's answer: record it as the refusal and let
      // the magnet hand-off below still open the links, honestly labelled.
      if (qbNeedsCreds(qbCfg)) {
        window.__qbRefused = sw;
        pushOpenMode('cred-refused-fall-magnet');
      } else {
        var pg = await transportFromPage(uris);
        if (pg && pg.kind !== 'page-network-error' && pg.kind !== 'cred-refused') {
          if (ffWebUiRefused(pg)) {
            window.__qbRefused = pg;
            pushOpenMode('webui-refused-fall-magnet-ff');
          } else {
            pg.via = pg.via || 'webui-page';
            return pg;
          }
        }
        if (pg && pg.kind === 'cred-refused') {
          window.__qbRefused = pg;
          pushOpenMode('cred-refused-fall-magnet');
        } else {
          pushOpenMode('webui-unreachable-from-page');
        }
      }
    } else {
      // the client sends no CORS headers: its answer cannot be read from any
      // context, so go straight to the simple POST that is actually sent
      pushOpenMode('corsless-skip-worker');
      var pgc = await transportFromPage(uris);
      if (pgc && pgc.kind !== 'page-network-error' && pgc.kind !== 'cred-refused') {
        if (ffWebUiRefused(pgc)) {
          window.__qbRefused = pgc;
          pushOpenMode('webui-refused-fall-magnet-ff');
        } else {
          pgc.via = pgc.via || 'webui-page';
          return pgc;
        }
      }
      if (pgc && pgc.kind === 'cred-refused') {
        window.__qbRefused = pgc;
        pushOpenMode('cred-refused-fall-magnet');
      } else {
        pushOpenMode('webui-unreachable-from-page');
      }
    }
  }
  pushOpenMode('magnet-handoff');
  // Hand the batch to the background worker, which sequences one launch at a
  // time outside this panel's lifetime. Only when this context has no worker
  // does the same loop run here.
  var viaSw = await handoffViaWorker(uris);
  var launched = 0;
  var how = 'background';
  if (viaSw && viaSw.kind === 'magnet') {
    launched = (typeof viaSw.launched === 'number') ? viaSw.launched : null;
    how = (launched === null) ? 'background-lost' : 'background';
    pushOpenMode(launched === null ? 'handoff-sw-lost' : 'handoff-sw');
    window.__magnetHandoff = viaSw;
  } else if (viaSw && viaSw.kind !== 'sw-handoff-unavailable') {
    // The worker took the batch and never answered (the panel closed mid-run).
    // Do NOT relaunch: that would prompt every remaining link twice. Report
    // "not counted" instead of inventing a number.
    launched = null;
    how = 'background-lost';
    pushOpenMode('handoff-sw-lost');
    window.__magnetHandoff = viaSw;
  } else {
    if (viaSw && viaSw.kind === 'sw-handoff-unavailable') pushOpenMode('handoff-sw-unavailable');
    else pushOpenMode('handoff-local');
    // Launch every hand-off first (launchSeq restarts so the FIRST link of this
    // batch is not delayed), then close the tabs they leave behind. A failing
    // link is counted and reported, never a silent stop.
    launchSeq = 0;
    for (var i = 0; i < uris.length; i++) {
      if (await openMagnet(uris[i])) launched++;
    }
    // The LAST hand-off still waits for its prompt: settle it before the sweep
    // so a pending tab is never closed (closing a tab cancels the prompt behind
    // it, which is the hand-off losing that magnet at the client).
    await awaitPriorHandoff();
    await cleanupTabs();
    how = 'popup';
  }
  window.__magnetLaunched = (launched === null ? '?' : launched) + '/' + uris.length;
  var refused = window.__qbRefused;
  return { via: 'magnet', kind: 'magnet', launched: launched, how: how,
    refusedFrom: (refused && (refused.via || 'webui')) || null,
    refusedDetail: (refused && (refused.detail || refused.kind)) || null,
    // Which credential rung the worker last ended on and every rung it asked the
    // client with, so the popup can name the headers that were refused instead of
    // making the user guess which setting is wrong.
    refusedRung: (refused && refused.credRung) || null,
    refusedAttempts: (refused && refused.attempts) || [] };
}

async function transportOne(uri) {
  return await transportBatch([uri]);
}

// add a torrent: record it in the log (awaited so callers can assert/screenshot
// right after) and hand the magnet to whichever transport is routed.
async function addOne(item) {
  await addLogEntry(item);
  await transportOne(item.uri);
}

async function addOneSafe(item) {
  await addLogEntry(item);
  try {
    await transportOne(item.uri);
  } catch (e) {
    console.error('[magnets+] add failed: ' + (e && e.message));
  }
}

// When opened with ?testfixture=<url> (the toolbar-icon popup never carries
// this param), open that URL in a tab first so the scan has a "current tab"
// to work on.
async function ensureFixture() {
  var m = /(?:[?&])testfixture=([^&#]+)/.exec(location.search);
  if (!m) return;
  var url = decodeURIComponent(m[1]);
  try {
    var tabs = await chrome.tabs.query({ currentWindow: true });
    for (var q = 0; q < tabs.length; q++) {
      if (tabs[q].url === url) return; // fixture tab already exists
    }
    var id = tabIdOf(await chrome.tabs.create({ url: url }));
    for (var w = 0; w < 20; w++) {
      await sleep(250);
      // tabs.get, not query({tabId}): query rejects that selector outright.
      var t = null;
      try { t = await chrome.tabs.get(id); } catch (e2) { return; }
      if (t && t.url && /^https?:/i.test(t.url)) return;
    }
  } catch (e) { /* fixture tab failed; scan will report it */ }
}

async function main() {
  var st = makeEl('p', 'status', 'Scanning the focused tab for magnet links\u2026');
  root.appendChild(st);

  await loadState();
  pruneOld();
  await ensureFixture();
  await probeQb(); // decide the transport before anything is added

  var src = await findSourceTab();
  if (!src) {
    window.__scanResult = { reason: 'no-web-tab' };
    root.appendChild(makeEl('p', 'warn', 'No regular web page is open in this window. Click the icon while you are viewing a page that contains magnet links.'));
    showSettingsPanel();
    return;
  }
  window.__scanResult = { scannedTab: src.url };

  var uris;
  try {
    uris = await scanTab(src.id);
  } catch (e) {
    var hint = (/^file:/i.test(src.url)
      ? 'The page is a local file. To scan file:// pages, open "Extensions \u2192 Magnet Link One-Clicker" in your browser and allow file access.'
      : 'The extension cannot scan this page (your browser\'s own pages and the web store are off-limits).');
    root.appendChild(makeEl('p', 'err', 'Could not scan the page: ' + (e && e.message ? e.message : e) + ' ' + hint));
    window.__scanResult = { reason: 'scan-error', scannedTab: src.url, error: e && e.message };
    return;
  }

  if (!uris || uris.length === 0) {
    window.__scanResult = { scannedTab: src.url, found: 0, fresh: 0, dup: 0, days: days, logLen: log.length };
    root.appendChild(makeEl('p', 'warn', 'No magnet links found on this page.'));
    showSettingsPanel();
    return;
  }

  var items = uris.map(function (u) {
    var p = parseMagnet(u);
    return { uri: u, name: p.name, size: p.size, key: p.key };
  });

  var seenKeys = {};
  log.forEach(function (e) { seenKeys[logKey(e.name, e.size)] = e; });
  var dup = [];
  var fresh = [];
  for (var i = 0; i < items.length; i++) {
    if (seenKeys[items[i].key]) {
      dup.push(items[i]);
    } else {
      fresh.push(items[i]);
      seenKeys[items[i].key] = { name: items[i].name, size: items[i].size, at: Date.now() };
    }
  }

  root.appendChild(makeEl('h3', null,
    'Found ' + items.length + ' magnet link(s) on this page.'));

  // Say up front which transport will run, rather than leaving it a silent
  // fallback.
  if (qbRoute && qbRoute.kind !== 'webui' && qbRoute.kind !== 'corsless') {
    root.appendChild(makeEl('p', 'warn',
      'qBittorrent WebUI not used (' + (qbRoute.detail || qbRoute.kind) +
      ') \u2014 links fall back to the browser\'s magnet handler' +
      (popupIsFirefox()
        ? ', on a click-list page: click each magnet link once and allow Firefox\'s prompt.'
        : ', one staggered tab per link.') + ' ' +
      (qbRoute.kind === 'auth' ? 'Paste qBittorrent\'s WebUI API key into the Options page field.' :
        'Enable the WebUI in qBittorrent and set its port on the Options page.')));
  }

  // The decision block order, exactly as the user asked for it: the summary
  // line ("X torrent(s) ... were already added"), then the Yes-to-all /
  // No-to-all pair DIRECTLY UNDER THE SUMMARY but ABOVE the per-file Yes/No
  // rows. A user who can decide for everything at once gets the verdict
  // before ever reading the individual dialogs.
  var pending = [];
  if (dup.length) {
    root.appendChild(makeEl('p', 'warn',
      dup.length + ' torrent(s) with the same name and size were already added within the last ' + days + ' day(s).'));
    var yesAll = makeEl('button', null, 'Yes to all');
    var noAll = makeEl('button', null, 'No to all');
    // under the "already added" summary, above the rows: the batch decision
    // belongs where a user can act on it without hunting through the
    // individual boxes first.
    root.appendChild(yesAll);
    root.appendChild(noAll);
    var rowsHost = makeEl('div', 'rows');
    root.appendChild(rowsHost);
    for (var d = 0; d < dup.length; d++) {
      let it = dup[d];
      let prev = seenKeys[it.key];
      let row = makeEl('div', 'duprow');
      row.appendChild(makeEl('p', null,
        '\u26a0 ' + (it.name || it.uri) + ' (' + fmtSize(it.size) + ') was already added ' +
        relDate(prev.at) + '. Add it to the torrent client again?'));
      let yesBtn = makeEl('button', null, 'Yes');
      let noBtn = makeEl('button', null, 'No');
      let decide = function (yes) {
        return async function () {
          if (it.decided) return;
          it.decided = true;
          yesBtn.textContent = yes ? 'Added \u2713' : 'No \u2713';
          noBtn.textContent = yes ? 'No' : 'Skipped \u2713';
          yesBtn.disabled = noBtn.disabled = true;
          if (yes) {
            // Awaited: "Yes to all" then runs its hand-offs one at a time, so
            // Edge never has two magnet prompts pending at once (awaitPriorHandoff).
            await addOneSafe(it);
            root.appendChild(makeEl('p', 'ok', 'Added ' + (it.name || it.uri) + ' to the torrent client.'));
          } else {
            root.appendChild(makeEl('p', 'muted', 'Skipped ' + (it.name || it.uri) + '.'));
          }
        };
      };
      let actYes = decide(true);
      let actNo = decide(false);
      yesBtn.addEventListener('click', actYes);
      noBtn.addEventListener('click', actNo);
      row.appendChild(yesBtn);
      row.appendChild(makeEl('br'));
      row.appendChild(noBtn);
      rowsHost.appendChild(row);
      pending.push({ it: it, actYes: actYes, actNo: actNo, yesBtn: yesBtn, noBtn: noBtn });
    }
    // The batch buttons run the SAME per-row closures the individual buttons
    // are wired to, so "No to all" is no longer an invisible flag: every row
    // shows the Skipped check marks and the popup prints the Skipped line,
    // exactly like clicking each row's own No button (and Yes to all matches
    // its per-row Yes: check marks + the Added line).
    yesAll.addEventListener('click', async function () {
      // Firefox-only batching: the click-list fallback renders every URI in
      // one handoff.html tab, so "Yes to all" must hand the whole set to
      // transportBatch() once instead of one handoff tab per row.
      // Chromium/Edge keep the sequential per-row path (one pending prompt at
      // a time), and individual Yes clicks stay single-URI.
      if (popupIsFirefox()) {
        var batchItems = [];
        for (var pF = 0; pF < pending.length; pF++) {
          var pEntry = pending[pF];
          if (pEntry.it.decided) continue;
          pEntry.it.decided = true;
          pEntry.yesBtn.textContent = 'Added ✓';
          pEntry.noBtn.textContent = 'No';
          pEntry.yesBtn.disabled = pEntry.noBtn.disabled = true;
          batchItems.push(pEntry.it);
        }
        if (!batchItems.length) return;
        for (var bLog = 0; bLog < batchItems.length; bLog++) await addLogEntry(batchItems[bLog]);
        try {
          await transportBatch(batchItems.map(function (it) { return it.uri; }));
        } catch (e) {
          console.error('[magnets+] Yes-to-all batch failed: ' + (e && e.message));
        }
        for (var bLine = 0; bLine < batchItems.length; bLine++) {
          root.appendChild(makeEl('p', 'ok', 'Added ' + (batchItems[bLine].name || batchItems[bLine].uri) + ' to the torrent client.'));
        }
        return;
      }
      for (var pA = 0; pA < pending.length; pA++) {
        if (!pending[pA].it.decided) await pending[pA].actYes();
      }
    });
    noAll.addEventListener('click', async function () {
      for (var pB = 0; pB < pending.length; pB++) {
        if (!pending[pB].it.decided) await pending[pB].actNo();
      }
    });
  }

  var qbLast = null;
  if (fresh.length) {
    // The log is written before the hand-off, exactly as addOneSafe does per
    // Yes-click, so a failed transport still leaves the entry the duplicate
    // warning depends on.
    for (var f0 = 0; f0 < fresh.length; f0++) await addLogEntry(fresh[f0]);
    var freshUris = fresh.map(function (it) { return it.uri; });
    // One code path for every tier: transportBatch() decides from the probe
    // whether that is a single WebUI POST or Edge's staggered hand-off.
    qbLast = await transportBatch(freshUris);
    if (qbLast.via === 'magnet') {
      var lm = qbLast.launched;
      // The WebUI tiers answer first when they are routed, and a refusal there
      // is not a detail to bury: the user has to see that the client said no and
      // that Edge was used instead, otherwise a credentialed WebUI looks like it
      // worked.
      if (qbLast.refusedFrom) {
        var att = qbLast.refusedAttempts || [];
        var attTxt = '';
        for (var ai = 0; ai < att.length; ai++) {
          attTxt += (ai ? ', ' : '') + (att[ai].id || '?') + ' \u2192 ' + (att[ai].status || '?');
        }
        root.appendChild(makeEl('p', 'err',
          'WebUI transport refused the batch (' + qbLast.refusedFrom + ': ' +
          (qbLast.refusedDetail || '') + (attTxt ? ', rungs tried: ' + attTxt : '') +
          ') \u2014 nothing was queued there.'));
      }
      if (lm === undefined || lm === null) {
        root.appendChild(makeEl('p', 'ok',
          popupIsFirefox()
            ? 'Opened the Firefox click-list page with ' + fresh.length + ' magnet link(s) \u2014 click each link once and allow Firefox\'s prompt.'
            : 'Handed ' + fresh.length + ' magnet link(s) to the background hand-off, which opens them one at a ' +
              'time \u2014 it has not reported a final count to this panel.'));
      } else {
        root.appendChild(makeEl('p', 'ok',
          'Added ' + lm + ' new torrent(s) to your client \u2014 your browser handed each magnet link to the torrent client you configured for magnet links.'));
        if (lm < fresh.length) {
          root.appendChild(makeEl('p', 'err',
            'Your browser refused ' + (fresh.length - lm) + ' of the hand-offs; open those magnets by hand or turn the qBittorrent WebUI transport on.'));
        }
      }
    } else {
      root.appendChild(makeEl('p', 'ok', qbReplyText(qbLast, fresh.length)));
      if (qbLast.failed && qbLast.failed.length) {
        for (var fb = 0; fb < qbLast.failed.length; fb++) {
          root.appendChild(makeEl('p', 'err', 'Rejected by the WebUI: ' + qbLast.failed[fb].name +
            ' \u2014 ' + qbLast.failed[fb].error));
        }
      }
    }
    // badge chip at the very top: how many torrents really got queued
    var badge = makeEl('div', 'badge',
      qbLast.via === 'magnet'
        ? (typeof qbLast.launched === 'number'
            ? qbLast.launched + ' added \u2713 via the browser'
            : fresh.length + ' handed \u2713 via the browser')
        : qbBadgeText(qbLast));
    if (badge.textContent) {
      if (root.firstChild) root.insertBefore(badge, root.firstChild);
      else root.appendChild(badge);
    }
  }

  if (!dup.length && !fresh.length) {
    root.appendChild(makeEl('p', 'warn', 'No magnet links to add.'));
  }

  window.__scanResult = {
    scannedTab: src.url,
    found: items.length,
    fresh: fresh.length,
    dup: dup.length,
    days: days,
    logLen: log.length,
    openModes: window.__openModes || [],
    qbRoute: qbRoute && qbRoute.kind,
    qbEndpoint: qbRoute && qbRoute.endpoint,
    qbVia: qbLast && qbLast.via,
    qbReply: qbLast && { kind: qbLast.kind, queued: qbLast.queued || 0, failed: qbLast.failed || [],
      sw: qbLast.sw === true, opaque: qbLast.opaque === true, endpoint: qbLast.endpoint || '',
      // How many magnets the hand-off actually launched, next to how many the
      // client queued: "only one link opened" is a claim about this number, so
      // it has to be readable, not inferred from the tab strip.
      launched: (qbLast.launched === undefined || qbLast.launched === null) ? null : qbLast.launched,
      // Which credential rung the worker ended on and every rung the client
      // answered, so a refusal can be reported as "these headers, these codes"
      // instead of a guess about what the user's settings got wrong.
      credRung: qbLast.credRung || null, attempts: qbLast.attempts || [],
      refusedFrom: qbLast.refusedFrom || null, refusedDetail: qbLast.refusedDetail || null,
      refusedRung: qbLast.refusedRung || null, refusedAttempts: qbLast.refusedAttempts || [] }
  };
  window.__qbStatus = window.__scanResult;
  console.info('[magnets+] scan: ' + JSON.stringify(window.__scanResult));
  showSettingsPanel();
}

function showSettingsPanel() {
  var h = makeEl('h3', null, 'Log & settings');
  root.appendChild(h);
  root.appendChild(makeEl('p', 'muted',
    'The log covers everything added in the last ' + days + ' day(s). Entries older than that are forgotten.'));

  root.appendChild(makeEl('label', null, 'Change the period (whole days, 1\u20133650): '));
  var inp = makeEl('input', '');
  inp.type = 'number';
  inp.min = 1;
  inp.max = 3650;
  inp.placeholder = String(days);
  root.appendChild(inp);
  root.appendChild(makeEl('label', null, 'qBittorrent WebUI port (0 = only ever use the browser\u2019s magnet handler): '));
  var portInp = makeEl('input', '');
  portInp.type = 'number';
  portInp.min = 0;
  portInp.max = 65535;
  portInp.placeholder = String(qbCfg.port);
  root.appendChild(portInp);
  root.appendChild(makeEl('label', null, 'WebUI API key (the one qBittorrent prints in its Web UI settings): '));
  var keyInp = makeEl('input', '');
  keyInp.type = 'text';
  keyInp.placeholder = qbCfg.apikey ? '(already set)' : '(none)';
  root.appendChild(keyInp);
  var saveBtn = makeEl('button', null, 'Save');
  saveBtn.addEventListener('click', function () {
    var v = parseInt(inp.value, 10);
    if (!v || v < 1 || v > 3650) return;
    days = v;
    var pv = parseInt(portInp.value, 10);
    if (!isNaN(pv) && pv >= 0 && pv <= 65535) {
      if (pv === 0) qbCfg.enabled = false;
      else {
        qbCfg.enabled = true;
        qbCfg.port = pv;
      }
    }
    if (keyInp.value) qbCfg.apikey = keyInp.value.trim();
    pruneOld();
    saveState();
    saveBtn.textContent = 'Saved \u2713 (' + days + ' days, WebUI ' +
      (qbCfg.enabled ? qbCfg.host + ':' + qbCfg.port : 'off') + ')';
  });
  root.appendChild(saveBtn);

  var recent = log.slice().sort(function (a, b) { return b.at - a.at; }).slice(0, 25);
  if (!recent.length) {
    root.appendChild(makeEl('p', 'muted', 'Nothing in the log yet.'));
    return;
  }
  var ul = makeEl('ul', 'loglist');
  recent.forEach(function (e) {
    var li = makeEl('li');
    li.textContent = (e.name || 'unnamed') + ' \u2014 ' + fmtSize(e.size) +
      ' \u2014 added ' + relDate(e.at);
    ul.appendChild(li);
  });
  root.appendChild(ul);
  root.appendChild(makeEl('p', 'muted', 'Showing ' + recent.length + ' of ' + log.length + ' logged torrents.'));
}

(async function () {
  try {
    await main();
  } catch (e) {
    try {
      root.appendChild(makeEl('p', 'err', 'Magnet Link One-Clicker hit an error: ' + (e && e.message ? e.message : e)));
    } catch (e2) { /* popup closed mid-run */ }
  }
  window.__ready = true;
})();
