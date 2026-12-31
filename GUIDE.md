# holdonquietly: the whole app

Everything in one place: what the app does, how it's built, how to ship it, and
the traps found along the way. The shorter docs go deeper on one area each:

| Doc | Covers |
| --- | --- |
| [README.md](README.md) | the short pitch + install |
| [HANDOFF.md](HANDOFF.md) | dev notes: build/run, the iframe split, the theming system |
| [NEW-HOME.md](NEW-HOME.md) | SoundCloud's new Home page and how it's themed |
| [MOBILE.md](MOBILE.md) | the phone versions (userscript, Shortcuts, bookmarklet, proxy) |
| [PLAY-IN-DISCORD.md](PLAY-IN-DISCORD.md) | Play in Discord → the Quiet bot |
| [DEPLOY.md](DEPLOY.md) | the friends / feed server |
| [IDEAS.md](IDEAS.md) | the feature wish list |

---

## 1. What it is

A SoundCloud app for Windows. It's soundcloud.com running inside WebView2 (Edge
in a window) with no window frame, and everything around it is restyled and
extended. Because it's Edge, the DRM pieces major-label tracks need (Widevine /
PlayReady) are built in, so tracks that won't play in other SoundCloud apps play here.

- **Host:** C# / .NET 9 / WPF, a frameless window around one WebView2.
- **Page side:** one big script, `preload.js`, injected into every page. It holds
  the whole theme, every panel, and all the features.
- They talk through one function: the page calls `scPost('message')`, and the host
  answers by running JavaScript in the page.

---

## 2. Install and updates

- Download `holdonquietly.exe` from the GitHub releases. One file, no installer,
  .NET built in. It needs the WebView2 runtime, which Windows 11 already has.
- It isn't code-signed, so SmartScreen warns the first time (More info → Run anyway).
- **Updates:** about 6 s after opening, the app checks the latest GitHub release.
  If it's newer, it downloads it quietly (about 175 MB) and shows a small "Update
  ready, Restart" note. The new version only swaps in when you click Restart or
  Quit from the tray, so playback is never cut off. Closing the window only hides it
  to the tray.
  The header's **Check for updates** button (the circular arrow next to the compact
  player) checks right then and says what it found; a dot stays on it while an
  update is ready (Updater.cs CheckAsync, preload __hoqUpdCheck).
  - It checks again every 6 hours while the app stays open (an app left open for
    days used to miss every release).
  - The download streams to `holdonquietly.new.exe.part` with no overall time
    limit: it's dropped only after 60 s with no data. HttpClient's default 100 s
    limit failed every update below about 15 Mbit/s (the exe is ~180 MB).
  - Only a whole file is staged: its length must equal the asset's `size`, and its
    SHA-256 must match the asset's `digest` from the GitHub API when there is one.
  - To test the updater for real, publish a single-file build with
    `-p:Version=1.6.0` into a scratch folder and run it with `HOQ_DATADIR` set (no
    shortcuts, no link registration). It stages the latest release beside itself.
    Kill it rather than quitting it: Quit from the tray runs the swap.

---

## 3. Features

### Look and theme

- **Colours from the cover.** The whole app recolours to the two main colours of
  the playing track's artwork ("Match song cover"), or a fixed accent / gradient
  you pick. Fills read `--sc-accent` / `--sc-accent-bg`. Words and icons read
  `--sc-accent-text` (gradient words `--sc-accent-text-bg`): the same colour, lightened
  until it can be read on dark (`hoqAccentText`). `html.hoq-acc-dark` is on while the
  accent is too dark for SoundCloud's black Play triangle. Words *on* a solid accent read
  `--sc-on-accent` (white, or near-black when the accent is a light one): use it, never
  plain `#fff`, for a filled button.
- **Artist Studio** (`/artists/...`, its side menu and every page): `html.hoq-studio` on
  the frame, set by `themeFrames`. SoundCloud paints it from a few MUI variables, so those
  are overridden and most of it follows. Its hard-coded orange sits in its own rules
  (inside `@layer mui`), so `hoqStudioTidy` rewrites them; the Benefits cards are drawn
  light and turned over with a filter, so those words get turned back (`.hoq-turned`).
- **Cover background.** The page sits on a blurred, dimmed copy of the current
  cover (or a custom image), with a soft vignette. Panels are translucent over it.
- **One calm style.** Grey icon buttons with a soft hover tile, accent used for
  active states only, small dots for unread / "on". It covers the header, window
  controls, player bar, menus, queue, notices, search filters and Library nav.
- **Settings palette** (the app's own settings panel): Colour, Background,
  Display (zoom, brightness), Look, Motion, Performance, Trouble. It also holds the
  optional effects: song visualizer, 3D tile tilt, tab tilt, pulse, glow, frosted
  glass, rounded corners, hover lifts, marquee titles, hero fade, greyscale,
  ambient glow, and **Low-end mode** (turns all the heavy ones off).
- **SoundCloud's new pages.** SoundCloud is moving pages onto a new app that
  renders inside a frame: the new track page, and Home since November 2026. These
  are themed to match the classic pages (see §4 and NEW-HOME.md).

### Playing

- **Player bar:** quiet grey times and icons, white title, the play button in the
  accent. The seek bar can be a live audio visualizer.
- **Waveform:** custom bars drawn over SoundCloud's, coloured by the cover. They
  rise toward the cursor, with the playhead.
- **Next up queue:** acrylic panel, title over artist, actions on hover, played
  tracks faded, the playing one tinted. Rows stay 56 px tall because SoundCloud
  positions them in 56 px steps.
- **Ambient mode:** a full-window now-playing view (button in the player bar). **Details** has the
  song's facts, lyrics, up next, waveform and comments; **Minimal** is the cover, name and controls.
  Its options (top left) are kept in `hoqNpView`, `hoqNpBack` and `hoqNpSay`. It's built from the
  app's own parts (`.hoq-vol`, the right-click menu's glass, the View buttons): keep it that way.
  It prints the tempo but not the key: only 6 of 17 known keys were right.
- **Compact player:** a small always-on-top window. Three layouts (player / bar /
  name only), pin on top, and fade when the mouse leaves (like a Discord overlay).
- **Audio menu (EQ button in the header):**
  - **EQ:** 6 bands plus presets (Bass, Warm, Vocal, Treble, Punch, Old PC, Night…).
  - **Volume:** boost up to +12 dB (with a limiter so it doesn't crackle),
    "Even out volume" (auto level), and **Crossfade** (1–8 s; the song fades out
    into the next, one at a time).
  - **DJ mixing** (Volume tab, desktop, off by default): the next song plays in
    *over* this one. Speeds matched when they're within 6% (half and double time
    count), beats and bars lined up, and the bass changes over in the middle, so
    only one song has it at a time. Then the new song eases back to its own speed
    over 16 s. Short / Medium / Long is 8 / 16 / 32 beats; past 16 only where one of
    the two is quiet. Songs with no steady beat, or too far apart in speed, are
    blended instead (5–12 s). It takes over from Crossfade while it's on.
    - **Pick what fits** (on with it): of the next 8 songs, the one closest in
      speed, key and loudness goes first. Albums, songs you queued yourself and the
      last song in the queue stay where they are.
    - The line under it says what's coming ("Next: …, on the beat (118 → 120 BPM)").
    - No mix for: repeat-one, a jam, Go+ previews and YouTube songs, or with nothing
      up next. Skipping, pausing or seeking in the middle of a mix ends it at once.
  - **Space:** 14 rooms (Bathroom, Shower, Concert hall, Church, Cave, Car outside,
    Underwater, Old radio, Phone speaker, Tunnel, 8D…) with an amount slider.
  - **Speed:** Normal / Slowed / Slowed + reverb / Daycore / Sped up / Nightcore, or
    any speed 0.5–1.5×. Speed and pitch move together like a record (no warble).
  - At rest the whole chain passes audio through untouched.
- **Audio output picker (headphones button):** send SoundCloud to any output device
  without changing the Windows default. A watchdog falls back to the default device
  if the chosen one stops responding (asleep monitor, unplugged headset), and tries
  it again when it reconnects.
- **Volume:** a horizontal slider instead of SoundCloud's vertical pop-up.
- **Go+ songs from YouTube** (desktop, Settings → Desktop, on by default): when a
  song would only play SoundCloud's 30-second Go+ preview, the app finds the same
  recording on YouTube and plays it in YouTube's own embedded player, a small card
  (bottom left, drag it anywhere) while it plays.
  - **Picking the video:** the length counts most (a music video with a long intro
    loses to the plain audio), then the title, the artist's own channel, and the
    right version (an acoustic track gets the acoustic recording; remixes, live
    takes and sped-up uploads drop back). "Not it" plays the next match, ↗ opens it
    on YouTube, × goes back to the preview.
  - **Controls:** SoundCloud's play button, Space, the media keys, the seek bar and
    the compact player work the YouTube player, and the bar shows its time. When the
    video ends, SoundCloud plays the next song. Discord, Last.fm, stats, jams and
    listen along follow the YouTube player's progress.
  - **Songs SoundCloud won't start at all:** usually SoundCloud gives no preview.
    Either the play button is greyed out ("Unavailable", nothing happens), or
    pressing it opens SoundCloud's Go+ checkout, which the host stops from loading.
    The app catches both presses and plays the song from YouTube straight away.
    SoundCloud's bar never gets that song, so the app says what's playing:
    - The bar's song slot, Discord, Last.fm, stats, jams and the compact player
      all show the pressed song.
    - Pressing its button again pauses or plays it.
    - When it ends, the next row of the list it was pressed in plays.
    - A playlist or album with nothing SoundCloud will play: its own button plays all of
      it, one song after another. Next and Previous go through it.
    - Their buttons look like any other play button (`html.hoq-goyt`), not greyed out.
    - Starting any song SoundCloud can play ends it.
  - **No match:** the card says so and the preview plays.
  - **Doesn't reach YouTube:** the EQ and effects, speed and the output-device
    picker. Its audio plays through the Windows default device.
  - **Go+ subscribers:** SoundCloud gives a signed-in Go+ account full streams, so
    the card never shows up for them.

### Pages

- **Home (new design):** shelf tiles are bare rounded artwork, rows are soft
  panels, headings take the accent, genre chips use the tag style, hover keeps the
  cover bright with a small play button in the corner.
- **Profiles:** Find a track (searches the artist's whole catalogue through
  SoundCloud's API), Play all, Shuffle, a "You & <artist>" card from your listening
  stats (plays, this month, last played, your most-played tracks of theirs), "New"
  tags on tracks posted since your last visit, and a cleaner header. The tools sit
  on the banner, not in the tab bar.
- **Search:** filters as an icon list like the Library nav, plus two switches of
  the app's own (desktop only; each stays on for later searches until turned off).
  Both put a ranked block on top of SoundCloud's results, whose own list stays
  below (§7: a hidden lazy list loads forever).
  - **Best match:** SoundCloud's tracks for the query, re-ranked: the exact title
    first ("Artist - Title" and "artist title" count), then the whole phrase, then
    all the words; plays break ties; remixes, sped-up, covers and the like drop
    back unless the query asks for them.
  - **Lyrics:** a line you remember → Genius's site search names the song (fetched
    by the host through the WebView's own network stack, see §7) → its best
    SoundCloud upload is found the same way.
- **Fresh** (a Library tab next to Friends, PC only; "Fresh from favorites" until v1.6.52): what
  your 20 most-played artists (this app's counts, last 30 days, all time if thin)
  posted in the last 60 days that you haven't liked or played, newest first. The
  artists are found among the people you follow and the uploaders of your likes,
  else by a search for that exact name. Kept a week (`hoqFrCache`). It shares
  Friends' view and player (`_flKind`, `hoqFlList`, `hoqFlRender`, `hoqFlItems`, `hoqFlClick`).
  **Friends** ("Friends' likes" until v1.6.52) and Fresh are drawn after SoundCloud's own Likes
  page, measured off it: covers five across, its heading, view switch (`hoqFlView`) and Filter.
  - **The tabs are there with SoundCloud's own:** a one-frame CSS animation on the row
    (`hoq-libnav`) tells the page it was drawn; the 1.2 s round is only the fallback.
  - **The lists are looked up ahead** when you open your Library (`hoqFlWarm`), and an old
    list stays up while the new one loads. From nothing: Friends ~3 s, Fresh ~7 s.
- **Likes' own buttons** (PC only, `hoqLikesTools`): Play all, Shuffle, and two more.
  Both read all your likes (`hoqMyLikes`, 200 a page).
  - **Forgotten** (`hoqForgotPlay`): all your likes shuffled, the ones this app
    hasn't played in months up front (`hoqPlayedAgo`, from the stats' per-day counts
    by title: 70 days kept). Weights: not played in 70 days or never 1, 45–70 days
    0.7, 21–45 0.35, 7–21 0.12, this week 0.03. A weighted shuffle (`hoqWeighted`),
    the first 300, played as a list of our own (`hoqPlayOwn`, like Friends' player).
  - **Dead songs** (`_flKind = 'dead'`, `hoqDeadLoad`): liked songs that stopped
    playing, in Friends' view with no tab of its own (Likes takes you back). Go+
    only (`policy: 'SNIP'`), not in your country (`BLOCK`), can't be streamed
    (`streamable: false`), and **deleted or made private**: those vanish from your
    likes without a word, so the app keeps a list of your likes (`hoqLikeSnap`:
    title, uploader, path, length, when liked) and calls one gone when it's missing
    from your likes *and* `/tracks?ids=` doesn't have it any more (you took the like
    back: SoundCloud still has it). A failed ask calls nothing gone and keeps
    the unsettled songs on the list for next time. Gone ones stay listed
    (`hoqLikeGone`) until × takes them off, or they're back in your likes. Another
    account starts a list of its own. Play plays it from YouTube
    (`hoqDeadPlay`: the Go+ player started by hand, `hoqGoWant` built from what was
    kept; with Full Go+ songs off it opens a YouTube search). The list is refreshed
    quietly once a day from the Likes page (`hoqDeadQuiet`), so a song deleted in
    between is caught. The first check can't know what died before it, and says so.
- **Friends' radio** (Friends tab, Radio): an endless mix from what the people you
  follow like, the songs you've liked too (`hoqRadioPool`: the first 60 people you
  follow, their latest 40 likes each). Songs more of them liked come up sooner
  (weighted by how many). 150 at a time as a list of our own; when the last one has
  1.5 s left (`setInterval`, 0.7 s) the next 150 start, never opening with the song
  that just ended. A new round once fewer than 20 are left unplayed. The pool is
  asked for again after 6 h, while a song plays; the old one stays when SoundCloud
  doesn't answer. `window.__hoqRadioInfo(last)` for tests (`last`: put on
  the batch's last song).
- **Song forecast** (Upload page): how many plays a new song will likely get in its
  first month, drawn as a waveform of what songs like it got, with the likely half in
  the accent. Below the drop box first, then under the cover while you fill in the form
  (after the fields on a narrow screen). It uses your earlier songs, followers, how long
  ago you last uploaded, the cover, and the file's length, read on your PC. The switch
  shows what Amplify would add (songs of 1 to 10 minutes). How it was made: §4.
- **Notifications / messages / "…" menu:** same card style as the other menus.
  The "…" menu scrolls instead of running off small windows.

### Friends and Discord

- **Friends listening (Social/Settings):** everyone who has the app open and a track
  loaded, live (polled every 15 s from the friends server). Names come from the
  name set in Settings, else Discord, else the SoundCloud account.
- **Listen along:** follow someone's playback (same track, same spot, keeps
  following). Not while you're in a jam.
- **Jam** (Social, desktop only): a shared session like Spotify's Jam. One person
  starts it and gets a 6-character code; friends join with the code, or with
  **Join jam** on the host's row in Friends listening (a host can switch that off).
  The host's app plays: guests follow its song, play/pause and seeks, each change
  applied once so a guest pausing on their side isn't fought. Anyone in the jam
  adds songs to a shared queue (the **+** on any track row, right-click → Add to
  Jam, or "Add what's playing"), and the host's app plays the queue in order as
  songs end (or **Play now** / **Play next now**). A guest who plays something
  else for 8 s straight drops out of following and gets **Back to the jam**. A
  guest dropped by the server (PC asleep past 90 s) rejoins by itself, at most
  once in 5 minutes: joining hands out a new key, so the same account in one jam
  on two PCs would otherwise knock each other out forever. The
  server side is `/jam/*` in `proxy/friends-server.js`: a key per person, 50
  people, 100 queued songs, ends 10 min after the host's app goes quiet.
  - **Reactions:** six buttons under the song (`HOQ_JAM_REACTS`, the server takes
    only those: `JAM_REACTS`). POST `/jam/react {e}`, at most one per member every
    0.6 s. The state carries the last 12 s of them with a growing `n`, and each app
    floats each one by once (`#hoq-jam-fx`, `hoqJamReactsShow`). Your own shows as
    you tap.
  - **Vote-skip:** POST `/jam/skip {on}` votes to skip the song that's on (`on:
    false` takes it back). The state's `skip` has `votes` (ids still in the jam),
    `need` (half the jam, rounded up) and `on`. The host's app skips once the votes
    reach `need`: the next queued song, else SoundCloud's own Next
    (`hoqJamHostTick`). Votes clear when the song changes. `on` means the host's app
    can do this: apps from 1.6.50 send `caps: ['skip','react']` with every `now`,
    and guests of an older host get no button.
  - **Overtaken answers:** a state with a lower `v` than the one shown is dropped
    (`__hoqJam`), so a late reply can't flip the host back.
  - **Pass the aux:** the host hands the jam to someone in it (the crown button by
    the people, then Make host). POST `/jam/pass {to}`, host only; the server makes
    `to` the host and clears the skip votes and `caps` (the new host's app sends its
    own with its first `now`). Each app sees the change in the state (`host`) and
    switches role in `__hoqJam`: the new host starts reporting and playing the
    queue, the old one follows like any guest. Apps say they can host when they
    start or join (`caps: ['aux']` in `hoqJamMe`; `aux` on each member in the
    state): an older app can't, so it gets no Make host button and the server
    refuses it (409). The host's Discord row and Join button follow (`_lastRpc`).
  - **Save as a playlist:** every app in a jam writes down the songs it saw play
    (`hoqJamLog`: link, title, artist, cover; 300 at most, each once). When the jam
    ends or you leave, a list of 2 or more waits on the Jam card a week
    (`hoqJamDone`) with **Save as a playlist**: a private SoundCloud playlist named
    "Jam with <host> · <date>", made by SoundCloud's own playlist model (its
    `save()`: POST `api-v2/playlists` with `{playlist: {title, sharing: 'private',
    tracks: [ids]}}`, exactly what its "Create playlist" sends). The songs are found
    again by link (`/resolve`, 200 at most). 30 s without an answer gives up and
    says to check your playlists first. Tested by catching that request in the page
    (never sent): `scratchpad` `save-test.js` / `save-ok.js` (a stand-in `save`).
- **Discord Rich Presence:** what you're playing, progress and cover on your
  Discord profile. The status line can show the artist, the song, or
  "holdonquietlySC". Optional buttons, and it hides after 5 min paused.
  **Join my jam** (Settings switch `hoqRpJamBtn`, off by default): while you host a
  jam that's open to the friends list, the first button opens
  `sc.holdonquietly.com/jam/<CODE>` in place of "Get holdonquietly". A test copy
  never talks to Discord; it logs `RP preview (test copy, not sent): …` with the
  activity it would send, so buttons can be checked there.
  **Discord's own Join** (`hoqRpJoinNative`, on by default, only matters with Join
  my jam on): instead of the link button, the activity gets a `party` (id
  `hoqjam-<CODE>`, size = people in the jam / 50) and `secrets.join` =
  `hoqjam:<CODE>`. Discord refuses secrets together with buttons (error 5005,
  "secrets cannot currently be sent with buttons"; osu! does the same), so the
  buttons step aside while it shows; if Discord refuses it anyway, `joinRefused`
  drops it for the run and the link button comes back. Every app subscribes to
  `ACTIVITY_JOIN` and `ACTIVITY_JOIN_REQUEST` after READY: a join hands over the
  secret and the app opens the jam like an invite link (`OpenLink`); an ask to join
  is let in (`SEND_ACTIVITY_JOIN_INVITE`), since the jam is open to anyone who sees
  the status. The released app registers `discord-<app id>://` (HKCU) to run
  itself with `holdonquietly://discord`, so Discord can start it for a join (an app
  that's already open takes that over the link pipe). Tested in the lab with
  `rpctest:frame:<json>` (test copies only: a Discord message handed in); **not yet
  tried on real Discord.**
- **Mix tracklists on Discord:** with Mix tracklists on (below), a mix shows the
  song inside it: details/state = that song and artist, `large_text` = "in <mix>",
  the time bar runs over that song, and Listen on SoundCloud opens the mix at it
  (`#t=m:ss`).
- **Play in Discord:** asks the Quiet bot to play a track (per-row icon in each
  track's action row, and in the player bar). See PLAY-IN-DISCORD.md.
- **Share to Discord:** posts the current track to your webhook (kept locally in
  `webhook.txt`, never in the page or the repo).
- **Community feed:** short posts + shared tracks from other app users. A post's
  SoundCloud links open in the app; any other link opens in the browser.

### Stats and accounts

- **Listening stats:** counted by the app itself (SoundCloud has no history to
  read). Plays, time, top artists / tracks, all time or 30 days, plus a monthly
  **Recap** card you can save or share.
- **holdonquietly account (optional):** log in to holdonquietly.com and your stats
  and settings sync across PCs. The stats can come back if lost locally, and can show
  on your holdonquietly profile along with "Listening now". Not needed to use the app.
- **Scrobbling** (Settings → Scrobbling, PC only): Last.fm and ListenBrainz, done by
  the host, so neither login is ever handed to the page.
  - A play counts once it has been **heard** for half the song or 4 minutes,
    whichever comes first, on songs over 30 s (`PlayWatch` in `Scrobbling.cs`, one
    per service). Heard = the position moving on between ticks about as fast as the
    clock (times the speed setting). A seek, SoundCloud resuming a long mix where you
    left it, or the app reopening mid-song adds nothing (it used to go by the
    position alone, and scrobbled those at once). The timestamp is when it started,
    or when it was first seen if that was more than 15 s in.
  - Every counted play goes into a queue on disk first (`lastfm-queue.json`,
    `listenbrainz-queue.json`, oldest first). Last.fm's drops plays older than 14 days
    (it refuses them); ListenBrainz takes any age, so its own are kept. A play leaves only when the service took it, in batches (Last.fm 50, ListenBrainz 100).
    Sending is tried again after a "now playing" that worked, on each new play, and
    every 5 minutes. A batch the service calls invalid is retried one play at a
    time, so only the bad play is dropped.
  - A sign-in the service refuses (Last.fm error 9/4, ListenBrainz 401) shows as
    "reconnect" / "needs a new token" in Settings and keeps the queue until then. One
    pop-up says so too (`hoqScrobTell`, again after 3 days).
  - ListenBrainz also answers 401 when the **token is fine but the account can't take
    plays**: no verified email, or paused. `/1/validate-token` still says valid, so it
    looks like it "disconnects after one song". The 401's `error` text tells them apart
    (`WhyRefused`): that state is `held`, not `dead`. The host asks again every half
    hour, on start and from Check again (`Recheck`), then sends everything kept.
    Test against a stand-in with `HOQ_LB_ROOT`.
  - ListenBrainz: the person pastes their user token. The host checks it
    (`/1/validate-token`), keeps it DPAPI-sealed in `listenbrainz.dat` and never
    sends it back to the page.
  - **Love what you like** (`hoqLove`, on by default while either is connected): a
    song you like on SoundCloud (anywhere: here, the phone, soundcloud.com) is loved
    on Last.fm (`track.love`) and ListenBrainz (recording feedback, score 1), and
    unloved when the like goes. The page looks at your newest 50 likes every 3 min
    and a few seconds after a like button is pressed here (`hoqLoveCheck`, state in
    `hoqLoveSeen`): new = liked after the newest one seen before (a like taken back
    lets an older one slide into the 50, and that isn't new); the first look loves
    nothing. ListenBrainz needs a recording: the `recording_msid` of your own listen
    of it, else MusicBrainz's `recording_mbid` when `/1/metadata/lookup` names the
    same song; a song liked before its play counted is looked for again 10 min later.
  - **Scrobble the songs in mixes** (`hoqMixScrobble`, off): with Mix tracklists on,
    the host scrobbles the song inside the mix (its own start and length) instead of
    the mix.
  - Testing: `HOQ_LASTFM_ROOT` and `HOQ_LB_ROOT` point the host at stand-in
    services. With them set, a test copy scrobbles there, and Last.fm sign-in skips
    the browser. Without them, a test copy never scrobbles.
- **Several SoundCloud accounts:** save logins and switch without logging out. Saved
  logins are DPAPI-sealed (`accounts\<name>.acct`), like the Last.fm and holdonquietly ones.
- **Changes** (a tab in Social/Settings, desktop and phone): what changed, newest
  first, each line tagged New or Fix and Phone or PC. A dot on the tab (and on the
  Social/Settings button) until you've opened it since the last update. The list is
  `HOQ_CHANGES` in `preload.js`.

### Desktop

- **Frameless window** with its own titlebar (macOS-style dots: grey at rest,
  coloured on hover), edge resizing, and a maximize that fills the work area of
  whichever monitor the window is on.
- **Small windows:** below 1280 px wide the page zooms out to fit, like browser
  zoom, so the layout never breaks. The compact player is never zoomed.
- **Tray icon:** closing hides to the tray. Its menu has the song, play, next, previous,
  like, a volume slider, the compact player and Quit (`BuildTrayMenu`; liked and the
  volume are asked of the page as it opens, `__hoqWinState`).
- **Taskbar buttons:** previous / play / next on the taskbar thumbnail. Right-click the
  icon: the last 8 songs, Likes, Compact player, Start a jam (`BuildJumpList`). They
  start the exe with `--do=…`, which the open app takes over the link pipe (`RunDo`).
  Never a holdonquietly:// link: any website can open those, and could press Like.
- **Windows' media controls** (`WinShell.cs`, `SetupMediaControls`): the app's own entry,
  fed by the page's `media:` message (`hoqWinTick`). The browser inside made one too,
  named msedgewebview2.exe; `--disable-features=HardwareMediaKeyHandling` switches it off.
- **One app:** opening it again brings up the open one. The window opens where and how it
  was left (`windows.json`, device pixels; a monitor that's gone: the nearest one).
- **Coming back by itself:** the page crashed or is stuck: it's loaded again; the whole
  browser gone: the app starts itself again (`--restarted=<pid>`, then `--tray`,
  `--min` or `--back` for how the window was). Either way the song carries on
  (`RecoverSong` → `__hoqRecover`). A fourth crash in 10 min stops with a message.
- **Settings → Windows** (all off): start with Windows (HKCU Run, `--tray`, its path put
  right when the exe has moved), song progress on the taskbar icon, pause on lock, pause
  when the output in use disconnects (`hoqWatchOutputs`; a jack that isn't a device of
  its own can't be told apart), and your own shortcuts (`RegisterHotKey`, host side), with a number pad preset
  (Alt + 5 plays, 4/6 back and on, 8/2 volume, 0 like, 3 compact, 9 show or hide; Num Lock on).
- **Song pop-up** (Settings → Desktop, off by default): a small cover-and-title card
  in the corner of whatever screen you're on when the song changes. It never takes
  focus and clicks go through it. There's a Preview button. (The Desktop section
  sat under Social until Dec 5: "desktop" was missing from `SET_SECS`.)
- **New uploads** (`hoqUploads`, off): the page looks at SoundCloud's stream every
  10 min (`hoqUploadsCheck`, state `hoqUpSeen`); a song someone you follow posted
  since the last look (not reposts, not your own, at most 3, from the last 2 days)
  shows the same card, "New from <artist>", for 8 s. That one takes clicks
  (`SongToast.ShowUpload`, no WS_EX_TRANSPARENT): a click brings the app up and
  plays it (`Program.PlayFromToast` → `window.__hoqPlayPath`). Several queue up.
  The click itself isn't checked by a test (WPF ignores posted mouse messages and a
  real click would take the mouse); `__hoqPlayPath` is.
- **Timed comments** (`hoqComments`, off): comments left at a moment of the song
  float up bottom left as playback gets there, 3 at most at a time (`hoqCommentsTick`,
  the song's comments asked for once, up to 200). A seek skips what it jumps over.
- **Mix tracklists** (`hoqMixList`, off): a mix of 10 min+ whose description reads as
  a tracklist (`hoqMixParse`: 3+ lines with a time, at the start or end of the line,
  times going up, the first within 10 min, all inside the mix) gets a bar above the
  player, bottom left: the song that's on, previous/next (`hoqSeek`), and the whole
  list. The track's description comes from SoundCloud's player when it has it, else
  `/resolve` (`hoqCurTrack`).
- **Lyrics** (`hoqLyrics`, off): a mic button in the player's actions opens a panel
  with the song's lyrics from LRCLIB (lrclib.net), the line that's on lit when
  they're timed. The host asks (`lyrics:get:` → `LyricsGet`, `/api/search`, same
  length ±3 s, synced first; User-Agent `holdonquietly/<version> (repo url)`), only
  while the panel is open, with the song's own name and artist (`hoqLyricsNames`:
  "Artist - Song (Free Download)" by a label → Song by Artist). `HOQ_LRCLIB_ROOT`
  points it at a stand-in.
- **Right-click menu** (`buildContextMenu`): the song that's on (cover, title; a click opens
  it) with previous / play / next / like in a row, then Copy, Play in Discord, Add to Jam,
  Copy link, Save image for what was right-clicked, then Reload and Inspect element.
  Any press outside closes it. The newer pages are frames and their events never reach
  the top page, so `attachFrameContextMenu` opens it, closes it and passes it keys from
  inside them. Ctrl+Shift+C opens the real element inspector.
- **Pop-ups on hover** come in two kinds: `.tooltip` and `.dialog` (the artist card) on the
  older pages, MUI tooltips in the frames (labels, the artist card, the waveform's
  comment card). A page audit never sees them: hover for them, or run
  `popups.js` from the checks folder.
- **Ad skipper:** mutes and fast-forwards audio ads (titlebar button). Local, optional.

### Phone

Three ways to get the theme on a phone, all built from the same `preload.js` by
`tools/build-userscript.js`. Details in MOBILE.md.

- **sc.holdonquietly.com (proxy):** SoundCloud served through your own domain with
  the theme injected. No install. Your PC signs it in: **Sign in → Scan the code**
  scans the app's Settings → Phone → Show code with the phone's own camera, in the
  same Safari tab or Home Screen web app (no new tab, nothing to paste). The login
  is then set by the proxy's server, so iOS keeps it for a year instead of a week.
  No PC: **Sign in → No PC?** walks through a bookmark run on soundcloud.com that
  carries a sign-in made there over to the proxy (a stand-in until there's a
  direct sign-in; MOBILE.md has the steps). Settings → **Home Screen app** →
  **Copy link** moves a sign-in between Safari and the Home Screen app.
  Added to the Home Screen it's its own app (holdonquietly name and icon, dark,
  standalone). It has its own
  phone layout, laid out like a phone app:
  - **Top bar:** logo, search, and (signed in) notifications, messages and you.
  - **Tab bar at the bottom:** Home, Feed, Library, Social (signed out: Home,
    Search, Social). Social opens the Social/Settings page.
  - **Floating player** above the tabs: cover in the play button with a progress
    ring, title and artist, previous, next, like and Discord. Swipe it to skip.
  - **Full-screen player** (tap the floating player): big cover, a seek bar you can
    drag, shuffle, previous, play, next, repeat, like, Discord, Share (the phone's
    share sheet) and Queue. The queue is SoundCloud's own "Next up" as a sheet.
    Title and artist take you to their pages. Swipe down to close.
  - Track rows are compact (cover with the play button on it, one row of actions),
    search filters are a row of chips, and artist pages, the classic track page and
    signed-in pages from SoundCloud's newer app (Home modules, track pages) are
    reflowed for the width. Mouse-only settings are hidden.
  - **Your PC** (Social, phone site only): a remote for the PC app. With the PC's
    Settings → Phone → **Phone remote** on (`hoqRemote`, off by default) the card
    shows what the PC plays (cover, title, a seek bar you tap, the time) with
    previous, play/pause, next and the PC's volume. Without it, one line at the end
    of Social says how to turn it on (signed out: nothing). It asks only while
    Social is on screen (`hoqPcSees`, `hoqPcLoop`). Server side under §5 (Phone
    (proxy), `/__hoq/pc`); the PC side is `PhoneRemote.cs`: the page's media
    message carries `remote` and `vol`, the host reports on a change (another song,
    play/pause, the volume, a seek of 3 s+) and every minute, and long-polls the
    commands, run like the tray's (`__hoqCmd`; `play` and `pause` say which, so two
    taps can't cancel out). Like isn't one of them, on purpose.
- **Userscript** (iPhone *Userscripts* app / Tampermonkey), **Shortcuts** action,
  and a **bookmarklet**.

---

## 4. How it's built

### Files

| File | What it is |
| --- | --- |
| `Program.cs` | the host: window, WebView2, messages from the page, Discord RPC, friends server calls, webhooks, accounts, mini player, multi-monitor, zoom-to-fit, updater wiring, tray |
| `preload.js` | everything page-side: CSS (`BASE_CSS`, `MUI_CSS`), theming, panels, features |
| `Desktop.cs` | song pop-up window + taskbar thumbnail buttons |
| `Updater.cs` | GitHub-release self-updater (download, swap on quit) |
| `HoqAccount.cs` | holdonquietly.com account (login, stats/settings sync) |
| `LastFm.cs` | Last.fm auth + scrobbling |
| `ListenBrainz.cs` | ListenBrainz token + listens |
| `Scrobbling.cs` | what Last.fm and ListenBrainz share: when a play counts, the queue on disk |
| `ShortcutHelper.cs` | Start-menu shortcut / app identity |
| `tools/build-userscript.js` | builds the phone versions into `dist/` from `preload.js` and the three files below |
| `tools/mobile.css` | the phone layout (top bar, tab bar, players, every page at phone width) |
| `tools/mobile-ui.js` | the phone UI: tab bar, floating player, full-screen player, queue |
| `tools/mobile-frame.css` | phone rules inside SoundCloud's newer-app frames (signed-in Home modules, track pages) |
| `tools/mobile-signin.js` | the phone's signed-out Sign in sheet and its QR scanner (camera + jsQR, pinned by hash) |
| `proxy/app/` | the phone web app's manifest and icons, served at `/__hoq/app/` |
| `tools/phone-preview.js` | headless Chrome at iPhone size on sc.holdonquietly.com with your local build swapped in (§6) |
| `tools/cdp.js`, `tools/shot.js` | inspect / screenshot a running app over the debug port (`CDP_PORT`, 9222 by default) |
| `tools/test-copy.js` | the permanent desktop test copy: build, start, stop (§6) |
| `proxy/hoq-beta.conf.example` | the shape of the server-only file that holds the phone beta's code (§5) |
| `proxy/` | nginx config + the friends server (`friends-server.js`) for sc.holdonquietly.com |

### Page ↔ host

The page sends string messages with `scPost(...)`: `rpc:{…}` (now playing),
`playreq:` / `webhook:` (Discord), `mini:on|off|size|pin|alpha`, `win:*`,
`acct:*`, `hoqacct:*`, `toast:test:`, `feed:*`, `recap:*`, `open:`, `saveimg:`…
The host replies with `ExecuteScriptAsync` calls to `window.__hoq*` functions
(friends list, update notices, Discord widget, account state…). Anything that comes
from a server is checked as JSON before it reaches the page, so it can't become code.

### Two generations of SoundCloud at once

- **Classic pages** (header, player, Library, profiles, search, your own tracks):
  plain markup, themed by `BASE_CSS` with SoundCloud's class names.
- **New pages** render as a separate MUI app in a **same-origin iframe**: other
  people's track pages (`.webiIframeV2Layout`), Home (`.webiEmbeddedModuleIframe`,
  `home-sdui`), Artist Studio. `themeFrames()` runs every second and, for each frame,
  injects `BASE_CSS + MUI_CSS`, copies the accent variables, mirrors our `<html>`
  classes and adds `hoq-webi`. New-page rules are in `MUI_CSS` and work mostly by
  repointing MUI's own colour tokens (`--mui-palette-*`) at the accent.
- **Orange repaint:** SoundCloud orange that CSS can't reach gets repainted with
  inline accent styles by `recolorOrange()`. It has a skip list for things that get
  their colour from CSS instead (header icons, player bar text, our own buttons).
  Inline `!important` beats any stylesheet, so anything on that list must stay off it.

### Audio

SoundCloud plays through Web Audio. The app hooks `createMediaElementSource` (to
find SoundCloud's AudioContext and audio element) and `AudioNode.connect` (to splice
its chain in before the speakers):

```
EQ bands → pre ─┬→ dry ──────────────────┐
                ├→ convolver (rooms) → wet ┼→ sum → HP → LP → pan (8D) → level → crossfade → boost → limiter → soft clip → out
                └→ delay ⇄ feedback (echo) ┘
```

Rooms are synthesized impulse responses (no downloaded files). A 100 ms ticker
handles speed (`playbackRate` with `preservesPitch` off) and the crossfade envelope.

**DJ mixing** (`hoqDj*` in `preload.js`, state in `window.__hoqDj.state`):

- **Listening ahead** (`hoqDjStudy`, once per song): the waveform JSON says where the
  song really starts and stops (its heights go by decibels). The first 42 s and last
  45 s of its plain HLS stream are decoded to 11 kHz mono: hits per 1/100 s
  (`hoqDjEnv`), tempo and beat (`hoqDjGrid`), one beat fitted through both ends
  (`hoqDjWhole`, which also picks the 1 of the bar), key (`hoqDjKey`). About 1 s of
  downloading and 0.4 s of work, in slices of 6 ms. Copy-protected songs can't be
  decoded: they're blended.
- **Two songs at once:** SoundCloud has one `<audio>` and hands it from song to song.
  5.5 s before a mix its `_mediaElementManager` is given a second one, and the next
  song starts in that, unheard. When the mix starts, `playNext` runs with the old
  song's `pause` and `seek` switched off, so it plays on underneath and is disposed at
  the end. Its element is the spare for the next mix. The bar, history, Discord and
  scrobbles move on at the start of the mix.
- **Lining up:** the next song waits at its spot at speed 0 and is let go on time, then
  held there by nudging its speed (4% while unheard, 0.4% after). Measured on what was
  heard: 0–3 ms apart, with the PC at 100% CPU.
- **Per song:** a bass shelf and a gain (`__hoqDeck`) between SoundCloud's last gain and
  our EQ. The `connect`/`disconnect` hooks know about them. Fades are scheduled on the
  audio clock, and so is the tick during a mix: timers slow to once a second in the tray.
- If anything isn't where it's expected, there's no mix and the next song starts as usual.
  `state.why` says why the last one ended or was called off, and each mix leaves one
  `dj:` line in the log (mixed / cut short / called off, on the beat or blended).

### Stats

Counted locally from the now-playing tick and stored in `localStorage.hoqStats`:
totals, per-artist / per-title counts, per-day counts for 70 days, and first/last
play per artist. With an account, each PC uploads its own tally and the app shows
the sum, so nothing is counted twice.

### Friends server

A tiny Node server (`proxy/friends-server.js`, pm2 `hoq-friends` at
`/opt/hoq/server.js`, port 8790, behind nginx at `sc.holdonquietly.com/__hoq/fb`).
The app POSTs `/presence` and GETs `/friends` and `/feed`. People drop off after
5 min of silence. Jams live at `/jam/*`: POST `start`, `join`, `add`, `remove`,
`now` (host only), `leave`, `end`, and GET `/jam/state?code&id&key&v`, which holds
the request up to 20 s until something changes. The host app makes every call
(page → `jam:req:` / `jam:watch:`), like presence and the feed. Test copies never
post, unless `HOQ_BACKEND` points them at a local copy (§6). The phone versions have
no host: their page reads and posts the feed itself at `/__hoq/fb/feed` (the
shim's `__hoqFeedNet`; the server sends CORS `*`). Profile and track links in
presence, jams and posts must be soundcloud.com links (`scProfile`, `scUrl`).
Cover art must come from SoundCloud's image servers, `*.sndcdn.com` (`scImg`, and
`hoqScImg` in the page; jam.html checks too). Any https image let whoever posted it
see the address of everyone whose app showed it.

**Who can change what.** Presence and jam member ids are public: the friends list
shows them, and so does every jam's member list.
- A presence entry posted with an `ik` only takes changes (and the take-down) that
  carry the same `ik`, until it lapses after 5 min of silence. Changes from anyone
  else get the same "ok" and are ignored. Entries from apps older than 1.6.46 have no
  `ik` and work as before.
- `join` with an id that's already in the jam needs that member's `key` (the app
  sends it when it's already in that jam) and gets the same key back. Without it
  the answer is 409 `already in`. Before, any join under an id took that member's
  place, the host's included, and with it the jam. A member that lost its key gets
  back in once it drops out (90 s without a check-in).

**Jam invites.** POST `/jam/invite {code,id,key,to}`: anyone in a jam asks a friend
who's on now (`to` is their presence id). POST `/jam/invites {id,ik}`: an app
collects its invites (every 20 s, `hoqJamInvitesPoll`), shown as a pop-up with
Join and in the Jam card. `ik` is a private key each app sends with its presence
(`hoqIk`) and the server never lists, so a presence id seen in the friends list
can't read anyone's invites; a wrong key gets the same empty answer as none.
Invites last 15 minutes. GET `/jam/peek?code` answers the invite page (whose jam,
how many, what's on), rate-limited like joins.

**Invite links.** `sc.holdonquietly.com/jam/<CODE>` (nginx serves
`/var/www/hoq/jam.html` from `proxy/jam.html`; upper-case codes, so no SoundCloud
link is shadowed) hands `holdonquietly://jam/<CODE>` to Windows. The released app
registers that link type in `HKCU\Software\Classes\holdonquietly` on each start
(never a test copy or a dev build). A launch with a link while the app is open
passes it over a named pipe (one per data folder) and quits; the running app joins
(`window.__hoqOpenLink`). A launch with no app open joins once the page is up.

### SoundCloud's own player (Friends' likes)

SoundCloud's classic web app is webpack 4: pushing a chunk onto `window.webpackJsonp`
hands back its `require`, and its module cache holds the player and its models
(`hoqScRequire`, `hoqScFind`). Modules are found by what they export, never by
number (the numbers change with every SoundCloud build):
- the player: `playSource(source, sound, context, options)`, `toggleCurrent`,
  `getCurrentSound`, `isPlaying`, `isSourceActive`;
- the playlist model: its prototype chain has `prepareSounds`, `saveFormat` and
  `getQueueMetadataAt`, and not `isStation`. Built from `{ id, kind: 'playlist',
  tracks: [full track JSON], ... }` with `{ parse: true }`, it makes its own songs.

Friends' likes hands its list over as such a playlist that only exists in the page
(a negative id, never saved), so a pressed song plays in place and the list is the
queue, exactly like SoundCloud's own lists. Track data is asked for again per list
(`/tracks?ids=`, 50 at a time): the stream permission in it expires. Plain lists
can't be a source (the player wants `getQueueMetadataAt`, which only the audible
models have). If any of it can't be found, the song's page opens instead.

### Go+ songs from YouTube

1. **Is it a preview?** `hoqGoTick()` (every 0.5 s) looks the song in the player bar
   up with api-v2 `/resolve` and the page's own sign-in (the `oauth_token` cookie).
   It's a preview when every stream is `snipped`; the track also gives `full_duration`
   and `publisher_metadata.artist`.
2. **Find it.** The page asks the host (`yt:search:{rid,q}` → `window.__hoqYtRes`).
   The host fetches YouTube's results page with a plain HTTPS request (§7) and
   reads its `ytInitialData`:
   - A video there is a `videoRenderer`, or, in the layout YouTube tries out on
     about 1 request in 6, a `lockupViewModel`. Both give the same fields.
   - It returns id, title, channel, length, badges and views.
   - An empty answer is asked once more.

   `hoqYtScore()` ranks the results.
3. **Play it.** A `youtube-nocookie.com/embed/<id>?enablejsapi=1` iframe in
   `#hoq-yt`, driven by YouTube's postMessage widget protocol, the one its own IFrame
   API script speaks:
   - The player sends `readyToListen`; the page answers `listening`.
   - The player then sends `onReady`, `infoDelivery` (time, length, state, title)
     and `onStateChange` / `onError`.
   - The page sends `command` messages: `playVideo`, `pauseVideo`, `seekTo`,
     `setVolume`.
4. **Hand control to YouTube.** SoundCloud's preview is paused. While `_yt` is set:
   - **Readers:** `playerProgress()` returns the YouTube player's state, and
     `hoqMediaNow()` replaces direct `__hoqMediaEl` reads.
   - **Controls:** `hoqSeek()` and `window.__hoqMedia()` go to it. Capture-phase
     listeners on `window` take SoundCloud's play button, seek bar and Space.
   - **Player bar:** the times and play icon come from a CSSOM rule, never DOM
     writes, so no page observer wakes four times a second.
5. **Stay out of its frame.** The host's preload wrapper skips youtube(-nocookie)
   frames.
6. **Songs SoundCloud refuses outright ("manual").** These never reach the player
   bar, so `hoqGoTick` can't see them.
   - **Catching the press:** `attachGoPress` (the page and the new-app frames)
     notes every play-button press.
     - A greyed-out button (`.sc-button-disabled`, title "Unavailable") is taken
       on the spot: `hoqGoManual(path, btn, true)`.
     - A press that opens the Go+ checkout instead comes back through the host:
       `IsGoAd` cancels the load, `GoAdBlocked` calls `window.__hoqGoAd`.
   - **What `_yt.manual` changes:**
     - `hoqYtSolo()` answers `currentNowPlaying()`, `npPublicUrl()` and
       `hoqNowHref()`.
     - `hoqGoPath()` reads the real bar through `hoqBarHref()`, so a song you start
       yourself is still noticed.
     - `html.hoq-yt-solo` lays the song over the bar's song slot.
     - At the end, `hoqGoNextBtn` presses the next play button in the list.
   - **A whole playlist** (`hoqGoSet`, from its own greyed button, found by `hoqPressedSet`):
     its songs go in `_yt.list` and `hoqGoStep` moves through it. That button is a link to
     nowhere, so the press must always be stopped: let through, it reloads the page.
   - **The last press wins:** any other play press drops a look-up still going
     (`_goManualFor`) and stops a manual song at once. The song that was in the bar can be
     started by a button we don't catch, so `hoqGoTick` also ends a manual song when
     SoundCloud's player goes quiet for it and then starts again.
   - **Other song pages** are still told what SoundCloud has on (`hoqFrameTell`) while a
     Go+ song plays, else their button says Pause. That song's own page is told what
     YouTube has on (`hoqFrameTellYt`), and its play, pause and seek messages go to
     YouTube (`hoqFrameWatch`).
7. **Open links outside.** NewWindowRequested sends youtube.com links to the
   default browser, like every site that isn't SoundCloud's (§7).

### Song forecast

`hoqForecast(d)` runs from `themeFrames()` on `/n/upload`; the numbers are in `HOQ_FC`.

- **Where they're from.** SoundCloud publishes nothing on this, so in December 2026 about
  14,000 public songs were picked at random (ids are handed out in order, in steps of 3)
  and read signed out. No names or ids are kept, only the tables. The forecast rests on
  2,010 songs a month old whose artist has followers, with that artist's earlier songs:
  1,596 that couldn't have been pushed, and 414 that were.
- **How it works.** A score (followers, the last 8 songs' plays with the newest counting
  most, months since the last upload, cover) picks the group of songs with a score like
  it, and the panel shows how those really did (`q`: 40 equal steps per group). Songs
  SoundCloud pushed (`push`: paid artist, 1 to 10 minutes, 80+ plays) have their own table.
- **How good it is,** on songs it had never seen: it explains about half of the difference.
  About 60% land in the range we call "half", 7 to 9% above "one in ten". With only
  followers it would explain 14%.
- **What made no clear difference** once earlier songs are counted in: tags, genre,
  description, upload day, title length, remix or feature. A cover: about 1.5 times.
- **Amplify shows in the data:** about half of paid artists' songs of 1 to 10 minutes sit
  at 80 to 180 plays within a day; under 1 minute none do. Those listeners like a song
  about a fifth as often (0.7 likes per 100 plays against 3.5).
- **SoundCloud's own words** on recommendations: songs the same listeners play together,
  likes, follows and reposts, and how a song sounds when it has few listeners yet
  ("Recommendations on SoundCloud", its EU transparency report, June 2024). The repost
  figure (3 to 4% of a channel's followers) is from a 2016 study.
- **It gets old.** Plays per song change over the years: measure again after a year or so.
  Add nothing to the texts that wasn't measured.

---

## 5. Build, release, deploy

### Release rhythm

Constant pushes overwhelm people (every desktop release makes everyone's app
update), so: at most one release a day, in the evening, after the owner's "ship
it". Breakage that is hitting people now can go out on its own. Until then changes
collect on `master` and on the phone beta (below), and get checked on the
permanent test copy (§6).

### Desktop release

1. Bump `<Version>` in `SoundCloudWV2.csproj`.
2. Add an entry at the top of `HOQ_CHANGES` in `preload.js` (the Changes tab) in
   plain words. A new top `id` puts the dot back on the tab for everyone, so give a
   release its own entry rather than adding lines to the last one. Phone-only
   updates get an entry too.
3. Commit and push (authored as **dwindles**). First check incoming commits
   (`git fetch` then `git log HEAD..origin/master`) and scrub any messages that
   shouldn't be in the repo before building on them.
4. `dotnet publish SoundCloudWV2.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o <out>`
5. Check the exe's FileVersion, then `gh release create vX.Y.Z <out>\holdonquietly.exe --notes-file notes.md`.
6. Everyone's app picks it up on its next launch.

### Phone (proxy)

`node tools/build-userscript.js` → copy `dist/holdonquietly.proxy.js` to the server
as `/var/www/hoq/holdonquietly.proxy.js` (keep a dated `.bak` of the old one).
nginx serves it as `/hoq.js` with revalidation, so reloading the page picks it up.
`dist/holdonquietly.user.js` updates through the repo (GitHub raw).

The rest of the phone side on the server:
- `proxy/app/*` → `/var/www/hoq/app/` (manifest + icons, nginx `/__hoq/app/`).
- `proxy/jam.html` → `/var/www/hoq/jam.html` (the jam invite page, nginx `/jam/<CODE>`).
- `proxy/pair-server.js` → `/opt/hoq-pair/pair-server.js`, then `pm2 restart hoq-pair`
  (one-time sign-in links, `POST /__hoq/pair/login` which sets the phone's login
  cookies, the phone → PC now-playing and stats relays). `PORT=13097` runs a test copy.
  The relays match phone and PC by asking SoundCloud's `api-v2/me` whose sign-in
  each holds (`whoIs`). It sends the web app's `client_id` the way soundcloud.com's
  own page does (found in soundcloud.com's scripts, kept 6 h, looked for again when a
  sign-in is refused), then asks once more without it.
  **SoundCloud's newer sign-ins are JWTs** ("ey…", ~860 characters, they last 24 h
  and SoundCloud renews them with an httpOnly `oauth_refresh_token` cookie). Until
  Dec 5 the shape check allowed 256 characters, so every newer sign-in was turned
  away without asking SoundCloud: most PCs got 401 from `/__hoq/np` every 30 s and
  the phone relay and stats only worked for older sign-ins. Now up to 4096. The pm2
  log (`pm2 logs hoq-pair`) says why a sign-in is refused (SoundCloud's answer and
  the sign-in's shape: length, how it starts, a short hash; never the sign-in) and
  how long an accepted JWT lasts.
  **Phone sign-in from the PC** (QR / link) copies `oauth_token` and `sc_session`,
  not the refresh token (SoundCloud hands out a new one on every renewal, so two
  devices sharing it would knock each other out). So the phone **renews from the
  PC** instead: claiming the PC's code sets a renewal key (`hoq_renew`, random 256
  bits, HttpOnly, Secure, path `/__hoq/pair`, kept here only as a SHA-256 hash with
  the account id in `renew-keys.json`, dropped after 45 days unused). Every relay
  ask from a PC (`/np`, `/stats` GET, Authorization header) leaves its sign-in as
  that account's newest (memory only; only from PCs, never from what phones
  report). `POST /__hoq/pair/renew` (same-origin JSON) swaps that in for the
  phone's when it's newer and not about to run out, as the same host-only
  year-long `oauth_token` cookie the pairing sets; `{forget: true}` (the page sends
  it on Sign out) drops the key. Keys are only made from the PC's one-time code, so
  a renewal key reaches no account its phone wasn't signed into. Phones signed in
  before Dec 5 need one more scan. Test: `scratchpad/release/renew-test.js`
  (server), `scratchpad/design/renew-page-test.js` (the phone block).
  **The phone remote** (same service): `POST /__hoq/pc` (PC, OAuth header: its
  state, `{off: true}` when switched off), `GET /__hoq/pc?v=` (phone, cookie: the
  PC's state, long-poll 25 s; `pc: null` 3 min after the PC's last report),
  `POST /__hoq/pc/cmd {c}` (phone: `playpause|play|pause|next|prev|volup|voldown|
  vol:N|seek:N`, 15 per 5 s), `GET /__hoq/pc/cmd?n=` (PC: commands after n, long-poll;
  a command waits 15 s at most, and a PC that's just started gets none of the old
  ones). nginx needs its `location ^~ /__hoq/pc` block. `HOQ_PAIR_TEST=1` with
  another `PORT` makes any sign-in one pretend account without asking SoundCloud
  (local tests only).
- `proxy/hoq-proxy.conf` → nginx (`nginx -t` before `systemctl reload nginx`, and keep
  the old file). Diff it against the live one first: the server's copy is the truth.
  It includes `/etc/nginx/snippets/hoq-beta.conf`, which exists on the server only
  (Phone beta, below).

### Phone beta

A phone with the beta turned on gets `/hoq.js` from
`/var/www/hoq/holdonquietly.proxy.beta.js`; every other phone gets the normal file.
It's how a change gets tried on the owner's iPhone before "ship it": a beta upload
reaches only phones with the code.

- **Turning it on:** Settings → Home Screen app → Phone beta → Turn on, then the
  code. It works inside the Home Screen app, which can't open links. In a browser,
  opening `https://sc.holdonquietly.com/__hoq/beta/<code>` does the same. Turn off,
  or `/__hoq/beta/off`, goes back.
- **How:** `/__hoq/beta/<code>` sets the `hoq_beta` cookie (a year). nginx picks the
  file for `/hoq.js` by that cookie, and falls back to the normal file when there's
  no beta file. A wrong code is a 404 and sets nothing.
- **The code** is the beta's only secret, so it's never in the repo: it's in
  `/etc/nginx/snippets/hoq-beta.conf` on the server (`proxy/hoq-beta.conf.example`
  shows the shape). Changing it there turns the beta off on every phone.
- **Upload a beta build:** build, then put a marker line in front, which the page
  reads to say it's on the beta and from when:

  ```bash
  WHEN="$(date '+%b %-d, %-I:%M %p')"
  { printf '/* holdonquietly phone beta: %s */\nwindow.__hoqChannel = "beta"; window.__hoqBetaBuilt = "%s";\n' "$(git rev-parse --short HEAD)" "$WHEN"; cat dist/holdonquietly.proxy.js; } > beta.js
  ```

  Upload it to `/tmp`, `node --check` it there, then
  `install -m 644 <it> /var/www/hoq/holdonquietly.proxy.beta.js`. To check:
  `curl -H "Cookie: hoq_beta=<code>" https://sc.holdonquietly.com/hoq.js | sha256sum`.
- **Everyone back to normal:** delete the beta file, or upload the normal build as
  the beta. Do that after each release, so the beta isn't left behind the normal one.

### Friends server

pm2 `hoq-friends` runs `/opt/hoq/server.js` (DEPLOY.md is out of date on the name).
Back up the old file as `server.js.bak-<date>`, check the new one with
`node --check` (it must end in `.js`: Node won't check another extension), put it
in place, `pm2 restart hoq-friends --update-env`, `pm2 save`, then
`curl http://127.0.0.1:8790/health`. Its feed lives in `/opt/hoq/feed.json`.
From Windows use `C:\Windows\System32\OpenSSH\ssh.exe` / `scp.exe` with
`-i ~/.ssh/root_155_138_222_253_ballerina -p 2222`, and send multi-line commands
as a script file (PowerShell mangles quotes on the way to ssh).

### Server alarms

`proxy/alarms.js` → `/opt/hoq-alarms/alarms.js`, pm2 `hoq-alarms` (`pm2 start
/opt/hoq-alarms/alarms.js --name hoq-alarms`, `pm2 save`). Hourly: pm2 apps online
and not restarting in a loop; the last hour of the nginx access log (the phone
relay refusing over half of 30+ asks, 10+ 5xx on `/__hoq/`); the friends list, a
throwaway jam, the relay (a made-up sign-in must get 401) and `/hoq.js` from
outside; the certificates (14 days) and the disk (90%). It posts to the Discord
webhook in `/opt/hoq-alarms/webhook.txt` (one line, chmod 600; the user makes one
for it) when a problem starts and when it's fine again, and logs everything else.
Counts only, no addresses. `node alarms.js --once` prints one look and posts
nothing (run that way from Windows: `ssh … 'cd /tmp && node - --once' < proxy/alarms.js`).
On Dec 5 that dry run flagged the relay: 235 of 378 asks refused in the hour.

---

## 6. Testing

- **Windows things without clicking Windows:** a test copy takes `sys:test:lock`, `sleep`,
  `state` (progress, tray text, taskbar menu into the log), `menu` (menu.png in its data)
  and `calm` (forget the crashes) from the page. It has its own app id, Run key and
  media entry (`holdonquietly.desktop.test`).
- **The permanent test copy** (`tools/test-copy.js`): a dev build of the working
  tree in `%LOCALAPPDATA%\SoundCloudApp-test\app`, with its own data in `...\data`,
  signed in to SoundCloud once by the owner, so signed-in pages can be checked.
  - `node tools/test-copy.js build`, then `start`: CDP on 127.0.0.1:9241, muted,
    and it opens without taking focus (`HOQ_NOACTIVATE=1`). `stop` and `status`
    do what they say.
  - Drive it with `CDP_PORT=9241 node tools/cdp.js -e "…"` (or `shot.js`).
  - It's signed in as the owner: only look and play there. Never like, follow,
    repost, comment or post.
  - The Start-menu shortcut **holdonquietly (test)** opens it without CDP. That
    copy is the owner's: `build` and `stop` won't close it, so ask them to quit
    it (tray icon → Quit). Opened this way it's in Friends listening as its own
    SoundCloud account (`HOQ_LISTED=1` in `testcopy.env`); a script's start isn't.
  - A shortcut can't set environment variables, so `testcopy.env` beside the exe
    carries `HOQ_DATADIR`. Only a dev build reads it (`holdonquietly.dll` beside
    the exe; a release is one single-file exe).
  - A test copy's window and tray icon say "holdonquietly (test)". A dev build
    never updates itself.
- **Test copy:** build to a separate folder and start it with
  `HOQ_DATADIR=<folder>` (its own data, settings and logins) and
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223 --mute-audio`.
  A test copy is silent toward the outside world: no Discord status, no friends
  list, no phone relay, no Last.fm, and it leaves the shared Discord webhook in the
  registry alone. It logs to `<folder>\scwv2.log`; the real app logs to `%TEMP%\scwv2.log`.
- **Friends, feed and jams on a test copy:** run a local friends server
  (`PORT=18790 node proxy/friends-server.js`) and start the copy with
  `HOQ_BACKEND=http://127.0.0.1:18790` too. Two copies (own `HOQ_DATADIR` and
  debug port each) make a host and a guest. Invites go between two such copies
  (the guest has to be "playing" for its presence, and its invite key, to post).
  A jam link to a running copy: start the same exe again with its `HOQ_DATADIR` and
  `holdonquietly://jam/<CODE>` as the argument; it hands the link over and quits.
- **Move a test copy off-screen the moment it opens** (`offscreen.ps1` in
  hoq-soundcloud-checks, started before the copy), not after a fixed wait: it opens on the desktop, signed in, and
  a click meant for something else lands on it.
- **The phone relay and remote on a test copy:** `PORT=13097 HOQ_PAIR_TEST=1 node
  proxy/pair-server.js`, and `HOQ_PROXY=http://127.0.0.1:13097` for the copy (only a
  127.0.0.1 address is taken). Act as the phone with curl and any
  `Cookie: oauth_token=x`. `HOQ_BACKEND` / `HOQ_PROXY` go in the copy's
  `testcopy.env` *after* `test-copy.js build` (the build writes that file afresh, and
  `start` doesn't pass your shell's variables on).
- **Friends' likes signed out:** `localStorage.hoqFlAs = "https://soundcloud.com/<someone>"`
  shows that profile's follows' likes instead of yours (SoundCloud's API answers
  those without a sign-in). The Library tab itself needs a signed-in copy, or a
  stand-in `.l-collection` with the real nav markup.
- **Logged-out copies can't play audio**: not even a real click on SoundCloud's own
  play button starts anything. To test playback logic (a jam's follow, pause and
  queue), put a stand-in player first in `<body>`: a `.playbackSoundBadge__titleLink`,
  a `.playControls__play` (class `playing` and title "Pause current" / "Play
  current") and the two `.playbackTimeline__*` times. The app reads the first match.
- **Go+ from YouTube on a test copy:** the same stand-in, with its title link on a
  Go+ track (e.g. `/szababy2/snooze-1`) and the button set to playing. YouTube's
  player really plays (muted by `--mute-audio`) once the page has had a click (CDP
  `Runtime.evaluate` with `userGesture`). `window.__hoqYtInfo()` shows the matches
  and the player's state.
- **Live app inspection:** start the real app with `--remote-debugging-port=9222`,
  then `node tools/cdp.js -e "<js>"` / `node tools/shot.js out.png`.
- **Phone layout:** `node tools/build-userscript.js`, then `node tools/phone-preview.js`
  (headless Chrome at 390x844 with an iPhone user agent, its own profile in the temp
  folder). It serves `dist/holdonquietly.proxy.js` in place of the live `/hoq.js`
  (`/mode?m=live` for the live one), so nothing is uploaded. Drive it over HTTP:
  `/nav?u=<url>`, `/shot?f=<name>` (PNGs next to its profile), `/tap?x=&y=`,
  `/size?w=&h=`, `POST /eval`, `/logs`. Signed out it can't play; to test signed
  in, start it once headed (`--headed`) and sign it in with a link from the
  app's Settings → Phone yourself, then run it headless on the same profile.
- **Sign-in by hand:** `HOQ_ACCOUNTS_NO_BROWSER=1` logs the holdonquietly.com sign-in
  link instead of opening a browser, so a test can call the loopback callback itself.
- **Saved pages:** copy a frame's outerHTML from DevTools and render it in headless
  Edge with the current CSS injected (useful for signed-in-only pages).
- Logged out, SoundCloud shows sign-in walls after a few plays and never shows the
  new Home. A synthetic `.click()` doesn't count as a real tap for starting audio.

---

## 7. Traps (each one cost a bug)

- **An animation loop has to rest when nothing plays.** The player-bar waveform
  (`startPlayerViz`) ran 60 times a second while paused, each frame measuring the
  layout and searching the page: most of the app's idle CPU, and a 0.7 s freeze
  now and then. It now draws a few times a second while paused and settled, and
  looks its elements up every couple of seconds. Profile idle pages over CDP
  (`Profiler.start`, self time per function) before adding another loop.
- **A CSS animation costs CPU even when nobody can see it.** The ambient glow layers
  (switched off, but only see-through) and a volume glow that an `!important` filter
  overrode kept the whole page restyling at the monitor's full rate. Pause or hide what's
  switched off, and check `document.getAnimations()` on an idle page: it should be empty.
- **SoundCloud never frees a played song's player** while the song is in the queue: its
  audio (up to 100 MB) and a once-a-second timer stay until a restart. After a night the
  page was at 2 GB and ran out of memory. `hoqFreeOldSongs` calls SoundCloud's own
  `disposePlayer()` on songs that are over (the last two, songs coming up, and the 8
  newest left part-way are kept).
- **A copy-protected song (most label music) needs a key, and SoundCloud waits for it
  for ever.** Its player retries a failed licence request but sets no time limit, so one
  that hangs leaves the song at 0:00 "playing", and every protected song after it (the
  audio element stays locked until that request ends). `preload.js` caps requests to
  `license.media-streaming.*` at 10 s, and the player's own retry does the rest.
  `hoqStuckTick` is the net under it: 20 s with nothing moving or arriving = a new
  player, 20 s more = the next song, 3 skips in a row = stay and try once a minute.
  The app's log says `playback: stuck song, …`. To test, hold those requests over CDP
  (`Fetch.enable`).
- **The app used to vanish at startup, with nothing in its log** when the last run's
  browser was still there and had been started with other arguments (0x8007139F; an update
  that changes `MediaArgs` does that). `StartBrowser` tries for 20 s, then `StartFailed`
  says why. To test: a second copy on the same `HOQ_DATADIR` with other
  `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` and `--restarted=1999999996`.
- **An error nobody catches closes a WPF app.** `CatchErrors` logs it and carries on, five
  a minute at most. Look for `error, not caught` in the log (a test copy: send `errtest`).
- **SoundCloud asks signed-out visitors to sign in before a song plays** (Dec 23), so a
  signed-out headless browser can check pages and layout, not playback.
- **Reading pixels back from a canvas waits for the graphics card.** The cover's colours
  froze the page 0.3 s at every new song, 2 s at worst. A canvas that's read needs
  `getContext('2d', { willReadFrequently: true })`.
- **Skipping fast leaves songs behind.** `hoqFreeOldSongs` runs every 5 s, so it has to be
  told of each song by the player's `change:currentSound`; by looking alone it missed
  every song skipped in between, and their audio stayed (48 of 50).
- **The servers get messages from anyone.** `String(v)` and `+v` throw on
  `{"toString":1,"valueOf":1}`, and `null` is valid JSON. An error nobody catches in a
  request ends the whole server, with the jams and sign-ins it holds in memory. Both
  servers catch it around every message body; keep new routes inside `readBody`.
- **Whatever our `connect` hook reroutes, `disconnect` has to undo.** SoundCloud unplugs a
  finished song from the destination, but the hook had plugged it into our EQ, so that threw inside
  its `_kill()`. It took it for a broken player and filed an `IMPLEMENTATION_ERROR` with a
  copy of its log, audio chunks written out as text included: up to 5 MB for every song, never
  freed, and since v1.6.55 (which shuts old players itself) for every song played.
  `node after.js` in hoq-soundcloud-checks counts failed disconnects and memory over 16 songs.
- **A song page you've been on before can be wrong about what's playing** (SoundCloud's
  bug, with or without us). It comes back as you left it: "Pause" that does nothing, or Play that
  resumes the other song. `hoqFrameTell` repeats SoundCloud's own two messages to it
  (`set-current-track`, `sync-playback-state`) whenever a song page comes up, and
  `hoqPfAutoPlay` checks that the song came on and presses again if not, 3 times at most.
- **SoundCloud's 5-second wait:** after Play on a song page, the next song page often opens
  only after 5 s. It does that without our script too.
- **A single-file exe loads some of its own files late.** They're unpacked in the temp
  folder; if Windows cleans that up while the app runs, closing it crashes
  (`vcruntime140_cor3.dll`). `HoldNativeFiles` loads them at the start, which locks them.
- **Data from a poll can arrive before the view exists.** `__hoqFriends` keeps the
  last list (and when it came) even with no Social tab yet, and the tab draws it
  when it's built; the phone polls once a minute, so it used to stay empty.
- **Never put "upsell" in a class name of ours.** BASE_CSS hides
  `[class*="upsell"]` everywhere (SoundCloud's ads); the Insights teaser class
  (`hoq-proteaser`) vanished until it was renamed.
- **Listening stats are the only copy without a holdonquietly account.** Nothing
  may write `hoqStats` except the counter (`hoqStatsWrite`), the two-click Reset and
  the cloud push (which writes back what it read). An unreadable tally is moved to
  `hoqStatsUnreadable`, never overwritten; a full storage trims the least-played
  names. Every key we keep starts with `hoq` so "Fix blocked" leaves it alone.

- **On the PC the page code starts before `<html>` exists.** preload.js is added
  at document creation, so `document.documentElement` (and `body`) is null while
  its top level runs; a top-level `classList.add` throws, and in a `try` it fails
  silently (the Changes dot never showed on the PC). Do DOM work from `boot()` or
  wait for the element. The phone loads the same code from a script tag, after
  `<html>` exists, so a phone test won't catch it.
- **Never set the audio element's `currentTime` directly.** Signed-in playback is
  SoundCloud's own chunked stream, and an outside seek leaves it buffering forever.
  Seek with `hoqSeek()`, which presses SoundCloud's progress bar at the right spot.
  Even that stalls if fired the instant a song starts.
- **Lazy lists load everything** if the list's bottom is always on screen (a
  sideways shelf). That froze the app once.
- **`backdrop-filter` on a parent** blocks blur inside it. The player bar's blur
  lives on a layer behind it so the queue can be acrylic.
- **Queue rows** sit in `.queue__itemWrapper`, which SoundCloud paints solid.
- **Custom waveform:** only copy SoundCloud's waveform once `.waveform` has `.loaded`.
  Before that it's a flat placeholder.
- **Window-edge resize handler** eats synthetic mousedowns at (0,0). Give test
  events real coordinates.
- **Phone: the hidden player bar still has to be laid out.** `hoqSeek()` presses
  SoundCloud's timeline, and squeezed to 0px wide every seek (and every lock-screen
  seek) landed on 0:00. `tools/mobile.css` keeps it at least 100px wide.
- **Phone: `.playControls__inner` has a (do-nothing) transform**, which makes it the
  box `position: fixed` is measured from. The queue sheet came out 12px tall
  inside the bar until the transform is dropped while the queue is open.
- **Phone: an iframe ignores top + bottom** and falls back to 150px tall. The newer
  app's track-page frame gets an explicit `100dvh` height minus the bars.
- **Phone: `recolorOrange()` repaints anything SoundCloud-orange inline**, our own
  accent-coloured elements included, and the inline colour sticks (a tab stayed
  lit, a heart stayed filled). The phone UI's elements are on its skip list.
- **Phone: inputs under 16px make iOS zoom the page** when you tap them.
- **Phone: the Social/Settings page is built the first time it opens**, which can
  be minutes after load. Anything the shim changes in it has to keep looking (the
  desktop-only sections reappeared when the page opened late).
- **A `display:` rule beats the `hidden` attribute.** An element styled
  `display: flex` stays on screen with `hidden` set; give it a
  `[hidden] { display: none }` rule (the Feed composer showed an empty box).
- **Feed posts carry links from strangers.** Opening one in the app window could
  show a look-alike sign-in page with no address bar: only SoundCloud links open
  in the app, the rest go to the browser, and the server keeps SoundCloud links only.
- **The updater swaps into the running exe's own name.** A browser saves a second
  download as `holdonquietly (1).exe`; a fixed name updated a file nobody launched.
- **Safari keeps a cookie set from script for 7 days at most**, Home Screen web
  apps included, which signed phones out every week. The phone's login is set by
  the server (`POST /__hoq/pair/login`, a Set-Cookie on the site's own address),
  and a phone renews it about once a day. Never set a login with `document.cookie`.
- **Effect switches are stored as `scFx_<name>`** (`effectOn()`). The shim turned
  the mouse-only ones off on touch screens under the wrong names for years.
- **iOS has no BarcodeDetector** (switched off in Safari). The scanner decodes with
  jsQR; on a page with an AMD `define()` it would register there instead of on
  `window`, so the loader hides `define` while it loads.
- **The proxy hides SoundCloud's frame headers** (they'd block our own `/n/`
  frames), so it sends its own `frame-ancestors 'self'`: without one, any site
  could frame the signed-in proxy.
- **Frames inherit our classes**, including `sc-coverbg`. Any `body::before` effect
  draws twice unless it's turned off under `html.hoq-webi`.
- **Hashed class names** (`mui-xxxx`) change every SoundCloud deploy. Target `Mui*`
  classes, `aria-label`s and image `sizes` instead.
- **Header username:** SoundCloud's new header shows only the avatar. The name is
  read from the avatar's label.
- **Transitions** make `getComputedStyle` return the old value right after a change.
- **Installing over the running app** (`Stop-Process holdonquietly`) also kills any
  test copy.
- **The install folder's name is a hidden left-to-right mark.** PowerShell file
  cmdlets trim it, so use .NET calls with a `\\?\` path.
- **Permission grants stick.** WebView2 saves what the host allows in the profile,
  and other sites used to open in the main window. Only soundcloud.com gets the
  microphone (to unlock device names); mic grants older builds gave other sites are
  reset at startup.
- **The host can't reach the page at startup.** WebView2 begins on a blank document,
  so anything sent right after `Navigate` is lost. The page asks instead
  (`update:status` for the update toasts).
- **Never clear localStorage.** The stats and every setting live only there. "Fix
  blocked" clears cookies and caches, and the page drops just SoundCloud's own keys.
- **Mutation-driven work must ignore our own UI** (and the player's clock). A button
  rewriting itself every second kept the full-page clutter scan running all session.
- **SoundCloud's service worker takes over the page** about 10 s after load, and from
  then on requests come from it. A `WebResourceRequested` filter has to include the
  worker source kinds, or the ad blocking quietly stops ~10 s after every launch.
- **Guard every localStorage read that runs while preload loads.** On a sandboxed page
  it throws, and one throw stops the whole file: no titlebar on a frameless window.
- **A `catch { }` around P/Invoke hides a missing export forever.** The Start Menu
  shortcut called `InitPropVariantFromString`, an inline header helper rather than a
  propsys.dll export, so no shortcut was ever saved, and nothing said so.
- **Some sites refuse .NET's HTTPS client by its handshake.** Genius answers 403
  to `HttpClient` whatever the headers, and 200 to the browser. `BrowserGet` in
  Program.cs fetches through the WebView itself (`Network.loadNetworkResource`).
- **Build panel parts against the panel, not the page.** The Social panel is
  filled in before it's attached, so `document.querySelector` finds nothing then:
  the Jam card stayed empty until it rendered into the panel it was given.
- **Never hide SoundCloud's own result lists.** A hidden lazy list counts as
  scrolled to the bottom and loads page after page. Add above them instead.
- **YouTube's search answers a WebView fetch with "No results found".** The same
  URL through `BrowserGet` comes back empty (a `backgroundPromoRenderer`), filters
  or not. The host fetches it with its own `HttpClient`, which YouTube doesn't turn
  away. Genius is the other way round.
- **YouTube's embedded player has to be told someone is listening, after it says
  so.** It posts `readyToListen` first. A `listening` sent before that is lost, and
  taking `readyToListen` as the answer left the player silent forever.
- **The preload runs in every frame, including other sites' players.** Anything
  embedded gets the audio hooks and the theme unless the wrapper in Program.cs
  skips its host, as it does for youtube(-nocookie).com.
- **Read play state through `playerProgress()` / `hoqMediaNow()`.** Reading
  `__hoqMediaEl` directly reads SoundCloud's paused preview while YouTube plays a
  Go+ song.
- **A Go+ song you can't play never reaches the player.** SoundCloud gives no 30-s
  preview to start from: the play button is greyed out, or opens its checkout. Any
  feature that waits for the player bar never sees it, so catch the press instead.
  A signed-out test copy shows the greyed-out case. It won't load songs into the
  bar after a while either, so test the "you started another song" side with the
  stand-in bar.
- **An empty player-bar link isn't a new song.** SoundCloud redraws the bar, and
  one tick without a link stopped the YouTube song mid-play and brought a closed
  card back. Only a bar that stays empty for 5 s counts.
- **Logged-out test copies get sent to checkout.soundcloud.com/go** when a
  major-label song is opened, and then the test runs against that page. Use free
  uploads in tests (policy `ALLOW`), and start from the full
  `https://soundcloud.com/...` URL.
- **A new window can open blank and be sent on after.** SoundCloud's "Continue with
  Google" calls `window.open('about:blank')` from its sign-in frame and only then
  points that window at Google. NewWindowRequested loaded anything that wasn't a
  sign-in address in the main window, so the blank page replaced SoundCloud and
  Google never opened. Now a blank window from a sign-in frame
  (`OriginalSourceFrameInfo`) is a sign-in window. A blank one from anywhere else
  gets a window too, and the first page it goes to decides: a sign-in page
  (`IsSignInUrl`) stays in it, anything else goes where a plain link goes.
- **Where a new window goes** (NewWindowRequested): a sign-in gets its own window, a
  SoundCloud page loads in the main window, any other site opens in the default
  browser (`IsOutside`, `OpenInBrowser`; a test copy only logs `browser: would
  open …`). Until Dec 6 other sites loaded in the main window, which took
  SoundCloud's place and stopped the song. facebook.com is both a sign-in and a
  place artists link to: only its sign-in paths count (`/dialog/oauth`, `/login`).
- **A clean colour audit isn't a look at the page.** It flags orange, light boxes
  and dark text, and passed a black slab over the cover background, text off the
  screen, a dialog inside a dialog and a button of ours on top of SoundCloud's.
  After a sweep, look at the screenshots, with the cover background on.
- **Frames from another address have our CSS but not your colour** (their storage is
  their own, so they'd be orange): the sign-in box (`secure.soundcloud.com`, class
  `hoq-auth`) and Settings → Security (`mobi.soundcloud.com`, `hoq-mobi`). They ask the
  page (`hoqAccentPlease`) and get three colours back, nothing else; both sides check
  the origin, and the colours have to look like colours. A new frame needs its address
  in both checks and a class in `boot()`.
- **Pages with nothing of SoundCloud's app on them** are dressed apart: the browser's
  "can't reach this page" (`hoqErrorPage`) and SoundCloud's "Yikes" (`#maintenance`).
- **See-through letters and `text-shadow`:** accent names are a gradient showing through
  transparent letters, and a shadow paints on top of that, a smudge. Turn it off on the
  element and on everything inside it.
- **SoundCloud's dark surfaces are opaque** (#121212, #303030). On the cover
  background they're slabs: give a surface a tint, and a fade a `mask-image`.
- **`html.hoq-anon .modal` hides every dialog** on the signed-out phone site (it's
  there for SoundCloud's sign-in prompts). Share has its own exception.
- **Closing a WPF window doesn't end the WebView2 in it.** Every sign-in window
  left its page running, hidden, until the app quit; `popup.Closed` disposes it.
- **A see-through full-size `.MuiModal-root` is a dialog's frame, not a page.** That's how
  `tagFullPage` tells them apart, so making SoundCloud's page background see-through
  (`html.hoq-studio`) hides the Upload page from it, and our bars show through. Upload
  has its own exception there.
- **The Upload page's file box is in `<body>`,** outside the page you see. Look for the
  microphone bar (`.MuiAccordion-root`) to find your place.

---

## 8. Open items

- **Jam, Best match, Lyrics and Go+ from YouTube are desktop only.** The phone
  builds have no host app for the jam server, Genius or YouTube's search, and
  SoundCloud's API doesn't answer the proxy's origin for the search.
- **Pick up where you left off** is switched off: jumping back the moment a song
  starts stalled playback on signed-in accounts. The position is still saved.
- **holdonquietlySC bot** (`proxy/holdonquietlysc-bot.js`, pm2 `holdonquietlysc-bot`,
  `/opt/holdonquietlysc-bot/bot.js`): `/listening`, `/np`, `/jams`, `/feed` and `/app`
  in the Discord server, from what the friends server already shows every app. It
  shows offline while it has no token (`DISCORD_TOKEN` in `.env` next to it, chmod
  600; `pm2 logs holdonquietlysc-bot` says so). Rich Presence only uses the app ID
  and never needed the bot. The website's bot, called holdonquietly, is a different one.
- **Go+ tracks** play in full on SoundCloud only with a Go+ subscription. The app
  doesn't get around that: it plays the song's YouTube upload in YouTube's own
  player instead (§3). YouTube's rules keep that player on screen (at least
  200×200, no hidden background player), so it's a card, not invisible. SoundCloud's
  Go+ checkout never loads in the app (`IsGoAd`), so subscribing to Go+ has to happen
  in a browser. Like a
  browser tab, it keeps playing if you minimize the app or switch to the compact
  player.
