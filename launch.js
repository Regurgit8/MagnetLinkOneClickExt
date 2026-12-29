// Magnet Link One-Clicker - the Firefox launcher's navigation script.
//
// It lives in its own file because Firefox does not run an inline <script>
// inside a moz-extension page document. With the script in its own file,
// it runs and can attempt the navigation below.
//
// From the extension document, an unregistered scheme loads, but a scheme
// Firefox will not hand over is refused and the tab keeps the launcher
// URL, with the handler never consulted. A direct magnet tab reports
// url "about:blank" with the magnet URI only in the tab title.
// Firefox's extension-page navigation policy refuses the attempt; the
// handler being present does not change that. handoff.js uses the two
// outcomes here: the tab leaving the launcher URL is the accept signal;
// keeping it is refusal.
var q = String(document.location.search || location.hash || '');
if (q.charAt(0) === '?') q = q.substr(1);

var mech = 'loc';
var uri = '';
var parts = q.split('&');
for (var n = 0; n < parts.length; n++) {
  var kv = parts[n].split('=', 2);
  if (kv.length < 2) continue;
  if (kv[0] === 'm') mech = decodeURIComponent(kv[1]);
  else if (kv[0] === 'u') uri = decodeURIComponent(kv[1]);
}

// Nothing to launch: a bookmarked or hand-edited URL. Say so instead of
// pretending a hand-off started.
if (!/^[a-z][a-z0-9+.-]*:/i.test(uri)) {
  document.getElementById('line').textContent = 'No link to hand over.';
  throw new Error('launcher page without a link');
}

// Two shapes, tried one per page load because Firefox answers nothing
// about the decision. 'loc' uses location navigation; 'click' is the
// link-click path, which is what makes a manual magnet click work.
if (mech === 'click') {
  var a = document.createElement('a');
  a.href = uri;
  document.body.appendChild(a);
  a.click();
} else {
  window.location.href = uri;
}
