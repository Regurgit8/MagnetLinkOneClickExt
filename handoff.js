// Magnet Link One-Clicker — fallback hand-off page.
//
// When the WebUI cannot take the batch, the magnets have to be handed to
// the browser's protocol handler one at a time, because a pending
// "open in another application?" prompt blocks every later magnet
// navigation (later tabs are replaced with about:blank#blocked and the
// handler is never asked).
//
// Two contexts cannot run that sequence:
//   - the popup panel: the prompt takes focus and the panel is destroyed;
//   - the MV3 service worker: it is terminated a few seconds after the
//     message port that woke it closes, which is far shorter than a
//     prompt the user has not answered yet.
//
// A document has neither problem. The worker stores the batch and opens this
// page (in a background tab), this page runs the loop, and it closes itself
// when the batch is done. Nothing here is reachable from a web page: it only
// reads the job the worker stored.

var JOB_KEY = 'magnetHandoff';
var JOB_KEY_PREFIX = 'magnetHandoff:';

// The worker passes this tab's batch id as ?job=<id> and stores the job
// under the same key, so concurrent hand-offs never share one slot.
function handoffJobIdFromUrl() {
  try {
    var m = /[?&]job=([A-Za-z0-9_-]+)/.exec(String(location.search || ''));
    return m ? m[1] : null;
  } catch (e) { return null; }
}

function handoffKeyFor(jobOrId) {
  var id = typeof jobOrId === 'string' ? jobOrId : (jobOrId && jobOrId.id);
  return id ? JOB_KEY_PREFIX + id : JOB_KEY;
}

function handoffSleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

// chrome.tabs.create answers with the full tab object, not a bare id.
function handoffTabIdOf(created) {
  return (created && typeof created === 'object' && typeof created.id === 'number') ? created.id : created;
}

// Feature gate for the Firefox-only hand-off paths below. The Chromium/Edge
// paths stay byte-identical; only Firefox sees the other branch. Firefox
// exposes browser.* in every extension context (web-ext's cross-browser
// support), and Chromium/Edge never define window.browser and never carry a
// Firefox UA, so the UA test is only a belt-and-suspenders backup signal.
var IS_FIREFOX = false;
try {
  IS_FIREFOX = typeof window.browser === 'object' &&
    typeof window.browser.runtime === 'object';
} catch (e) { /* stays false */ }
if (!IS_FIREFOX) {
  try {
    IS_FIREFOX = /Firefox\/[0-9]/.test(String(navigator.userAgent || ''));
  } catch (e2) { /* stays false */ }
}

// The pending-hand-off shape: url "" (empty), status "complete" (NOT
// "loading"), the magnet URI in pendingUrl. The status flips to complete
// as soon as the prompt is rendered, so status cannot be used to decide
// the prompt was answered. pendingUrl is the durable signal. Clicking
// Open makes Edge remove the tab (tabs.get then throws); Cancel leaves
// it empty with pendingUrl still set, so it is never removed while a
// decision may still be on screen.
function handoffPending(t, ours) {
  if (!t) return false;
  // A landed URL means the navigation finished: about:blank#blocked when Edge
  // blocked it, or the magnet URI itself on a build that keeps it. Only the
  // magnet URI is still a pending hand-off.
  if (t.url) return /^magnet:/i.test(String(t.url));
  if (/^magnet:/i.test(String(t.pendingUrl || ''))) return true;
  // Briefly, before pendingUrl is populated, a fresh magnet tab is an empty tab
  // that is still loading.
  return String(t.status || 'loading').toLowerCase() === 'loading';
}

// Firefox asks its registered protocol handler on a different code path,
// and the Chromium shapes above do not reach it. Scripted navigations
// (tab creation, synthetic anchor clicks, location changes, window.open,
// iframes) do not reach the handler; Firefox fires the handler only for a
// navigation it treats as user- or add-on initiated, such as a navigation
// from inside an extension document. The launcher page below is that
// extension document: it navigates itself, so this loop keeps running
// in the hand-off tab.
var FF_MECHS = ['loc', 'click'];

// How long to look for Firefox leaving the launcher page: it answers tabs.create
// immediately and never announces the rest, so the only signal is the tab's URL.
var FF_ACCEPT_MS = 2500;
// How long to sit with a live Firefox question page before moving on. Edge's
// wait is unbounded because its tab events announce the decision; Firefox
// announces nothing we can see, so this wait has a ceiling. It is a trade-off:
// past it the next launcher tab would dismiss this question page, and the
// magnet the user was still looking at would be lost in silence.
var FF_DECIDE_MS = 60000;

function handoffFFUrl(mech, uri) {
  // The magnet is part of the launcher URL, so every link of a batch has its
  // own launcher URL and "did this tab leave its launcher?" cannot be confused
  // by the previous link's page. The query is appended after getURL so a
  // browser that validates the path still accepts the launcher.
  return chrome.runtime.getURL('launch.html') + '?m=' + mech +
    '&u=' + encodeURIComponent(uri);
}

function handoffLine(text) {
  var el = document.getElementById('line');
  if (el) el.textContent = text;
}

async function handoffSave(job) {
  var key = handoffKeyFor(job);
  try {
    await chrome.storage.session.set({ [key]: job });
  } catch (e) {
    await chrome.storage.local.set({ [key]: job });
  }
}

async function handoffLoad(jobId) {
  // Explicit id wins; otherwise this tab's ?job= param; only a tab opened
  // without one falls back to the legacy single slot.
  var key = handoffKeyFor(jobId || handoffJobIdFromUrl());
  try {
    var o = await chrome.storage.session.get(key);
    if (o && o[key]) return o[key];
  } catch (e) { /* fall through to local */ }
  try {
    var p = await chrome.storage.local.get(key);
    return (p && p[key]) || null;
  } catch (e2) {
    return null;
  }
}

async function handoffClear(job) {
  var key = handoffKeyFor(job);
  try { await chrome.storage.session.remove(key); } catch (e) { /* not there */ }
  try { await chrome.storage.local.remove(key); } catch (e2) { /* not there */ }
}

// One launch. The anchor fallback is kept for a build that refuses the scheme.
async function handoffLaunch(uri) {
  // Firefox never asks its handler for this tab navigation: Firefox's
  // extension-page navigation policy refuses the attempt, not handler
  // absence. The launcher page, an extension document, navigates itself
  // instead - from its external launch script, because an inline script
  // in a moz-extension page never runs. Chromium/Edge never take this
  // branch.
  if (IS_FIREFOX) return await handoffLaunchFF(uri);
  try {
    return { id: handoffTabIdOf(await chrome.tabs.create({ url: uri, active: true })), mode: 'tabs.create' };
  } catch (e) {
    var blank = handoffTabIdOf(await chrome.tabs.create({ url: 'about:blank', active: true }));
    await chrome.scripting.executeScript({
      target: { tabId: blank },
      func: function (u) {
        var a = document.createElement('a');
        a.href = u;
        document.body.appendChild(a);
        a.click();
      },
      args: [uri],
    });
    return { id: blank, mode: 'blank-click' };
  }
}

// The launcher tab's verdict. Firefox keeps the launcher page when it refuses a
// navigation, and takes it away (to the question page, which holds the magnet
// URI) when it accepts one, so "the tab left the launcher URL" is the whole
// signal. A tab that is already gone counts as accepted too: Firefox closed
// it while the hand-off was still in flight. If the launcher URL is kept,
// the handler is never consulted and the verdict is refusal at FF_ACCEPT_MS;
// the FF_DECIDE_MS ceiling only confirms it.
//
// One blank state is NOT a departure, though. A launcher tab Firefox refuses
// starts its life blank (url "about:blank", status "loading") before
// showing the launcher URL. Counting blank as "left the launcher URL"
// would accept a hand-off Firefox never made: the popup would report a
// launch, the handler never ran, and the next poll would see the launcher
// page again and call it a dismissal. So blank, empty and the launcher
// URL all keep waiting; only another real URL is the accept signal.
async function handoffFFAccepted(tabId, launcherUrl) {
  var deadline = Date.now() + FF_ACCEPT_MS;
  while (Date.now() < deadline) {
    await handoffSleep(150);
    var t = null;
    try { t = await chrome.tabs.get(tabId); } catch (e) { return true; }
    if (!t) return true;
    var u = String(t.url || '');
    if (!u || /^about:blank/i.test(u)) continue; // landed nothing yet, not a departure
    if (u !== launcherUrl) return true;
  }
  return false;
}

// Firefox's pending shape: its question page keeps the URI it was asked
// about, and a tab that has not landed anything reports about:blank and
// may reach status "complete" while it still holds nothing. So blank
// counts as pending too: the tab landed no page, so the decision is
// still open and only the FF_DECIDE_MS ceiling closes it. Anything else
// is a page Firefox really loaded, which means the decision is over.
function handoffFFPending(t) {
  if (!t) return false;
  if (String(t.status || '') === 'loading') return true;
  var u = String(t.url || '');
  if (/^magnet:/i.test(u)) return true;
  if (!u) return true;
  // Blank + complete landed nothing, so it is not "over".
  if (/^about:blank/i.test(u)) return true;
  return false;
}

// One launch, and one mechanism per page load: Firefox answers nothing about
// the decision, so a refused attempt must be checked before the next one.
// Returns { id, mode, url } - url is the launcher URL the tab is asked to
// leave - or { refused: true } when Firefox refused every mechanism.
async function handoffLaunchFF(uri) {
  for (var k = 0; k < FF_MECHS.length; k++) {
    var mech = FF_MECHS[k];
    var url = handoffFFUrl(mech, uri);
    var tabId = null;
    try {
      tabId = handoffTabIdOf(await chrome.tabs.create({ url: url, active: true }));
    } catch (e) {
      continue; // this browser refused even the launcher tab: try the next
    }
    if (await handoffFFAccepted(tabId, url)) return { id: tabId, mode: 'ff-' + mech, url: url };
    // Firefox kept the launcher page: this mechanism is refused here. Close the
    // dead launcher tab and try the next one.
    try { await chrome.tabs.remove(tabId); } catch (e2) { /* already gone */ }
  }
  return { refused: true };
}

// 'settled' (the navigation landed on a page, e.g. about:blank#blocked),
// 'gone' (Edge removed the tab because the user accepted Open, or closed
// it), or 'dismissed' (the prompt is no longer active: Edge throws its
// prompt away when another tab is activated, like Cancel below).
//
// Cancel itself leaves the tab exactly as the prompt left it (url "",
// status "complete", pendingUrl still set), so it cannot be seen
// directly. What can be seen is `active`: the tab is created active
// and stays active while the prompt is up; the first activation of any
// other tab dismisses the prompt and clears the flag. Events carry the
// decision because a background page's timers are throttled after a few
// minutes; the interval is the fallback for changes Edge does not
// announce (Cancel alone emits no tab update).
function handoffAwait(tabId, ours) {
  return new Promise(function (resolve) {
    var done = false;
    var poll = null;
    function finish(how) {
      if (done) return;
      done = true;
      try { chrome.tabs.onRemoved.removeListener(onRemoved); } catch (e) { /* no events */ }
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e2) { /* no events */ }
      try { chrome.tabs.onActivated.removeListener(onActivated); } catch (e3) { /* no events */ }
      if (poll) clearInterval(poll);
      resolve(how);
    }
    async function inspect() {
      if (done) return;
      var t = null;
      try { t = await chrome.tabs.get(tabId); } catch (e) { finish('gone'); return; }
      if (!t) { finish('gone'); return; }
      if (!handoffPending(t, ours)) { finish('settled'); return; }
      if (t.active === false) finish('dismissed');
    }
    function onRemoved(id) { if (id === tabId) finish('gone'); }
    function onUpdated(id) { if (id === tabId) inspect(); }
    function onActivated() { inspect(); }
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onActivated.addListener(onActivated);
    poll = setInterval(inspect, 500);
    inspect();
  });
}

// Firefox's wait. Its question page announces nothing we can see - no tab
// event says "the user chose", and no pendingUrl is reported, so the
// Chromium shapes above (status complete + pendingUrl magnet) never appear.
// The only thing to watch is the tab's URL: the question page keeps the
// magnet URI, a tab that accepted Open is removed, and a tab that landed
// a real page is over. FF_DECIDE_MS is the ceiling, reported back as
// 'pending' rather than invented as a decision.
function handoffAwaitFF(tabId, launcherUrl) {
  return new Promise(function (resolve) {
    var done = false;
    var poll = null;
    var started = Date.now();
    function finish(how) {
      if (done) return;
      done = true;
      try { chrome.tabs.onRemoved.removeListener(onRemoved); } catch (e) { /* no events */ }
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e2) { /* no events */ }
      if (poll) clearInterval(poll);
      resolve(how);
    }
    async function inspect() {
      if (done) return;
      var t = null;
      try { t = await chrome.tabs.get(tabId); } catch (e) { finish('gone'); return; }
      if (!t) { finish('gone'); return; }
      var u = String(t.url || '');
      // Firefox restored the launcher page: the navigation it was asked about
      // just got refused, so the decision is over and this link did not launch.
      if (u && u === launcherUrl) { finish('dismissed'); return; }
      if (!handoffFFPending(t)) { finish('settled'); return; }
      if (Date.now() - started >= FF_DECIDE_MS) finish('pending');
    }
    function onRemoved(id) { if (id === tabId) finish('gone'); }
    function onUpdated(id) { if (id === tabId) inspect(); }
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.onUpdated.addListener(onUpdated);
    poll = setInterval(inspect, 500);
    inspect();
  });
}

// Firefox click-list fallback. Scripted navigations from an extension
// document (launcher loc/click, tabs.create, synthetic anchor clicks)
// do not reach the handler, but a real mouse click on a magnet anchor
// rendered in an extension page prompts and hands off. So Firefox gets a
// list of real anchors and the user clicks each one once; the first click
// may show Firefox's "Allow this site to open the magnet link" prompt
// — checking "Always allow" makes later clicks open directly. This page
// stays open; it never auto-navigates and never closes itself. Chromium
// never takes this branch.
function handoffFFDisplayName(uri) {
  var dn = /(?:[?&])dn=([^&#]*)/.exec(uri);
  var xl = /(?:[?&])xl=(\d+)/.exec(uri);
  var name = null;
  try { name = dn ? decodeURIComponent(dn[1]).replace(/\+/g, ' ') : null; } catch (e) { name = null; }
  if (!name) return uri;
  return xl ? name + ' (' + xl[1] + ' bytes)' : name;
}

async function handoffRunFF(job) {
  // The worker opens this tab in the background; bring it forward so the
  // click-list is what the user sees. Firefox-only, best effort.
  try {
    var me = await chrome.tabs.getCurrent();
    if (me && typeof me.id === 'number') {
      try { await chrome.tabs.update(me.id, { active: true }); } catch (e) { /* stays background */ }
    }
  } catch (e2) { /* getCurrent unavailable: user can switch to the tab */ }
  handoffLine('Firefox hand-off: click each magnet link below once, with the mouse. ' +
    'The first click may ask Firefox to allow opening magnet links — check ' +
    '"Always allow" and click Open Link. Later clicks then open directly. ' +
    'When every link shows "clicked", close this tab.');
  var host = document.getElementById('list');
  if (!host) return;
  for (var i = 0; i < job.uris.length; i++) {
    var row = document.createElement('div');
    row.className = 'row';
    var a = document.createElement('a');
    a.className = 'mag';
    a.href = job.uris[i];
    a.textContent = (i + 1) + '. ' + handoffFFDisplayName(job.uris[i]);
    row.appendChild(a);
    var mark = document.createElement('span');
    mark.className = 'done';
    mark.hidden = true;
    mark.textContent = 'clicked ✓';
    row.appendChild(mark);
    host.appendChild(row);
  }
  host.addEventListener('click', function (ev) {
    var t = ev.target;
    while (t && t !== host && t.tagName !== 'A') t = t.parentNode;
    if (t && t !== host) {
      var mark = t.parentNode && t.parentNode.querySelector('.done');
      if (mark) mark.hidden = false;
    }
  });
  // Per-batch storage key: this save touches only this batch's slot, so a
  // second hand-off started meanwhile is never clobbered.
  job.ffRenderedId = job.id;
  await handoffSave(job);
}

async function handoffRun() {
  var job = await handoffLoad(handoffJobIdFromUrl());
  if (!job || !job.uris || !job.uris.length) {
    // Nothing to do (a second instance, or a stale tab): close quietly.
    await handoffCloseSelf();
    return;
  }
  if (IS_FIREFOX) {
    // Keyed by job id, not by the running timestamp: a second Yes for a
    // different batch must render its own list, and only a repeat of the
    // SAME batch is a duplicate. (The running guard below would block the
    // second batch's page for 30 s with no anchors at all.)
    if (job.ffRenderedId === job.id) {
      handoffLine('This batch is already open in another tab.');
      return;
    }
    await handoffRunFF(job);
    return;
  }
  // Two copies of this page must not run the same batch.
  if (job.running && Date.now() - (job.running || 0) < 30000) {
    handoffLine('Another hand-off is already running.');
    return;
  }
  job.running = Date.now();
  await handoffSave(job);
  for (var i = job.i || 0; i < job.uris.length; i++) {
    if (i > (job.i || 0) && job.delay > 0) await handoffSleep(job.delay);
    var uri = job.uris[i];
    handoffLine('Handing over ' + (i + 1) + ' of ' + job.uris.length + '\u2026');
    var launched = null;
    try {
      launched = await handoffLaunch(uri);
    } catch (e) {
      job.failed.push({ uri: uri, error: e && e.message ? e.message : String(e) });
      job.i = i + 1;
      await handoffSave(job);
      continue;
    }
    // Firefox refused the launcher navigation: the browser was never asked
    // about this link, so counting it as a launch would be a lie. Say so.
    if (launched.refused) {
      job.failed.push({ uri: uri, error: 'Firefox refused the hand-off (the browser was not asked). Click the link and allow it in the address bar once, then try again.' });
      job.i = i + 1;
      await handoffSave(job);
      continue;
    }
    job.launched = (job.launched || 0) + 1;
    job.tabs.push(launched.id);
    job.tabId = launched.id;
    job.i = i;
    await handoffSave(job);
    var how;
    if (IS_FIREFOX) {
      how = await handoffAwaitFF(launched.id, launched.url);
      // Firefox never announced a decision within the ceiling. The question
      // page is still on screen, and opening the next launcher tab would
      // dismiss it: stop here and keep the job, so answering the prompt still
      // opens qBittorrent and a later click picks up where this one stopped.
      if (how === 'pending') {
        handoffLine('Waiting for the browser to answer link ' + (i + 1) +
          '. Answer it, or click the link again to continue.');
        return;
      }
    } else {
      how = await handoffAwait(launched.id, [uri]);
    }
    if (how === 'dismissed') {
      // The prompt was thrown away (Cancel, Escape, or switching tabs). Edge
      // keeps the empty tab; there is nothing on screen to answer any more, so
      // remove it and continue with the next link instead of waiting out a
      // budget for a prompt that no longer exists.
      job.skipped = job.skipped || [];
      job.skipped.push(uri);
      job.tabId = null;
      job.i = i + 1;
      await handoffSave(job);
      handoffLine('Link ' + (i + 1) + ' was dismissed; continuing\u2026');
      try { await chrome.tabs.remove(launched.id); } catch (e4) { /* already gone */ }
      continue;
    }
    job.tabId = null;
    job.i = i + 1;
    await handoffSave(job);
    try { await chrome.tabs.remove(launched.id); } catch (e2) { /* already gone */ }
  }
  var skipped = (job.skipped || []).length;
  handoffLine('Handed over ' + Math.max(0, (job.launched || 0) - skipped) + ' link(s).' +
    (skipped ? ' ' + skipped + ' dismissed.' : ''));
  await handoffClear(job);
  try {
    chrome.runtime.sendMessage({
      type: 'magnethandoff-done',
      batch: job.id || null,
      launched: job.launched || 0,
      total: job.uris.length,
      failed: job.failed || [],
      skipped: skipped,
      waiting: job.waiting || 0,
      tabs: job.tabs || [],
    });
  } catch (e3) { /* the worker that started this may be gone: nothing to report to */ }
  await handoffSleep(600);
  await handoffCloseSelf();
}

async function handoffCloseSelf() {
  try {
    var me = await chrome.tabs.getCurrent();
    if (me && typeof me.id === 'number') { await chrome.tabs.remove(me.id); return; }
  } catch (e) { /* fall through */ }
  try { window.close(); } catch (e2) { /* nothing else to do */ }
}

handoffRun();
