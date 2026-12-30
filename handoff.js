// Magnet Link One-Clicker — fallback hand-off page.
//
// When the WebUI cannot take the batch, every browser gets the same
// fallback: this page lists every magnet as a real anchor and the user
// clicks each one once with the mouse. A real mouse click on an anchor
// rendered in an extension page prompts and hands off in both Firefox
// (manual test 2026-12-26: prompt appeared, "Always allow" + Open Link
// added the torrent) and Edge (confirmed 2026-12-30: clicks on this
// page added torrents). Scripted navigations do not reach the handler:
// on Firefox 162.0.2 every scripted shape was measured refused
// (measured on Firefox 162.0.2 — zero handler arrivals), and on
// Edge a pending prompt blocks every later magnet
// navigation, so one-at-a-time scripted launches were never reliable
// either. The click-list retires both of those paths.
//
// The worker stores the batch and opens this page as an active tab; this
// page renders the list and stays open. It never auto-navigates and
// never closes itself. Nothing here is reachable from a web page: it
// only reads the job the worker stored.
//
// Note on browser detection: this page deliberately has none. Chrome
// 148+ defines `window.browser` as an alias for `chrome`, so the old
// `window.browser` test that used to distinguish Firefox now fires in
// Edge too and wrongly routed Edge into the Firefox click-list. The
// click-list is now the fallback for every browser, so no detection
// is needed at all.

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

function handoffDisplayName(uri) {
  var dn = /(?:[?&])dn=([^&#]*)/.exec(uri);
  var xl = /(?:[?&])xl=(\d+)/.exec(uri);
  var name = null;
  try { name = dn ? decodeURIComponent(dn[1]).replace(/\+/g, ' ') : null; } catch (e) { name = null; }
  if (!name) return uri;
  return xl ? name + ' (' + xl[1] + ' bytes)' : name;
}

// Render the batch as a list of real anchors and let the user click
// each one once. The worker opens this tab active; bring it forward
// anyway, best effort, so the list is what the user sees.
async function handoffRenderClickList(job) {
  try {
    var me = await chrome.tabs.getCurrent();
    if (me && typeof me.id === 'number') {
      try { await chrome.tabs.update(me.id, { active: true }); } catch (e) { /* stays background */ }
    }
  } catch (e2) { /* getCurrent unavailable: user can switch to the tab */ }
  handoffLine('Click each magnet link below once, with the mouse. ' +
    'The first click may show a browser prompt asking whether to open ' +
    'magnet links in your torrent client — allow it (check "Always allow" ' +
    'if offered) and open it. Later clicks then open directly. ' +
    'When every link shows "clicked", close this tab.');
  var host = document.getElementById('list');
  if (!host) return;
  for (var i = 0; i < job.uris.length; i++) {
    var row = document.createElement('div');
    row.className = 'row';
    var a = document.createElement('a');
    a.className = 'mag';
    a.href = job.uris[i];
    a.textContent = (i + 1) + '. ' + handoffDisplayName(job.uris[i]);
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
  // second hand-off started meanwhile is never clobbered. The rendered
  // marker is keyed by job id, not by a timestamp: a second Yes for a
  // different batch renders its own list, and only a repeat of the
  // SAME batch is a duplicate.
  job.renderedId = job.id;
  await handoffSave(job);
}

async function handoffRun() {
  var job = await handoffLoad(handoffJobIdFromUrl());
  if (!job || !job.uris || !job.uris.length) {
    // Nothing to do (a second instance, or a stale tab): close quietly.
    await handoffCloseSelf();
    return;
  }
  if (job.renderedId === job.id) {
    handoffLine('This batch is already open in another tab.');
    return;
  }
  await handoffRenderClickList(job);
}

async function handoffCloseSelf() {
  try {
    var me = await chrome.tabs.getCurrent();
    if (me && typeof me.id === 'number') { await chrome.tabs.remove(me.id); return; }
  } catch (e) { /* fall through */ }
  try { window.close(); } catch (e2) { /* nothing else to do */ }
}

handoffRun();
