# AIjajai

A personal Chrome extension that scans a Facebook group feed against a
free-text description, then asks a local LLM which posts actually match.

It runs entirely in your browser and uses your existing
[opencode](https://opencode.ai) installation as the model backend, so no API key
is stored in the extension.

## Diagnostics

The side panel has a **Diagnostics** section. It shows what the page script saw
during the last pass: how many articles, how many were treated as posts,
comments or feed wrappers, how many were sent, and how many the worker actually
stored. If the numbers disagree, the section tells you which side dropped them.

- **Read page** injects a one-off reader into the current tab and prints the DOM
  as it is right now, whether or not a scan is running.
- **Copy** puts the report on the clipboard, ready to paste into a bug report.

From a page console you can also call `__aijajaiDiag()` for the same live view.

## What it does

1. Open a Facebook group, click the toolbar icon, type what you want
   (any language: "2-room flat under 600 EUR near the centre, no agency"
   or "2 kambarių butas iki 600€, ne agentūra").
2. The content script scrolls the feed and captures posts as they render. It
   presses "See more" inside a post to reveal truncated text, but never clicks
   links, photos or videos, and it closes any post overlay immediately if one
   opens.
3. Posts are stored in IndexedDB. The service worker batches them and asks the
   model which ones fit, with a one-line reason each.
4. Matches show up live in the side panel. **Full view** opens a dashboard with
   filters and JSON/CSV export.

## Requirements

- Google Chrome 116+ (side panel support).
- A running `opencode serve` instance:

  ```bash
  OPENCODE_SERVER_PASSWORD='choose-a-password' opencode serve --port 4096
  ```

- A model you have access to in opencode. The default is
  `opencode-go/deepseek-v4.1-flash`, which is cheap and fast enough for
  classification.

## Install

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. Click the AIjajai icon in the toolbar, then the gear icon.
4. Set the server URL (`http://127.0.0.1:4096`), the password from step 1, and
   the model. Press **Test connection**, then **Save**.
5. Open a group, type your criteria, press **Scan this group**.

The password is kept in `chrome.storage.local` for this browser profile only.
It is never written to this repository.

## Updating

- **Loaded unpacked from this folder:** `git pull`, then open
  `chrome://extensions` and press the reload arrow on the AIjajai card.
  No store upload involved.
- **Published on the Chrome Web Store:** each release needs a new version in
  `extension/manifest.json`, an upload of a zip of `extension/`, and a store
  review. Installed users then update automatically.

## Sharing with friends

Everyone who runs this needs their own model backend, because the extension
talks to `http://127.0.0.1:4096` on the machine it runs on. A friend needs
opencode installed and a model they can call; sharing your server over the
internet is possible but not recommended (it exposes your session and uses your
quota).

Ways to hand it over:

1. **Send the folder / zip.** They load it unpacked the same way. Works today,
   no fee, but requires Developer mode and manual updates.
2. **Publish to the Chrome Web Store, unlisted.** One-time 5 USD developer fee,
   review per update, but friends install it like any extension and get
   automatic updates. Unlisted means it does not appear in search.
3. **Enterprise policy / self-hosted CRX.** Only practical with managed devices;
   normal Chrome refuses off-store installs.

## Project layout

```
extension/
  manifest.json
  src/
    content.js      feed reading, scrolling, overlay guard (per-site adapters)
    worker.js       scan lifecycle, batching, model calls
    db.js           IndexedDB storage
    opencode.js     local opencode API client
    prompts.js      all model instructions
    panel.html/js   side panel UI
    dashboard.html/js  full results view
    settings.html/js   server and model settings
test/
  sample-posts.json  20 labelled-ish sample posts
  smoke.ts           live end-to-end check against the local server
```

## Tuning

| Want to change | File |
| --- | --- |
| What the model is asked to do | `extension/src/prompts.js` |
| How the feed is read or scrolled | `extension/src/content.js` |
| Batch size, retries, storage | `extension/src/worker.js`, `src/db.js` |
| Result cards | `extension/src/panel.js`, `src/dashboard.js` |
| Support another site | new adapter in `src/content.js` + `matches` in `manifest.json` |

### Adding another site

The content script keeps an adapter list:

```js
const ADAPTERS = [
  { id: "facebook-groups", match: () => fbIsGroup(), groupName, harvest, scroll },
  // add: { id: "my-site", match: () => /example\.com/.test(location.host), ... }
];
```

Add the new host to `content_scripts.matches` and `host_permissions` in
`manifest.json`. Storage, classification and UI are site-agnostic.

## Test

With the server running:

```bash
OPW='your-server-password' bun test/smoke.ts
```

It classifies 20 sample posts and prints a table plus the latency, failing if
the model skips any post.

## Limitations

- Facebook's DOM changes; selectors are isolated in `content.js`.
- Expansion is limited to `See more` / `Daugiau` / `See translation` controls
  inside a post body, at most 6 per pass. If one opens a post overlay, the scan
  closes it, and that post is not clicked again during the scan. Comment
  expanders are not pressed, so only comments already on screen are read.
- Chrome throttles hidden tabs, so keep the scanning window visible. Putting
  scan tabs in their own window works well.
- Facebook's ToS does not allow automated collection. This runs in your own
  logged-in session at human pace, but it is still automation.
- Model verdicts are heuristics. The `reason` field exists so you can audit
  them.
