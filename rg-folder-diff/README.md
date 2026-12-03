# rg-folder-diff (rgwatch)

Watches public Rapidgator folders, keeps every file it has seen in plain JSON files, and lets you search them
(by name, JAV code or regex) and copy the links you want into JDownloader, so JDownloader never has to crawl
folders of 500k files.
Python 3 standard library only; a small web UI runs on your own PC.

## Use

```bat
python rgwatch.py                  :: web UI on http://127.0.0.1:8765 (opens the browser)
python rgwatch.py crawl            :: one crawl run, for the nightly script
python rgwatch.py crawl --max-requests 50   :: optional limit, for a test run
python rgwatch.py add URL          :: add a root folder
python rgwatch.py analyse          :: re-apply the JAV rule to every stored file (after changing it; no requests)
```

`crawl` exit codes: 0 ok (including a stop at `--max-requests`), 1 a folder failed, 2 a crawl is already running,
3 paused after a block sign.

## The data (all text, in `data/`)

| File | Content | Written by |
|------|---------|------------|
| `config.json` | root folder URLs, your mode per folder, settings | you / the UI (the crawler only reads it) |
| `folders.json` | every folder seen: path, counts, analysis, last read, scan progress | the crawler |
| `files/<root id> <name>.jsonl` | every file seen under that root, one JSON object per line | the crawler |
| `journal.jsonl` | what the current run found; merged into the two above at the end of the run | the crawler |
| `not_working.txt` | files you marked *not working*: id, date, name | you (Files tab) |
| `spotted.json` | folders you spotted while browsing, and what a probe found in each | you (Probe tab) / the probe |
| `runs.jsonl` | one line per crawl run | the crawler |
| `state.json` | the pause after a block sign | the crawler |

A file line: `{"id": "...", "folder": "7841250", "name": "3DSVR-0949-A.mp4", "size": "7.25 GB", "mb": 7424.0,
"code": "3DSVR-949", "jav": true, "url": "https://rapidgator.net/file/.../3DSVR-0949-A.mp4.html", "seen": "..."}`.

If a run is killed, `journal.jsonl` stays; the next run (or the UI starting) merges it first.
Logs: `out/logs/`. Set `RGWATCH_HOME` to keep `data/` and `out/` somewhere else.

## Analysis and modes

**JAV file** = a scene code in the name **and** a video (`video_extensions`) of at least `jav_min_video_mb`
(500 MB), or an archive (`archive_extensions`; the `movie` folder has JAV as `.rar` parts).
Scene codes: `SIVR-119` / `sivr-119`, `ADN_529` / `230OREC_1024` (capitals), `dsvr00079pl` (DMM style).
Resolutions, VR lens angles (`LR_180`), years and `ignored_prefixes` are not codes.

**Folder analysis**: *JAV n%*, *No JAV* (files, none of them JAV), *Empty*, *Subfolders only*, or *—* (not read yet).

**Mode** (per folder, in the Folders tab):

| Mode | Meaning |
|------|---------|
| Auto | root: *Need update*, or *Rarely* if analysed No JAV (yet) or *static* (below). Subfolder: *Once*; *Need update* if it holds subfolders and `container_interval_hours` is set. Optional, off by default: `no_jav_skips_subfolders` skips subfolders not read yet whose parent has big videos but no JAV. |
| Need update | read again every *Every (h)* (`default_interval_hours`, 24) |
| Rarely | read again every `rare_check_days` (180), just in case |
| Once | read once, then only on *read next run* |
| Skip | never read, nor anything below it |

**Newest file and static roots.** The site shows no upload dates, but each file page carries an internal file
number (`var fid`) that grows with every upload on the site (about 130k a day in 2026). For every folder read, the
crawler opens the page of its newest file: small folders are read newest first (`?sort=created.desc`, so it is the
first row); big folders ignore the sort and are in upload order (last row of the last page). The number becomes an
approximate date by interpolating between known points (`FID_ANCHORS` in `rg_core.py`: dated JAVDAILY day folders
and month-named folders; after the newest one, `uploads_per_day`; points learned when a re-check finds a new file go
to `state.json`). Between mid-2020 and late 2025 there are no points yet, so dates there can be off by months.

The *Newest file* column shows the newest file in the folder **and everything below it** (skipped folders left out):
`~Mar 2026` when every folder below is dated, `≥ Mar 2026` while some are not (not read, or not looked up yet).
An Auto root (or container, with `container_interval_hours`) whose newest file, fully dated, is older than
`static_after_days` (180) becomes *Rarely* with a *static* badge; *read next run* or *Need update* check it sooner.

Cost: one request per folder that has files (two for big folders), once, and again only when its newest file
changes. Getting every file comes first: only the roots are dated at the start of a run; subfolders are dated at
the end, after exploring and the big full scans, with the requests left (at most `max_lookups_per_run`, 300, top
levels first). Small folders read before this existed are read once more, newest first.

To leave a subfolder out of the crawl, set it to *Skip* in the Folders tab (everything below it is skipped too).

**Files tab**: searches every file found (JAV or not); *Videos* (the default) keeps only `video_extensions` of at least `jav_min_video_mb` (500 MB), *All files*
also shows archives (the `movie` root has JAV as `.rar` parts), images and so on. Results update as you type; the search fields and filters (also the Folders tab filters) are remembered by the browser. *JAV codes* (`SIVR-300 DSVR-992, 3DSVR-2048`) are turned into a regex
like the Tampermonkey one (`(?<![A-Za-z])(3DSVR.*(?<!\d)0*2048(?!\d)|…)`, shown when hovering the box). The *regex*
box takes that kind of string as is (a leading `regex:` is ignored; case is ignored); its checkbox turns it on or
off. The search text, the codes and the regex (when checked) add up: a file matching any of them is listed.
*Videos* and *not working* narrow that down. Note that `PREFIX.*0*N` also matches part numbers (`OYCVR-024-03` for `OYCVR-03`).
*not working* on a file row marks it (wrong match, dead link…): it goes to `data/not_working.txt` (id, date, name);
*working again* undoes it. The list hides marked files unless you choose *show* or *only*.
*Copy links* copies the link of every file matching the filters (all pages, not just the one shown), one per line,
to paste into JDownloader's LinkGrabber.

**Probe tab**: finds folders worth watching among the ones you came across while browsing. The
[JAV Scene Triage](../jav-scene-triage.js) userscript keeps every Rapidgator folder link found on scene pages;
copy the list from its **📁 Folders** toolbar button and paste it here (any text with folder links works too). *Probe* looks at each
folder you don't watch yet: its first and last page (up to 200 files, from both ends) and the date of its newest file,
1 to 3 requests per folder, with the crawl's pauses and block handling (never at the same time as a crawl). It counts the
scene codes of the JAV files in that sample that are in **none of the folders you watch** (*New scenes*), and scales that
to the whole folder (*≈ in folder*, a rough guess). The list is sorted by it. *Watch* adds the folder as a root (the next
crawl reads all of it), *Ignore* hides it, *✖* removes it. Folders already watched (or under a watched folder) are not probed.

The UI keeps a compact copy of the file lists in memory (about 300 MB for 900k files; the link is rebuilt from the
id and name, and repeated text is shared).

## What gets requested (to stay under the radar)

- Only folders that are due according to their mode. A typical nightly run with 10 roots: about one request per
  small root and 3 per big root.
- A random pause between requests (`delay_min_ms`–`delay_max_ms`, 500–1000 ms, picked to the millisecond; JDownloader uses a fixed 500 ms between pages and none between folders). A run has no request limit: it ends when nothing is left to do (or on Stop / a block sign). Order: the roots' dates (a
  few requests), then exploring (unread folders, new subfolders, checks of big folders), then big first scans,
  shortest first (if stopped, they continue on the next run), then subfolder dates (at most `max_lookups_per_run`).
- A 403, 429 or 503 stops the run and pauses all requests for `block_cooldown_hours` (24). A page that isn't a
  folder listing (captcha, password…) is checked with one request to a page known to work: if that one works,
  only that folder gets an error.

## How the site behaves (checked 2026-12-02)

- 100 rows per page (`?page=N`). A page past the end silently returns the **last** page, so the page count
  comes from "Total objects in folder N" (which counts subfolders too).
- The URL must carry the folder's exact name (`/folder/<id>/<name>.html`); with any other name it is a 404,
  so folders can't be found by trying ids.
- `?sort=` only works on small folders. Big folders (6.7k, 562k files) keep insertion order with new files on
  the last pages, so after one full scan a big folder is checked from its last page backwards until
  `tail_stop_pages` pages in a row bring nothing new. If it grew more than that found, it gets a warning:
  use *full rescan*.
- Deep pages of the 562k-file folder take about 4 s each: its first full scan is about 5,600 requests.
- The site sometimes lists the same file twice; the file id is the key, so it is stored once.
