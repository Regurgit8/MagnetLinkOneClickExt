# Magnet Link One-Clicker

One click of the toolbar icon adds **every magnet link on the page you are
viewing** to your torrent client. It keeps a log of what was added
(configurable, whole days, default **90**) and warns with a **Yes/No dialog**
whenever a torrent with the same **name + size** was already added inside
that window.

## How it works

1. Click the extension's toolbar icon. The popup opens and runs automatically:
   it finds the tab the icon was clicked from and scans it for `magnet:` links
   (anchors, iframes, embeds, and areas; duplicates on the page collapse to
   one entry each).
2. **New torrents** (never seen in the window) are added immediately — the
   whole batch in one WebUI request when the WebUI route is available, or
   through the browser's magnet handler otherwise (see below).
3. **Already-added torrents** (same name, case-insensitive, and size) get a
   per-row **Yes / No** dialog. The **Yes to all** / **No to all** buttons sit
   directly under the "already added" summary and above the individual rows.
   Each batch button applies the same decision as that row's own button, so
   every row visibly shows its `Added ✓` / `Skipped ✓` mark.
4. The panel at the bottom shows the log and lets you change the window to any
   whole number of days (1–3650). Entries older than the window are forgotten.
5. Closing the popup without acting cancels — nothing is added.

## Transport: qBittorrent's WebUI API is preferred

When the WebUI is reachable, the batch is queued through the WebUI API
(`POST /api/v2/torrents/add`) — one request for the whole page, with no
browser prompts:

1. The extension's background worker sends the batch first, so it can carry
   the WebUI API key (`Authorization: Bearer`) and read the reply.
2. If the worker cannot answer, the same request is retried from the popup
   page.
3. If the client sends no CORS headers (as stock qBittorrent does), a
   CORS-simple form POST is sent instead — the request is delivered even
   though its reply cannot be read, and the popup says the count is
   unverified rather than inventing one.

The popup names the route that actually ran and shows a queued-count badge.
The API key is only ever sent as a `Bearer` header, never as a query
parameter. qBittorrent's "bypass authentication for local users" switch
never has to be turned on.

## Fallback: the browser's magnet handler

When the WebUI is off, disabled, or refuses the batch, links are handed to
the torrent client configured as your browser's `magnet:` handler. The
handling differs by browser:

### Chromium / Edge

Links are handed over **one at a time** from the extension's own
`handoff.html` tab (opened in the background), because a pending
"open in another application?" prompt blocks every later magnet navigation.
The helper closes itself once the batch is done.

### Firefox

Firefox does not answer scripted magnet navigations, so instead the
extension opens a **click-list page** with every magnet link on one page.
Click each link once, with the mouse. The first click may show Firefox's
"Allow this site to open the magnet link?" prompt — check **Always allow**
and click **Open Link**; later clicks then open directly. The page stays
open; close it when every link shows "clicked ✓".

## Install (unpacked)

- **Microsoft Edge:** open `edge://extensions`, turn on **Developer mode**,
  and choose **Load unpacked**, selecting this folder. The manifest is MV3.
- **Firefox:** open `about:debugging`, choose **This Firefox** →
  **Load Temporary Add-on**, and select this folder's `manifest.json`.

Permissions: `tabs`, `scripting`, and `storage`, plus host access to all
sites (needed to scan pages for magnet links and to reach the WebUI API).

## Options

From the popup's **Log & settings** panel (or the extension's Options page):

- **Period (whole days, 1–3650)** — how long an added torrent is remembered.
- **qBittorrent WebUI port** — `0` means the WebUI is never used and links
  always fall back to the browser's magnet handler.
- **WebUI API key** — the key qBittorrent prints in its WebUI settings.

## Caveats

- The WebUI route needs qBittorrent's WebUI enabled and its port set in the
  Options page; with an API key configured, that key is what authenticates
  the request.
- Duplicate detection uses **name + size** (`dn=` and `xl=`), so two
  torrents with the same name and size are treated as the same entry.
- The magnet fallback needs a torrent client configured as the browser's
  `magnet:` handler.

## License

MIT — see `LICENSE`.
