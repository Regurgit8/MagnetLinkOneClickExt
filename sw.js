// Magnet Link One-Clicker — background service worker.
//
// This is the transport side of the extension: the popup page scrapes magnet
// links and hands the whole batch over in ONE postMessage; this worker asks
// the user's torrent client to queue them and reports what the client
// accepted. When the WebUI cannot take the batch, this worker also starts the
// magnet-protocol hand-off: it stores the batch and opens handoff.html, because
// the one-at-a-time sequence must outlive both the popup (the external-protocol
// prompt destroys it) and this worker (Edge terminates it seconds later).
//
// qb.js is the shared transport source: the popup page loads the same bytes as
// <script src="qb.js">, this worker pulls them in with importScripts. A host
// that builds this worker from a Blob concatenates the same qb.js bytes in
// front (a relative importScripts cannot resolve there), so both paths run the
// shipped qb.js and there is exactly one request builder and reply reader.

var QB_SW = true;
try {
  importScripts('qb.js');
} catch (e) {
  QB_SW = false; // the concatenated copy in front already defines qb.js
}

// Tier 1: the service worker's POST. Its request is not sent from a page
// context, so it is the only tier that can put Authorization: Bearer on
// the wire at all, and when the client answers with CORS headers its reply is
// readable too, which is what produces a verified queue count. A stock
// qBittorrent answers neither (no Access-Control-Allow-Origin, 501 to
// OPTIONS), so this tier reports what was attempted, never a queue: the
// attempts list records each rung's outcome.
//
// The parameters travel in an application/x-www-form-urlencoded body: a
// JSON body can answer 400 with an EMPTY body (no urls are seen, so
// nothing is queued), while some builds read both shapes. The JSON form is
// retried only when the form was refused with a parameter error (400/409),
// which covers a build that drops form support.
//
// Credentials ride this request as ONE rung at a time, taken from qbCredRungs
// (qb.js), and the first rung the client accepts wins. One rung per request is
// what lets the popup name the shape that actually ran: the only credential
// is Authorization: Bearer <[WebUI] APIKey>, so the chain is the Bearer
// rung first and the credential-free one last, and even a wrong key costs
// the client exactly two POSTs. Each rung therefore states what it proves,
// and the popup repeats the one that actually ran.
function swPostRung(cfg, uris, rung) {
  var headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  var h = (rung && rung.headers) || {};
  for (var k in h) {
    if (h[k]) headers[k] = h[k];
  }
  return fetch(qbEndpoint(cfg), {
    method: 'POST', headers: headers, body: qbFormBody(cfg, uris),
    credentials: 'omit',
  });
}

function swPostJson(cfg, uris, rung) {
  var headers = { 'Content-Type': 'application/json' };
  var h = (rung && rung.headers) || {};
  for (var k2 in h) {
    if (h[k2]) headers[k2] = h[k2];
  }
  return fetch(qbEndpoint(cfg), {
    method: 'POST', headers: headers, body: qbRequestBody(cfg, uris),
    credentials: 'omit',
  });
}

// Start one rung's request and normalise a SYNCHRONOUS throw into a rejected
// Promise: fetch rejects its promise when the browser refuses to put a
// credentialed request on the wire (the preflight answer carries no
// Access-Control-Allow-Headers), and it throws outright for a malformed
// endpoint; both mean "the client gave this rung no answer", so the rung loop
// keeps walking and records the rung either way.
function swSendRung(cfg, uris, rung) {
  try {
    return swPostRung(cfg, uris, rung);
  } catch (e) {
    return Promise.reject(e);
  }
}

// Walk the rungs; answer with the response the client preferred plus what was
// tried, so a 401 can be reported as "these rungs, these answers" rather than
// as a guess.
function swPostBatch(cfg, uris) {
  var rungs = qbCredRungs(cfg);
  var attempts = [];
  var best = null;
  var blocked = 0;
  function attempt(i) {
    if (i >= rungs.length) return Promise.resolve(null);
    var rung = rungs[i];
    // The rung is recorded BEFORE it is sent, so a rung the browser never put
    // on the wire still appears in the list the popup prints.
    var rec = { id: rung.id, status: null };
    attempts.push(rec);
    return swSendRung(cfg, uris, rung).then(function (resp) {
      // An OPAQUE response has status 0: the browser sent the request but the
      // client answered no Access-Control-Allow-Origin, so the body cannot be
      // read and nothing about the answer is known. Label it, because printing
      // "none -> 0" in the popup log reads like a success code.
      rec.status = resp.status === 0 ? 'opaque' : resp.status;
      resp.rungId = rung.id;
      resp.attempts = attempts;
      if (resp.status !== 0 && resp.status < 400) return Promise.resolve(resp);
      if (resp.status === 0) {
        // Sent, unreadable: never claim it as the accepted rung, since a client
        // that needs a session refuses exactly this credential-free request.
        if (!best) best = resp;
        return attempt(i + 1);
      }
      if (!best || resp.status < best.status) best = resp;
      return attempt(i + 1);
    }, function (e) {
      // No answer at all, which is not the client saying no: a POST carrying
      // Authorization is not a simple request, so the browser sends it only
      // after a preflight, and a stock qBittorrent answers OPTIONS with 501
      // and no Access-Control-Allow-Headers, so the request never left. Record
      // it and try the next rung anyway, so the popup can name every rung it
      // asked the client for instead of printing nothing.
      rec.status = 'blocked';
      blocked++;
      return attempt(i + 1);
    });
  }
  return attempt(0).then(function (win) {
    var chosen = win || best;
    if (!chosen) {
      // Every rung got an answer or nothing at all. All-nothing is the CORS
      // case above, which the caller reports separately from "refused".
      if (!blocked) return null;
      return { noReply: true, blocked: blocked, attempts: attempts };
    }
    if (chosen.status === 0) {
      // Opaque: the request went out, the client's answer cannot be read.
      return { noBody: true, attempts: attempts, rungId: chosen.rungId || null };
    }
    // A 400/409 is a parameter-shape refusal, not an auth one: master reads the
    // JSON body too, so retry once with the SAME rung. A 401/403 is the auth
    // gate answering the same way for every body shape, so it is not retried.
    if (chosen.status !== 400 && chosen.status !== 409) return chosen;
    return swPostJson(cfg, uris, { id: chosen.rungId,
      headers: rungHeadersFor(rungs, chosen.rungId) }).then(function (r2) {
      attempts.push({ id: (chosen.rungId || 'none') + '/json', status: r2.status });
      r2.rungId = (chosen.rungId || 'none') + '/json';
      r2.attempts = attempts;
      if (r2.status < chosen.status) return r2;
      return chosen;
    });
  });
}

// Look a rung back up by its id, so the JSON retry carries the same
// credentials the form attempt used.
function rungHeadersFor(rungs, id) {
  if (id && id.indexOf('/json') > 0) id = id.slice(0, id.indexOf('/json'));
  for (var i = 0; i < rungs.length; i++) {
    if (rungs[i].id === id) return rungs[i].headers;
  }
  return null;
}

// --- Fallback transport: Edge's magnet protocol handler ---------------------
//
// The sequence is one-at-a-time because a pending external-protocol prompt
// blocks every later magnet navigation (later tabs are replaced with
// about:blank#blocked and the handler is never asked).
//
// It cannot run in the popup (the prompt takes focus, and the panel is
// destroyed the instant it loses focus), and it cannot run here either:
// this worker is terminated a few seconds after the message port that
// woke it closes, which is far shorter than a prompt the user has not
// answered yet. A document has no such lifetime, so the worker stores the
// batch and opens handoff.html in a background tab; that page runs the
// loop and closes itself when done.

var HANDOFF_KEY_PREFIX = 'magnetHandoff:';
var swHandoffWaiters = [];

function swHandoffKey(job) {
  return HANDOFF_KEY_PREFIX + (job && job.id ? job.id : 'legacy');
}

function swTabIdOf(created) {
  return (created && typeof created === 'object' && typeof created.id === 'number') ? created.id : created;
}

async function swHandoffStore(job) {
  // Keyed by job id, so two hand-offs started in quick succession (a second
  // Yes before the first tab has read its batch) keep separate slots instead
  // of the second store clobbering the first batch before it renders.
  var key = swHandoffKey(job);
  try {
    await chrome.storage.session.set({ [key]: job });
  } catch (e) {
    await chrome.storage.local.set({ [key]: job });
  }
}

// Firefox detection for the background context: Firefox exposes the
// `browser` global in event pages; Chromium/Edge never do. Gates only the
// Firefox click-list reply shape below; every Chromium path is unchanged.
function swIsFirefox() {
  try { return typeof browser !== 'undefined' && !!(browser && browser.runtime); } catch (e) { return false; }
}

// Open the page that owns the sequence. It reads the stored job, so this only
// has to create one background tab. The job carries an id so a completion
// report can only ever settle the batch that produced it.
async function swStartHandoff(uris, delayMs, active) {
  var job = {
    id: 'h' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    uris: uris, i: 0, delay: delayMs, tabId: null, launched: 0,
    failed: [], tabs: [], waiting: 0, at: Date.now(), running: 0,
  };
  await swHandoffStore(job);
  var created = await chrome.tabs.create({
    url: chrome.runtime.getURL('handoff.html') + '?job=' + encodeURIComponent(job.id),
    active: !!active,
  });
  return { tabId: swTabIdOf(created), id: job.id };
}

// The helper page reports the real count when it finishes. A worker that
// outlives the message answers with it; one that does not leaves the popup to
// report "handed off" without a count, which is what it does anyway once its
// panel is gone.
//
// `batch` restricts the answer to the waiter for that batch, so a slow first
// run can never mislabel a second one.
function swHandoffSettle(msg, batch) {
  var list = swHandoffWaiters;
  var keep = [];
  for (var i = 0; i < list.length; i++) {
    var w = list[i];
    if (batch && w.batch !== batch) { keep.push(w); continue; }
    var base = {
      via: 'magnet', kind: 'magnet', how: 'background',
      total: (msg && msg.total) || w.total,
    };
    if (!msg) {
      base.launched = null; // unknown, never invented
      base.failed = [];
      base.waiting = 0;
    } else {
      base.launched = msg.launched;
      base.failed = msg.failed || [];
      base.waiting = msg.waiting || 0;
      base.tabs = msg.tabs || [];
      base.sw = true;
    }
    try { w.reply(base); } catch (e) { /* port closed: nobody is listening */ }
  }
  swHandoffWaiters = keep;
}

// Reply on the port the page handed us when there is one; a message sent
// without a port arrives with ev.ports empty, and self.postMessage is the
// service-worker equivalent, so the batch is never silently dropped.
function swReply(port, obj) {
  if (port) {
    port.postMessage(obj);
    return;
  }
  try {
    self.postMessage(obj);
  } catch (e) {
    // nowhere to answer; the page's transport chain falls to the next rung.
  }
}

// One batch, one answer. Kept transport-agnostic so the same logic answers a
// MessageChannel port (self.onmessage) and chrome.runtime.sendMessage
// from the popup (the shipped path): the caller supplies `reply`.
function swProcessMessage(msg, reply) {
  msg = msg || {};
  if (msg.type === 'magnethandoff') {
    swProcessHandoff(msg, reply);
    return;
  }
  if (msg.type !== 'magnetbatch') {
    reply({ kind: 'sw-unknown-message', detail: 'expected type=magnetbatch or magnethandoff' });
    return;
  }
  var v = qbValidUris(msg.uris);
  if (!v.uris.length) {
    reply({ kind: 'sw-rejected', queued: 0, failed: [], detail: 'no magnet: URI in the batch' });
    return;
  }
  var cfg = qbConfig(msg.cfg);
  if (!cfg.enabled) {
    reply({ kind: 'sw-disabled', queued: 0, failed: [], detail: 'WebUI transport disabled' });
    return;
  }
  var sent = v.uris.length;
  swPostBatch(cfg, v.uris).then(function (resp) {
    if (!resp) {
      reply({
        kind: 'rejected', queued: 0, failed: [],
        detail: 'every credential rung was refused by ' + qbEndpoint(cfg) +
          ': the client needs a session this request could not start',
        endpoint: qbEndpoint(cfg), sent: sent, sw: true,
      });
      return;
    }
    if (resp.noReply) {
      // Nothing got an answer: the browser refused to send a credentialed
      // request, so nothing was queued. Say exactly that, with the rungs it
      // asked for, and never a queue count.
      reply({
        kind: 'sw-cors-blocked', queued: 0, failed: [],
        detail: 'no credential rung got any answer from ' + qbEndpoint(cfg) +
          ': a POST carrying Authorization is not a simple request, so the browser' +
          ' sends it only after the client answers the preflight with Access-Control-Allow-Headers,' +
          ' and it answers nothing, so nothing was queued here',
        endpoint: qbEndpoint(cfg), sent: sent, sw: true, credRung: null,
        attempts: resp.attempts || [],
      });
      return;
    }
    if (resp.noBody) {
      // Sent, unreadable (opaque reply): the client answered no CORS headers,
      // so no queue count may be claimed for it.
      reply({
        kind: 'unreadable', queued: 0, failed: [],
        detail: 'a request was sent, its reply cannot be read: qBittorrent answers no' +
          ' Access-Control-Allow-Origin, so nothing here is verified',
        endpoint: qbEndpoint(cfg), sent: sent, sw: true, status: 0,
        credRung: resp.rungId || null, attempts: resp.attempts || [],
      });
      return;
    }
    return resp.text().then(function (t) {
      var out = qbParseReply(t, resp.status, v.uris);
      out.endpoint = qbEndpoint(cfg);
      out.sent = sent;
      out.sw = true;
      out.credRung = resp.rungId || null;
      out.attempts = resp.attempts || [];
      reply(out);
    });
  }).catch(function (e) {
    reply({
      kind: 'sw-network-error',
      queued: 0,
      failed: [],
      detail: 'POST to ' + qbEndpoint(cfg) + ' failed: ' + (e && e.message ? e.message : e),
    });
  });
}

// The hand-off message: same batch, different transport. The popup sends this
// only after the WebUI tiers refused (or were not configured), and it does not
// matter whether the panel is still alive when the answer lands.
function swProcessHandoff(msg, reply) {
  var v = qbValidUris(msg.uris);
  if (!v.uris.length) {
    reply({ kind: 'sw-rejected', launched: 0, total: 0, failed: [], detail: 'no magnet: URI in the batch' });
    return;
  }
  var delay = (typeof msg.delay === 'number' && msg.delay >= 0 && msg.delay <= 5000) ? msg.delay : 400;
  swStartHandoff(v.uris, delay, swIsFirefox()).then(function (started) {
    if (swIsFirefox()) {
      // Firefox click-list: the handoff page never sends a done report (it
      // stays open for manual clicks), so waiting on the waiter would hold
      // the popup for the full 20 s settle timeout on every Yes. Answer
      // immediately: the tab is open, the count is unknown by design.
      reply({ via: 'magnet', kind: 'magnet', how: 'background', total: v.uris.length,
        launched: null, failed: [], waiting: 0, sw: true });
      return;
    }
    var waiter = { reply: reply, total: v.uris.length, tabId: started.tabId, batch: started.id };
    swHandoffWaiters.push(waiter);
    // A worker that is still alive answers when the helper page reports back.
    // If it was restarted, the message port closed and the popup already
    // reported what it could; the batch itself continues in the helper page.
    setTimeout(function () {
      if (swHandoffWaiters.indexOf(waiter) === -1) return; // already settled
      swHandoffSettle(null, started.id); // answer "count unknown" rather than hang
    }, 20000);
  }).catch(function (e) {
    reply({
      kind: 'sw-handoff-unavailable', launched: 0, total: v.uris.length, failed: [],
      detail: 'could not open the hand-off page: ' + (e && e.message ? e.message : e),
    });
  });
}

function swHandleMessage(ev) {
  var port = ev.ports && ev.ports.length ? ev.ports[0] : null;
  swProcessMessage(ev.data, function (obj) { swReply(port, obj); });
}

// The shipped path: the popup's chrome.runtime.sendMessage wakes this worker
// and this listener answers it. Returning true keeps the reply channel open
// until the async reply lands.
var SW_HAS_RUNTIME = false;
try {
  SW_HAS_RUNTIME = !!(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage &&
    chrome.runtime.onMessage.addListener);
} catch (e) {
  SW_HAS_RUNTIME = false;
}
if (SW_HAS_RUNTIME) {
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (msg && msg.type === 'magnethandoff-done') {
      swHandoffSettle(msg, msg.batch || null);
      return false;
    }
    if (!msg || (msg.type !== 'magnetbatch' && msg.type !== 'magnethandoff')) return false;
    swProcessMessage(msg, sendResponse);
    return true;
  });
}

if (!QB_SW && typeof qbConfig !== 'function') {
  // Neither importScripts nor a concatenated copy gave us the transport code.
  // Say so instead of silently dropping every magnet link.
  self.onmessage = function (ev) {
    swReply(ev.ports && ev.ports.length ? ev.ports[0] : null,
      { kind: 'sw-no-transport', detail: 'qb.js missing in worker scope' });
  };
} else {
  self.onmessage = swHandleMessage;
}
