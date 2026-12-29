// Options page for Magnet Link One-Clicker.
// Reads the settings form and stores everything in chrome.storage.local, the
// same keys the popup page uses: { days, launchDelay, qb }.
//
// This script is loaded at the END of <body> (options.html) and, on top of
// that, waits for the form controls to exist: an extension options page can
// also be opened before its DOM is finished, so wiring must wait until
// the controls are present.
//
// The qBittorrent transport fields are stored with sane defaults so the popup
// never has to guess them. qbConfig() (qb.js, loaded before this script) is
// the single source of those defaults and the validator for every field: the
// page never re-invents them.
async function optWire() {
  var saveBtn = document.getElementById('saveBtn');
  if (!saveBtn) return; // no form on this page: nothing to wire
  var daysInp = document.getElementById('daysinp');
  var delayInp = document.getElementById('delayinp');
  var portInp = document.getElementById('portinp');
  var hostInp = document.getElementById('hostinp');
  var keyInp = document.getElementById('keyinp');
  var qbenab = document.getElementById('qbenab');

  // A reopened options page must show what is really stored, API key
  // included, rather than the printed defaults in the markup. Reflect
  // the stored settings back into the controls, so saving from a
  // reopened page does not overwrite stored values with empty fields.
  var atLoad = await chrome.storage.local.get(['days', 'launchDelay', 'qb']);
  if (atLoad.days !== undefined && daysInp) daysInp.value = String(clamp(numOr(atLoad.days, 90), 1, 3650));
  if (atLoad.launchDelay !== undefined && delayInp) delayInp.value = String(clamp(numOr(atLoad.launchDelay, 400), 0, 5000));
  if (atLoad.qb && typeof atLoad.qb === 'object') {
    var shown = qbConfig(atLoad.qb);
    if (hostInp) hostInp.value = shown.host;
    if (portInp) portInp.value = String(shown.port);
    if (keyInp) keyInp.value = shown.apikey;
    if (qbenab) qbenab.checked = shown.enabled === true;
  }

  saveBtn.addEventListener('click', async function () {
    // chrome.storage.local.get returns a Promise, so await it before
    // reading opts.qb; otherwise the saved values are not used and the
    // save below would rebuild from defaults.
    var opts = await chrome.storage.local.get(['days', 'launchDelay', 'qb']);
    var stored = (opts.qb && typeof opts.qb === 'object') ? opts.qb : {};

    // Baseline: whatever is already saved, validated. Every form field then
    // overrides it, and a field the form leaves empty or answers with something
    // out of range keeps the saved value instead of silently resetting to a
    // default, so one bad keystroke can never move the user's qBittorrent
    // address or eat the API key that was typed once.
    var qb = qbConfig(stored);
    if (hostInp && hostInp.value.trim()) qb.host = hostInp.value.trim();
    if (portInp) qb.port = numAt(portInp, 1, 65535, qb.port);
    if (keyInp && keyInp.value.trim()) qb.apikey = keyInp.value.trim();
    // The checkbox only records whether the transport is used. Typing values
    // while it is unchecked still saves them, so flipping it back on costs
    // nothing and never needs the credentials retyped.
    qb.enabled = qbenab ? (qbenab.checked !== false) : qb.enabled;
    // Final pass through the single source of truth: nothing typed can slip
    // past validation (host charset, port range, key trim).
    qb = qbConfig(qb);

    var storedDays = clamp(numOr(opts.days, 90), 1, 3650);
    var storedDelay = clamp(numOr(opts.launchDelay, 400), 0, 5000);
    var appliedDays = numAt(daysInp, 1, 3650, storedDays);
    var appliedDelay = numAt(delayInp, 0, 5000, storedDelay);
    // show the user what was actually stored, in the control itself - host,
    // port and API key included, so what the form shows after Save is
    // byte-for-byte what reopened the storage.
    if (daysInp) daysInp.value = String(appliedDays);
    if (delayInp) delayInp.value = String(appliedDelay);
    if (portInp) portInp.value = String(qb.port);
    if (hostInp) hostInp.value = qb.host;
    if (keyInp) keyInp.value = qb.apikey;

    chrome.storage.local.set({
      days: appliedDays,
      launchDelay: appliedDelay,
      qb: qb,
    });
    saveBtn.disabled = true;
    saveNote(qb, appliedDays, appliedDelay);
  });
}

// parseInt(el.value) with a range; anything unusable falls back.
function numAt(el, min, max, fallback) {
  if (!el) return fallback;
  var v = parseInt(String(el.value), 10);
  if (isNaN(v) || v < min || v > max) return fallback;
  return v;
}

function numOr(v, fallback) {
  var n = (typeof v === 'number') ? v : parseInt(String(v), 10);
  if (isNaN(n)) return fallback;
  return n;
}

function clamp(n, min, max) {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

// Visible confirmation: the user must be able to see that the typed values
// really landed, without reopening the page and guessing.
function saveNote(qb, days, delay) {
  var p = document.getElementById('savedNote');
  if (!p) {
    p = document.createElement('p');
    p.id = 'savedNote';
    document.body.appendChild(p);
  }
  p.textContent = 'Saved: log window ' + days + ' day(s) \u00b7 magnet stagger ' +
    delay + ' ms \u00b7 qBittorrent WebUI ' +
    (qb.enabled ? qb.scheme + '://' + qb.host + ':' + qb.port +
      (qb.apikey ? ' with an API key' : ' without credentials')
      : ' turned off') + '.';
}

(function () {
  // Runs when called: qb.js and this file are loaded at the end of <body>, so
  // the controls already exist.
  if (document.body && document.getElementById('saveBtn')) { optWire(); return; }
  var fired = false;
  document.addEventListener('DOMContentLoaded', function () {
    if (!fired) { fired = true; optWire(); }
  });
})();
