# TamperMonkeyScripts

| Item | Description |
|------|-------------|
| [jav-scene-triage.js](jav-scene-triage.js) | **JAV Scene Triage**, a Tampermonkey script: finds scene descriptions (from sukebei, filehostcrawler's Rapidgator files and listing sites), remembers seen scenes across sites, opens all unseen scenes, keeps a wanted list, a not-interested list (both sent to filehostcrawler) and a list of the Rapidgator folders seen, and can show VR scenes only. |
| [startup-pinned-tab/](startup-pinned-tab/) | Small Chrome extension: on browser start, switches to the first pinned tab and closes the blank New Tab page. |

## What the script does

**JAV Scene Triage** (`jav-scene-triage.js`) helps you go through the torrent listings on sukebei and
the scene listing sites, without looking at the same scene twice.

### Find the description of a scene (sukebei)

- On sukebei/nyaa, an **ℹ** link is added before every scene code (e.g. `MDVR-451`).
- Clicking it probes a list of sites in priority order (jvrlibrary, javdatabase, r18.dev,
  maxjav) and opens the first one that has the scene. If none has it, the link turns into
  **ℹ✗** (and a Google search of the code opens instead).
- The torrent/magnet links of the sukebei row are remembered, so they show up in a box
  at the top left of the scene's page: **⬇ Torrent**, **🧲 Magnet**, link back to the
  sukebei page, and **➕ qBittorrent** to send it straight to qBittorrent.

### Find the description of a scene (Rapidgator files, filehostcrawler)

- On the **Files** tab of the [filehostcrawler](https://github.com/Zalunda/FileHostCrawler) web UI, an **ℹ** link is added
  before every scene code (in both views: one row per file, or *one row per scene*). It works like on sukebei: it
  opens the first lookup site that has the scene (Google if none has it).
- Before the lookup, the script asks filehostcrawler for **every Rapidgator file of that scene** (with the tab's
  *Videos* / *All files* choice, files marked *not working* left out) and remembers their links. On the scene's
  description page (jvrlibrary, javdatabase, r18.dev, maxjav), the box then has **📋 Copy N links**, ready for
  JDownloader's LinkGrabber. Copying them is a decision, like **➕ qBittorrent**: the scene becomes seen, leaves the
  wanted list, and the tab closes. (A scene also found on sukebei keeps its torrent buttons too.)
- Scene pages also **ask filehostcrawler directly**, however you got there (sukebei, 3xplanet, javlibrary, maxjav…):
  when it has videos of the scene (files marked *not working* left out), the box gets **📋 Copy N links** the same
  way, and "★ I want" is not offered (there is something to download). On javdatabase and r18.dev, a box is shown
  just for that. The address is saved by itself the first time you open the filehostcrawler page; change it or
  turn this off (empty) in ⚙ (**filehostcrawler address**).
  The box says *Asking filehostcrawler…* while it waits. Each request reads every file the server knows (about
  2 s), one at a time, so 20 tabs opened at once take a while; *no answer* means the server could not be reached.
  The first time, Tampermonkey asks to allow the request to that address: choose **Always allow**.
- The toolbar sits in the Files tab, next to *Copy links*. **Open all unchecked** looks up the unchecked scenes of
  the rows shown. **Open next 20** goes through the whole search (your search fields, filters and sort, one row per
  scene, from the top) and opens the next 20 unchecked scenes that have a description page: seen scenes are skipped
  without any request, so no page needs to be remembered. **Hide checked rows** hides seen and not-found scenes.
- Wanted scenes get an orange **★ wanted** badge and are never greyed out or hidden (they are not opened by the two
  buttons: use their ℹ).
- **Sync with filehostcrawler**: when its page opens, and again at every change made in any tab while it is open, the
  script sends it the **wanted** list (codes and links; the server turns the codes into the same regex as *Copy as
  regex*), the **seen**, **not-interested** and **not-found** lists and your own VR / not VR studios. Its Files tab then has
  *wanted only*, *hide checked* (the default: every scene the script would grey out, except the wanted ones, is left out
  by the server, so pages stay full) and *VR only* filters: with *wanted only* and *one row per scene*, *Copy links*
  copies every file of the wanted scenes shown. In return, the script gets filehostcrawler's list of VR studios (for **VR only**, below).
- The script runs on any address on port **8765** (filehostcrawler's default) whose page is filehostcrawler. On
  another port, add it in Tampermonkey: the script's **Settings** tab, **User includes**, e.g. `http://*:9000/*`.

### Remember scenes already seen, across all sites

- Each scene has one shared "seen" state (`VRKM-01941` and `vrkm-1941` are the same scene),
  stored by Tampermonkey and used on every site listed above.
- A scene becomes seen when you make a decision on its page: **➕ qBittorrent**,
  **★ I want**, or **✖ Not interested**. Each of these also closes the tab.
- Seen scenes are shown as **ℹ✓** / "✓ seen" and greyed out. The **Hide seen** button in the
  toolbar hides them completely (setting is remembered per site).
- The ⚙ form can export/import the seen list as a text file (to back it up or share it
  between browsers) and set code prefixes to ignore.

### Open all unseen scenes from a page

- The toolbar on each listing page has **Open all unchecked**: it opens, in background
  tabs next to the current one, every scene on the page that isn't seen yet.
- **Open next 20** opens the next 20 unseen scenes: first the ones on this page, then it
  follows the next pages (`/page/2/` on the listing sites, `?p=2` on sukebei) until it has 20 (or runs out of pages).
  On sukebei only scenes that have a description page count toward the 20. The number is set in ⚙
  (**Scenes for "Open next"**, default 20, 0 hides the button).
  The script remembers, per listing (or per sukebei search), the last page it picked a scene from. Next time you click it
  from page 1, it restarts 1 page before that (`RESUME_BACK_PAGES`) instead of re-reading all the earlier pages. If you
  cleared your seen list, use the Tampermonkey menu command **Forget "Open next" remembered pages**.
- The toolbar is at the top left by default; choose top/bottom and left/right in ⚙ (**Toolbar position**).
- On sukebei it first looks each scene up (3 at a time) and opens the page found.
  On the listing sites (3xplanet, jav-angel, maxjav, myjavbay) it opens the scene pages directly.
- Tabs are opened alphabetically by code (can be changed to page order in ⚙). Then go
  through the tabs one by one, deciding on each; this is what feeds the seen list.
  When you close the last of them, the browser goes back to the listing page they were opened from.

### Keep a list of wanted scenes

- On 3xplanet, jav-angel and maxjav scene pages, **★ I want** adds the page to the wanted list. It is only shown when the script found no torrent/magnet link for the scene (otherwise you have **➕ qBittorrent** or **⬇ Torrent** / **🧲 Magnet** instead).
- The **★ Wanted (n)** toolbar button shows the list (shared by every site). Each entry can be
  removed, and **Open all** opens them all in tabs.
- On listing pages, wanted scenes get an orange **★ wanted** badge instead of the grey "✓ seen" one, and they are never greyed out or hidden by **Hide seen**.
- **✖ Not interested** on a wanted scene removes it from the list.

### Not-interested list

- **✖ Not interested** on a scene page also puts the scene on a not-interested list (a later **★ I want** or a
  download takes it off). It is sent to filehostcrawler with the wanted list. Scenes rejected with versions before
  1.2 are only "seen": they are not on it.

### VR only

- The **VR only** toolbar button (or ⚙, **VR**) turns it on or off (the page reloads). When it is on, scenes of
  studios that are not VR count like seen ones: greyed out with a "not VR" badge, hidden by **Hide seen** /
  **Hide checked rows**, and skipped by **Open all** and **Open next** (on sukebei, listing sites and filehostcrawler).
- Which studios are VR: first your own lists (⚙, **VR studios** / **Not VR studios**), then filehostcrawler's list,
  made from the VR categories of your r18.dev database (*Import release dates* in its Settings tab). A studio with both
  kinds of titles there (SSR, PDS…) is decided title by title. `3DSVR` and `DSVR` are the same studio.
  The script asks filehostcrawler for the list when its page opens, and at most once a day from other pages.
- A studio in none of the lists stays visible, with a small **STUDIO VR? yes / no** chooser next to the scene:
  your answer goes to your own lists and applies at once to every scene of that studio, in every tab.
- Without a list from filehostcrawler, codes with "VR" in them count as VR and every other studio is unknown.

### Keep a list of Rapidgator folders

- On scene pages, the script already looks for download links (the page itself and, on javlibrary, all the
  comments). Every Rapidgator **folder** link it finds there also goes to a list (nothing is sent anywhere).
- The **📁 Folders (n)** toolbar button shows it, newest first, with the site where each was seen. **Copy** copies
  the folders listed, one line per folder (link, date, page), to paste wherever you need them. **✖** removes one (e.g. a folder you already watch), **Clear** empties the
  list; a removed folder is never added again, but it is still remembered: **Copy all known** copies the folders
  listed and the removed ones.
- Everything is kept by Tampermonkey (all tabs and sites share it, it survives restarts).

### Search recent VR scenes (javlibrary)

- On javlibrary's search page (`/en/search.php`), the **VR, last 15 days** button fills the Combination Search
  (Genre = VR, Release Date from/to) and clicks **Submit**. The site then opens the result page by itself.
- The date filter only has year and month, so it searches from the month of 15 days ago to the current month:
  one month (from the 16th onward) or two months (from the 1st to the 15th). Hover over the button to see the months.
- The toolbar on the other javlibrary pages has the same **VR, last 15 days** button: it opens the search page and
  runs the search by itself. To do the same from elsewhere, bookmark `https://www.javlibrary.com/en/search.php#vr-recent`.
- You need to be logged in to javlibrary, and the site refuses a new search made too soon after the last one.
- The number of days and the genre id are `JAVLIB_RECENT_DAYS` / `JAVLIB_RECENT_GENRE` at the top of the script.

### qBittorrent

Click ⚙ and enter the qBittorrent Web UI address, login and share-ratio limit.
On myjavbay, scene pages get **➕ qBittorrent** using the magnet link found on the page.

## Setup: a dedicated Chrome profile

It is safer to run these in a **separate Chrome profile** instead of your main one.
Tampermonkey (and any unpacked extension in developer mode) can read and modify
**every site** you visit. A separate profile acts as a different container:
its cookies, logins, history and other extensions are isolated from your main
browsing (email, banking, etc.), so a bad script or extension can't see them.

### 1. Create the profile

1. In Chrome, click your profile icon (top right, next to the menu `⋮`).
2. Click **Add Chrome profile** (or **Add** under "Other profiles").
3. Choose **Continue without an account** (keeps it fully separate; no sync).
4. Give it a name (e.g. `Scripts`) and a color, then click **Done**.
5. A new Chrome window opens using that profile. Use this window for everything below.

### 2. Turn on Developer mode

Both Tampermonkey (to run user scripts) and the startup-pinned-tab extension need
**Developer mode** enabled in this profile:

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).

(This setting is per profile, which is another reason to use a dedicated one.)

### 3. Install Tampermonkey and the script

1. In the new profile, open the Chrome Web Store and install **Tampermonkey**.
2. Pin it to the toolbar (puzzle-piece icon, then the pin).
3. In `chrome://extensions`, click Tampermonkey **Details** and make sure
   **Allow User Scripts** is enabled (only available with Developer mode on in recent Chrome versions).
4. Install the script by opening its raw URL in Chrome:
   <https://github.com/Zalunda/TamperMonkeyScripts/raw/main/jav-scene-triage.js>
   Tampermonkey shows an install page; click **Install**.
   Alternatively: Tampermonkey menu, **Create a new script...**, paste the file content, **Ctrl+S**.

### 4. Open and pin the supported sites

Open each of these and pin the tab (right-click tab, **Pin**):

- <https://sukebei.nyaa.si/>
- <https://myjavbay.com/>
- <https://maxjav.com/category/vr/>
- <https://3xplanet.net/tag/vr/>
- <https://jav-angel.net/tag/vr/>

Suggestion: turn on vertical tabs (right-click the tab bar, **Show tabs vertically**,
or Chrome settings, Appearance) so the pinned tabs stay readable.

### 5. Install the startup-pinned-tab extension (optional)

This extension is unpacked (not on the Web Store):

1. Open `chrome://extensions` (Developer mode must be on, see step 2).
2. Click **Load unpacked** and select the [startup-pinned-tab](startup-pinned-tab/) folder.
3. Pin the tabs you want to start on (right-click tab, **Pin**). The first pinned tab
   is shown when Chrome starts.
4. In Chrome settings, under **On startup**, choose **Continue where you left off**
   so pinned tabs are restored.

Keep the folder in a stable location: Chrome loads the extension from it directly,
and it breaks if the folder is moved or deleted. After editing the files, click the
reload icon on the extension's card in `chrome://extensions`.

### Allow pop-ups on these sites

The **ℹ** link and **Open all unchecked** open new tabs, which Chrome may block as pop-ups
(a "Pop-up blocked" icon appears at the right of the address bar). Allow them once per site:

1. Click the blocked pop-up icon in the address bar.
2. Choose **Always allow pop-ups and redirects from ...** and click **Done**.
3. Reload the page.

Or add all the sites at once in `chrome://settings/content/popups`, under
**Allowed to send pop-ups and use redirects**, then **Add** each site
(`sukebei.nyaa.si`, `myjavbay.com`, `maxjav.com`, `3xplanet.net`, `jav-angel.net`, and your filehostcrawler
address, e.g. `http://<server>:8765`).

Since pop-ups are now allowed on these sites, which are full of ads, it is a good idea to
also install a blocker in this profile (Chrome Web Store), such as **uBlock Origin Lite**
or **Ghostery**. They block the ad pop-ups and trackers, while the script's own
tabs (ℹ and Open all) still open.

### 6. Configure the script

Click the gear to configure qBittorrent if you use it.

### Tips

- Only install the extensions you need in this profile, and only scripts you trust.
- Use the main profile for anything sensitive; don't sign in to it from the scripts profile.
