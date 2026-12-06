# holdonquietly on mobile

The desktop app is a WPF window wrapping WebView2. None of that shell can go to a
phone — but it turns out almost nothing of value lives there. The theme is
`preload.js` (~5,000 lines), and the page only ever asks the C# host for six
things through a single function, `scPost()`.

So the mobile build is a **userscript**, generated from the same `preload.js`.

```bash
node tools/build-userscript.js
```

That writes `dist/holdonquietly.user.js`. **Do not edit that file** — it is
overwritten on every build. Change `preload.js` (or the shim inside
`tools/build-userscript.js`) and rebuild, so desktop and mobile never drift.

The phone layout itself lives in three files the build reads:

| File | What it is |
|---|---|
| `tools/mobile.css` | the layout: a 56px top bar, a tab bar at the bottom, the floating and full-screen players, and every page reflowed for a phone |
| `tools/mobile-ui.js` | the phone UI: tab bar (Home / Feed / Library / Social), floating player (play with a progress ring, previous, next, like, Discord, swipe to skip), full-screen player (seek, shuffle, repeat, like, Discord, Share, Queue) |
| `tools/mobile-frame.css` | the same inside SoundCloud's newer-app frames (signed-in Home modules, track pages) |
| `tools/mobile-signin.js` | signed out (proxy): the Sign in sheet, with a QR scanner that reads the app's Show code using this page's own camera |

Every button in the phone UI presses SoundCloud's own control, which stays in the
page, invisible, so playback state is always SoundCloud's. `node tools/phone-preview.js`
shows the result at iPhone size with your local build (GUIDE §6).

## Install — iPhone

Userscripts has no "install from URL" prompt like Tampermonkey. It watches a
folder, so the file has to land in that folder.

1. App Store → **Userscripts** (free, open source).
2. Open it and pick a scripts directory when asked — e.g. iCloud Drive →
   `Userscripts`.
3. Settings → Apps → Safari → Extensions → **Userscripts** → on, and set
   soundcloud.com to **Allow**.
4. In Safari open the raw file:
   `https://raw.githubusercontent.com/dwindles/holdonquietly-soundcloud/master/dist/holdonquietly.user.js`
   then Share → **Save to Files** → the directory from step 2. The name must
   still end in `.user.js`.
5. Reopen Userscripts; the script should be listed and enabled.
6. On soundcloud.com tap **aA** → Request Desktop Website. Use *Website
   Settings* → Request Desktop Website so it sticks across visits.

Step 6 is not optional: SoundCloud serves a completely different DOM to phones,
and the theme binds to desktop selectors (`playbackSoundBadge` ×36,
`playControls` ×27, `headerSearch` ×12). Without desktop mode almost nothing
matches.

First Share to Discord asks once for your webhook URL and keeps it on the device.

## No-install option — the Shortcuts app (easiest on iOS)

Shortcuts is **preinstalled** on iOS, so this needs no App Store and no fighting
with Safari's bookmark editor. Its "Run JavaScript on Web Page" action does the
same job as a bookmarklet.

1. Settings → Shortcuts → Advanced → **Allow Running Scripts** → on.
2. Shortcuts app → **+** → add action → search **Run JavaScript on Web Page**.
3. Replace the placeholder script with the contents of `dist/shortcut.js`.
4. Tap the shortcut's name → Details → **Show in Share Sheet** on. Leave the
   accepted input as web pages / URLs. Name it `hoq`.
5. Safari → soundcloud.com → **aA** → Request Desktop Website.
6. Share button → scroll to **hoq** → tap.

The `completion()` call at the end of the script is required — that action hands
a result back through it, and without it the shortcut hangs.

Same once-per-page-load cost as the bookmarklet, and the same feature set.

## No-install option — bookmarklet

If you can't install a userscript manager, a `javascript:` bookmark is the only
remaining way to get code onto the page. It gives up less than you'd think — see
"How it is built" for why.

The bookmark is a 242-char loader (a 284 KB `javascript:` URL is not a thing).
It is in `dist/bookmarklet.txt`:

```
javascript:(function(){if(window.__hoqLoaded)return;var s=document.createElement('script');s.src='https://cdn.jsdelivr.net/gh/dwindles/holdonquietly-soundcloud@master/dist/holdonquietly.boot.js?v='+Date.now();document.body.appendChild(s);})()
```

Adding it on iOS, which is fiddly:

1. In Safari bookmark any page (Share → Add Bookmark → Favorites).
2. Copy the line above.
3. Bookmarks → **Edit** → tap that bookmark → clear the URL field and **paste**.
   Rename it something short like `hoq`. Paste rather than type — Safari strips a
   typed `javascript:` prefix.
4. Open soundcloud.com (with Request Desktop Website on), then tap the bookmark.

You tap it **once per page load**. SoundCloud is a single-page app, so it
survives normal navigation within a session — but a hard reload needs another
tap. That is the real cost of this route versus the extension.

It loads from jsDelivr, not GitHub raw: raw sends `text/plain` with `nosniff`, so
a browser refuses to execute it as a script.

### What the bookmarklet keeps and loses

Keeps the full theme, the cover-matched accent, and Discord share/queue.

Loses the **friends feed** — that backend is plain `http://`, and fetching http
from an https page is mixed content and blocked. `GM_xmlhttpRequest` is exempt
from that rule, which is the one real reason to prefer the extension.

## Install — Android

Kiwi Browser or Firefox, install Tampermonkey, open the raw URL above and accept
the install prompt. Same Request Desktop Site requirement.

## What works, and what can't

| Works | Why it can't |
|---|---|
| The whole theme — accent, cover background, blur, waveform, webi V2 track page | |
| Cover colour extraction | via `GM_xmlhttpRequest`, see below |
| Share to Discord / Play in Discord | |
| Friends list, server widget | |
| **Discord Rich Presence** | needs Discord desktop's local IPC socket; no mobile equivalent exists |
| **Account switching** | swaps WebView2 user-data directories — a process-level thing a userscript cannot do |
| **Last.fm scrobbling** | OAuth flow + app secret living in the host; portable, but not ported |
| **Window controls / titlebar** | the desktop window is frameless; meaningless on a phone. Hidden by the shim |

The dead Settings sections (Accounts, Last.fm) are hidden rather than left as
controls that silently do nothing.

## How it is built

Two details are load-bearing:

**The script runs in two worlds.** `GM_xmlhttpRequest` is the only reason we can
reach the Discord webhook and the artwork CDN at all — SoundCloud's CSP blocks
both from the page. But asking for a `GM_*` grant puts the script in the
manager's sandbox, and the ad-killer needs the page's real media engine. So the
GM calls stay in the sandbox, the payload is injected into the page, and
`window.postMessage` bridges them. `scPost()` is the only seam that changes.

**Cover colours no longer need C#.** The desktop build samples artwork in the
host because SoundCloud's CDN taints the canvas. `GM_xmlhttpRequest` is not bound
by CORS, so the sandbox refetches the image, hands back a `data:` URL — which is
same-origin, so untainted — and `preload.js`'s own extractor runs unchanged.

**Managers disagree about `GM_*`, so nothing is assumed.** Tampermonkey has the
classic synchronous `GM_xmlhttpRequest`; the iOS Userscripts app implements the
promise-style `GM.xmlHttpRequest` and largely cannot offer the sync
`GM_getValue`/`GM_setValue` at all, since its values come from an async native
call. So the bridge resolves whichever transport exists and falls back to plain
`fetch`, and storage falls back to `localStorage`. Both paths are unit-tested in
this repo with no `GM_*` present at all.

The `fetch` fallback is viable because **SoundCloud ships no `script-src` or
`connect-src` CSP** — the only policy anywhere is `frame-ancestors 'self'` on the
webi route, which governs framing, not scripts. That is also why injecting the
payload as an inline `<script>` is safe. What `fetch` *cannot* do is read the
artwork CDN: that is a CORS wall, and getting past it is the whole reason
`GM.xmlHttpRequest` is preferred when available.

The build fails loudly if `scPost()` in `preload.js` stops matching, rather than
silently shipping a stale bridge.

## Signing in on the phone (proxy)

SoundCloud's own sign-in can't finish through the proxy (checked Dec 5): its
sign-in page (`secure.soundcloud.com/web-auth`, embedded in an iframe) loads fine
through `secure.sc.holdonquietly.com`, and it asks with SoundCloud's own registered
return address, `https://soundcloud.com/signin/callback`. But once the password is
in, its own code moves the iframe there (`safeRedirect` → `window.location.href`),
to the real soundcloud.com, outside the proxy, where the code is exchanged and the
cookies land on soundcloud.com. A page can't intercept that, and a proxy address
as the return address isn't on SoundCloud's list. Catching it would mean rewriting
SoundCloud's minified sign-in code on the way through (breaks on their next build),
and it would put people's SoundCloud passwords through this server.

**SoundCloud's JWT sign-ins (Dec 2026) last 24 h**, and SoundCloud renews them with
an HttpOnly `oauth_refresh_token` cookie that neither way below carries (the
bookmark can't read it, and copying it would likely knock the PC out: SoundCloud
issues a new one on each renewal). So **a phone signed in with the PC's code renews
from the PC:** claiming the code also sets a renewal key (`hoq_renew`, HttpOnly,
path `/__hoq/pair` only), the PC's app sends its own renewed sign-in with every
relay ask anyway, and the phone page trades its key for that newest sign-in
(`POST /__hoq/pair/renew`, the proxy build's "renew the sign-in from the PC" block
in `tools/build-userscript.js`; server side in `pair-server.js`, GUIDE §5). It asks
a few seconds after a page opens, back in view and every half hour (at most every
15 min; 6 h off after a "no key"). A new sign-in reaches SoundCloud's own sign-in
module in place (`updateAuthToken`); the page reloads only when nothing plays, at
most once in 6 h. Sign out (`a[href$="/logout"]`) drops the key first, so the next
renewal can't sign the phone back in. **It keeps working as long as the PC app runs
at least once a day.** Phones signed in before this have no key: one more scan of
the PC's code gives them one. The No-PC bookmark still lasts about a day.

So the desktop app hands its session over: Settings → Phone → **Show code**. On the phone, **Sign in → Scan
the code** reads it with the page's own camera (getUserMedia, then jsQR from
jsDelivr, pinned with an integrity hash; the native BarcodeDetector where a
browser has one). It signs in the same Safari tab or Home Screen web app you're
in: the iPhone camera app would open Safari instead, which is not where a web app
keeps its sign-in. **Copy link** and paste still works for a phone without a camera.

The code holds a one-time link, `https://sc.holdonquietly.com/__hoq/pair/<id>`
(64 characters, a 33-square code), which the app gets by POSTing the two cookies to
`/__hoq/pair`, the same as **Copy link**. It works once, within 10 minutes. Only if
the pair service can't be reached does the app fall back to the whole login in the
link (`/#hoq-login=…`, several hundred characters, a code too dense for many cameras).

The login cookies are then set by the proxy's pair service (`POST /__hoq/pair/login`
answers with Set-Cookie), not by the page: iOS keeps a cookie a page sets from
script for 7 days at most, even in a Home Screen web app, and that is what kept
signing phones out. Phones signed in the old way are moved over by themselves:
once a day the page hands its login to the same endpoint.

### No PC (temporary): sign in on soundcloud.com, carry it over with a bookmark

Until there's a direct sign-in (SoundCloud's "Sign in with SoundCloud" needs an
API app, which we can't get right now), a phone with no PC signs in on
soundcloud.com itself and a bookmark carries that sign-in to this site. The
password only ever goes into soundcloud.com. It's in the Sign in sheet under
**No PC? Sign in on soundcloud.com instead** (`tools/mobile-signin.js`,
`handOver`).

What the user does, in Safari:

1. **Copy the bookmark.** Sign in → No PC? → **Copy the bookmark**. It copies a
   one-line `javascript:` bookmark. If the clipboard refuses, the code shows in a
   box to copy by hand.
2. **Bookmark any page.** Share button (square with an arrow) → **Add Bookmark**,
   name it **hoq sign-in** → **Save**.
3. **Put the code in it.** Bookmarks (book icon) → **Edit** → tap **hoq sign-in** →
   clear the address (ⓧ), paste the code → **Done**.
4. **Go to soundcloud.com** in Safari.
5. **Request Desktop Website:** page menu in the address bar (**aA**) → **Request
   Desktop Website**. An iPhone is sent to m.soundcloud.com, which keeps its
   login where the bookmark can't read it.
6. **Sign in to SoundCloud** there, the normal way.
7. **Run the bookmark** on soundcloud.com: type **hoq sign-in** in the address bar
   and tap the bookmark (or tap it in Bookmarks). Safari opens
   `https://sc.holdonquietly.com/discover#hoq-login=…` and the redeem block at the
   top of `preload.js` signs it in with the year-long cookies.
8. **Home Screen app only.** It keeps its own cookies, apart from Safari's. In
   Safari, signed in, go to Social → Settings → **Home Screen app** → **Copy link**
   (a one-time `/__hoq/pair/<id>` link made from this page's own cookies, the
   same as the PC's Copy link). Then open the app, tap Sign in and paste it into
   the sheet's link box. It works once, within 10 minutes. The same button works
   the other way round from inside the app ("Sign in Safari too").

Afterwards Request Desktop Website can go back off; the bookmark is only needed
again after a sign-out.

How the bookmark works: it reads `oauth_token` and `sc_session` from
`document.cookie` on soundcloud.com (neither is HttpOnly; soundcloud.com sends
no CSP, so a bookmarklet runs there) and navigates to the proxy with them after
`#hoq-login=` (base64url JSON, exactly the PC code's long link). Off
soundcloud.com, signed out, or on the mobile site it shows an alert saying what
to do instead. It's built from a function with `String(handOver)`, so the
source needs no escaping. Inside that function: no comments (the lines are
joined), no `%` (a `javascript:` URL is percent-decoded before it runs) and no
`#` (it uses `String.fromCharCode(35)`).

Tested: the bookmark's four cases (other site, m.soundcloud.com, signed out,
signed in) in a sandbox, with the payload decoded exactly as the redeem block
decodes it; the sheet and the Settings button in `tools/phone-preview.js` (the
pair POST stubbed). Not tested: a real iPhone run with a real SoundCloud sign-in.

## iPhone notes (v1.6.44)

- **Lock screen.** Previous/next and seekto are kept registered (preload, "Lock
  screen / Now Playing"): SoundCloud resets its handlers on every track, and the
  ±10 pair is refused so iOS shows track skip. The position goes to
  `navigator.mediaSession.setPositionState` (SoundCloud never sets it).
- **Which `<audio>`.** On iPhone the proxy plays through Safari's own HLS with no
  Web Audio (`__hoqNativeHls`), so `__hoqMediaEl` is taken from `play()`.
- **Locked, between songs.** iOS freezes a locked page once audio stops, so the
  next song never started. From 3 s before a song ends until the next one plays
  (25 s at most), a Web Audio constant of 0.0001 keeps the page counted as
  playing. `localStorage.hoqKeepAlive = "0"` turns it off. Untested on a real
  locked phone when written.
- **soundcloud.com links.** On the proxy, a link (or `window.open`) to
  soundcloud.com, in the page or a same-origin frame, is routed through the page's
  own router: from the Home Screen app iOS would hand it to the SoundCloud app.
- **Layout.** The phone layout also applies to a phone turned sideways
  (`(pointer: coarse) and (max-height: 500px)`). The frame CSS is put in only while
  the page is in its phone layout (a media query in a frame measures the frame).
- **Frames turned white** at desktop widths: the page declares `color-scheme: dark`
  and the frame root is `normal`, so the browser painted an opaque canvas.
  `color-scheme: light` on the iframe elements matches them again.

## Status

**The bookmarklet build has been run for real** — loaded from jsDelivr into a
desktop Chromium on soundcloud.com. It executed clean: `hoq-mobile` applied, our
stylesheets injected, the `#sc-bg` layer created, the titlebar hidden, the
viewport rewritten, `__scCoverColors` and `__hoqSend` both live, the nav renamed
to Discover / Stream / Collection / Social/Settings, and **no console errors from
our code** (only SoundCloud's own logged-out Google-auth noise).

The **userscript** build is syntax-verified at both layers (the outer script, and
the payload string `Function.toString()` produces at runtime), with the transport
and storage fallbacks unit-tested with no `GM_*` defined at all. Its GM bridge
specifically has not been exercised, since that needs a real manager.

The **proxy build** (sc.holdonquietly.com) is the one in daily use on an iPhone.
Its phone layout was rebuilt and checked at 375x667, 390x844 and 430x932 with an
iPhone user agent (`tools/phone-preview.js`), signed in and signed out: Home,
Feed, Library, Likes, search, artist pages, both track pages, Social/Settings,
the full-screen player (play, seek, shuffle, repeat) and the queue.
