// ==UserScript==
// @name         JAV Scene Triage
// @namespace    zalunda.specializedbrowser
// @version      1.7
// @description  Go through sukebei, filehostcrawler's Rapidgator files and JAV listing sites without seeing a scene twice: finds each scene's description page, remembers seen scenes across sites, opens all unseen scenes, keeps a wanted list and a not-interested list (sent to filehostcrawler), can show VR scenes only, sends torrents to qBittorrent and copies Rapidgator links.
// @match        https://sukebei.nyaa.si/*
// @match        https://nyaa.si/*
// filehostcrawler web UI, at any address on its default port (the script also checks the page title).
// Another port: add it as a "User include" in this script's Tampermonkey settings.
// @include      http://*:8765/*
// @include      https://*:8765/*
// Destination sites (keep in sync with SITES below):
// @match        *://*.jvrlibrary.com/*
// @match        *://*.javdatabase.com/*
// @match        *://*.r18.dev/*
// @match        *://*.maxjav.com/*
// Listing sites where already-seen scenes can be hidden (keep in sync with LIST_SITES below):
// @match        *://*.3xplanet.net/*
// @match        *://*.jav-angel.net/*
// @match        *://*.myjavbay.com/*
// @match        *://*.javlibrary.com/*
// @connect      jvrlibrary.com
// @connect      javdatabase.com
// @connect      r18.dev
// @connect      maxjav.com
// @connect      *
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ------------------------------------------------------------------
  // USER SETTINGS (things you may want to change)
  // ------------------------------------------------------------------
  const DEFAULT_PARALLEL = 3;   // default number of scenes looked up at once ("threads"); change it with the "⚙" form
  const DEFAULT_DELAY_MS = 1000; // default minimum delay between two requests to the same lookup site; change it with the "⚙" form
  const DEFAULT_DL_HOSTS = ['rapidgator.net', 'rg.to']; // file hosts whose links are offered by "Copy links" (javlibrary comments); change it with the "⚙" form
  const DEFAULT_IGNORED = []; // code prefixes to ignore (not real scenes); editable with the "⚙" form
  const DEFAULT_OPEN_NEXT = 20; // default for "Open next N" (following page 2, 3...); change it with the "⚙" form, 0 = no button
  const RESUME_BACK_PAGES = 1; // "Open next" restarts this many pages before the last page it picked from (safety margin)
  const COOLDOWN_MS = 2 * 60 * 1000; // a lookup site that returns an error is skipped for this long
  const TIMEOUT_MS = 15000;  // per-request timeout (site lookups and qBittorrent)
  const JAVLIB_RECENT_DAYS = 15;     // javlibrary search page: the "VR, last N days" button covers the month(s) of the last N days
  const JAVLIB_RECENT_GENRE = '558'; // javlibrary genre id used by that button ("VR"; the value of its block in the Genre Filter)
  // qBittorrent address/login: and the share-ratio limit: use the "⚙" button in the box on the description page.

  // ------------------------------------------------------------------
  // CONFIG: sites in priority order. `probe(prefix, num)` returns the list of
  // candidate URLs to test (prefix is lowercase, num is as written on sukebei).
  // A candidate is accepted when it answers HTTP 200 and the page text
  // contains the code (fuzzy on leading zeros). `search: true` means the URL
  // is a search page: we parse the first result link containing the code.
  // (The delay between requests to a site and the number of parallel lookups are global settings, in the "⚙" form.)
  // ------------------------------------------------------------------
  const pad = (n, w) => String(n).padStart(w, '0');
  const SITES = [
    { name: 'jvrlibrary',
      probe: (p, n) => [`https://www.jvrlibrary.com/jvr?id=${p.toUpperCase()}-${n}`] },
    { name: 'javdatabase',
      probe: (p, n) => uniq([`https://www.javdatabase.com/movies/${p}-${n}/`,
                             `https://www.javdatabase.com/movies/${p}-${pad(n, 5)}/`]) },
    { name: 'r18.dev', noVerify: true, // page is rendered by JS: status only
      probe: (p, n) => uniq([`https://r18.dev/videos/vod/movies/detail/-/id=${p}${pad(n, 5)}/`,
                             `https://r18.dev/videos/vod/movies/detail/-/id=${p}${n}/`]) },
    { name: 'maxjav', search: true, detail: /^\/\d+\/[^\/]+\/?$/, // only accept scene pages (not tag / category links)
      probe: (p, n) => [`https://maxjav.com/?s=${p}-${n}`] },
  ];
  // Listing / scene sites. `item` = one scene's container on listing pages, `title` = element
  // holding its title, `detail` = URL path of a single-scene page.
  //   want: single pages get "★ I want" / "✖ Close" buttons (wanted list)
  //   qb:   single pages get "➕ qBittorrent" using the magnet link found on the page
  //   alsoDestination: single pages also act as a lookup destination (sukebei torrent box)
  const LIST_SITES = [
    { domain: '3xplanet.net',  item: '.tdb_module_loop.td_module_wrap', title: '.entry-title a', want: true,
      detail: /^\/(?!(?:tag|category|author|page|genre|genres|actress|actresses|studio|series|maker|label|feed|search)(?:\/|$))[^\/]+\/?$/ },
    { domain: 'jav-angel.net', item: '.tdb_module_loop.td_module_wrap', title: '.entry-title a', want: true,
      detail: /^\/(?!(?:tag|category|author|page|genre|genres|actress|actresses|studio|series|maker|label|feed|search)(?:\/|$))[^\/]+\/?$/ },
    { domain: 'maxjav.com',    item: 'div.post[id^="post-"]',           title: 'h2.title a', want: true,
      alsoDestination: true, detail: /^\/\d+\/[^\/]+\/?$/ },
    { domain: 'myjavbay.com',  item: '.gridmag-grid-post',              title: '.gridmag-grid-post-title a', qb: true,
      detail: /^\/index\.php\/\d{4}\/\d{2}\/\d{2}\/[^\/]+\/?$/ },
    // jvrlibrary: each item is itself the link (`linkSelf`), the code is in .code (home / best) or .title (ranking),
    // pages are "?page=N" (`pageParam`), a scene is "/jvr?id=CODE".
    { domain: 'jvrlibrary.com', item: 'a.list-item[href^="/jvr?id="]', title: '.code, .title', linkSelf: true, pageParam: 'page',
      want: true, alsoDestination: true, detail: /^\/jvr\/?$/ },
    // javlibrary: item = "div.video" holding a link (`linkSel`) with the code in .id, pages are "?page=N",
    // a scene is "/en/javXXXXXX.html". `comments`: scene pages are scanned for a torrent / magnet and for
    // download links (hosts set in the "⚙" form) in the user comments.
    { domain: 'javlibrary.com', item: 'div.video', title: '.id', linkSel: 'a[href]', pageParam: 'page',
      want: true, comments: true, detail: /^\/[a-z]{2}\/(?:jav[a-z0-9]+\.html|videocomments\.php)$/i },
  ];
  const uniq = (a) => [...new Set(a)];
  // sukebei title codes, upper or lower case ("MDVR-451", "(sivr-119)")
  const CODE_RE = /\b((?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{2,10})-(\d{2,5})\b/;
  const KEY = 'openedScenes';   // { "mdvr-451": timestamp }   = scene was found
  const LINKS = 'sceneLinks';   // { code: {torrent, magnet, view, t} }

  // Fuzzy code match: "dsvr-2015" also matches "dsvr-02015", "dsvr2015", "DSVR_002015".
  const codeRegex = (code) => {
    const [prefix, num] = code.split('-');
    return new RegExp('(?<![a-z0-9])' + prefix + '[-_ ]?0*' + String(parseInt(num, 10)) + '(?!\\d)', 'i');
  };
  const getOpened = () => GM_getValue(KEY, {});
  const markOpened = (code) => { const o = getOpened(); o[code] = Date.now(); GM_setValue(KEY, o); };
  const NF = 'notFoundScenes';  // { code: timestamp } = probed, no site had it
  const getNF = () => GM_getValue(NF, {});
  const setNF = (code, on) => { const o = getNF(); if (on) o[code] = Date.now(); else delete o[code]; GM_setValue(NF, o); };
  // Merged with what is already saved for that code: sukebei adds the torrent / magnet, filehostcrawler the
  // Rapidgator files (`files`), and one doesn't wipe the other.
  const saveLinks = (code, info) => {
    const l = GM_getValue(LINKS, {});
    const merged = Object.assign({}, l[code]);
    Object.keys(info).forEach((k) => { if (info[k] != null) merged[k] = info[k]; });
    merged.t = Date.now();
    l[code] = merged;
    Object.keys(l).sort((a, b) => l[b].t - l[a].t).slice(200).forEach((k) => delete l[k]);
    GM_setValue(LINKS, l);
  };

  // Ignored prefixes: rows with these codes get no ℹ link and count as "no code".
  const IGN = 'ignoredPrefixes';
  const getIgnored = () => {
    const v = GM_getValue(IGN, null);
    return (Array.isArray(v) ? v : DEFAULT_IGNORED).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
  };
  const parsePrefixes = (text) => text.split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);

  // File hosts (domains) whose links "Copy links" collects from comments, e.g. rapidgator.net
  const DLH = 'downloadHosts';
  const parseHosts = (text) => text.split(/[\s,;]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean);
  const getDlHosts = () => { const v = GM_getValue(DLH, null); return Array.isArray(v) ? v : DEFAULT_DL_HOSTS; };

  // filehostcrawler address ("http://myserver:8765"): scene pages ask it for the scene's Rapidgator files.
  // Saved by itself the first time its page is opened (null = never set); '' = turned off in the "⚙" form.
  const FHC = 'fhcAddress';
  const getFhc = () => String(GM_getValue(FHC, null) || '').trim().replace(/\/+$/, '');

  // "Open all unchecked" order: alphabetical by scene code (default) or page order.
  const SORT = 'sortAlpha';
  const getSortAlpha = () => GM_getValue(SORT, true);

  // Where the toolbar (Open all / Hide seen / Wanted / settings) sits on listing pages.
  const TBPOS = 'toolbarPos';
  const TB_POSITIONS = [['top-left', 'Top left'], ['top-center', 'Top center'], ['top-right', 'Top right'],
                        ['bottom-left', 'Bottom left'], ['bottom-center', 'Bottom center'], ['bottom-right', 'Bottom right']];
  const getToolbarPos = () => { const v = GM_getValue(TBPOS, 'top-left'); return TB_POSITIONS.some((x) => x[0] === v) ? v : 'top-left'; };
  // Same choice for the box on the description (single scene) pages.
  const DPOS = 'detailBoxPos';
  const getDetailPos = () => { const v = GM_getValue(DPOS, 'top-left'); return TB_POSITIONS.some((x) => x[0] === v) ? v : 'top-left'; };
  // CSS for a fixed element placed at `pos` ("top-left", "bottom-center"...), `m` px from the edges
  const posCss = (pos, m) => {
    const [vert, horiz] = pos.split('-');
    return 'position:fixed;' + vert + ':' + m + 'px;' +
      (horiz === 'center' ? 'left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100vw - 16px);' : horiz + ':' + m + 'px;');
  };

  // "Open next N" button: how many unseen scenes to collect (0 = button hidden).
  const ONEXT = 'openNextCount';
  const getOpenNext = () => {
    const v = parseInt(GM_getValue(ONEXT, DEFAULT_OPEN_NEXT), 10);
    return isFinite(v) && v > 0 ? Math.min(v, 200) : 0;
  };

  // Lookup settings: parallel lookups ("threads") and minimum delay (ms) between two requests to the same site.
  const PAR = 'lookupParallel', DLY = 'lookupDelayMs';
  const getParallel = () => {
    const v = parseInt(GM_getValue(PAR, DEFAULT_PARALLEL), 10);
    return isFinite(v) && v > 0 ? Math.min(v, 20) : DEFAULT_PARALLEL;
  };
  const getDelay = () => {
    const v = parseInt(GM_getValue(DLY, DEFAULT_DELAY_MS), 10);
    return isFinite(v) && v >= 0 ? Math.min(v, 60000) : DEFAULT_DELAY_MS;
  };

  // "Open next N" memory: last page a scene was picked from, per listing ("host/path" -> page number).
  const LASTP = 'openNextLastPage';

  // Normalised key so "VRKM-01941" and "vrkm-1941" are the same scene.
  // (up to 10 digits: some sites use long ids like "AV-1399778673")
  const LCODE_RE = /\b((?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{2,10})-(\d{2,10})\b/;
  const normKey = (prefix, num) => prefix.toLowerCase() + '-' + parseInt(num, 10);

  // Not interested ("✖ Not interested" on a scene page): { scene key ("dsvr-949"): timestamp }. A later "I want" or
  // download takes the scene off it. filehostcrawler gets it (with the wanted list) when its page is opened.
  const NI = 'notInterestedScenes';
  const keyOfCode = (code) => { const m = LCODE_RE.exec(code || ''); return m ? normKey(m[1], m[2]) : null; };
  const setNotInterested = (code, on) => {
    const k = keyOfCode(code); if (!k) return;
    const o = GM_getValue(NI, {});
    if (on) o[k] = Date.now(); else if (k in o) delete o[k]; else return;
    GM_setValue(NI, o);
  };

  // ------------------------------- VR only -------------------------------
  // "VR only" (toolbar button, "⚙" form): scenes of studios known not to be VR are greyed out / hidden like seen ones
  // and skipped by "Open all" / "Open next". A studio is known from, in this order: your own lists ("⚙" form, or the
  // "VR? yes / no" chooser shown next to scenes of unknown studios), then filehostcrawler's list from the r18.dev
  // database (studios with both kinds: title by title). Unknown studios stay visible, with the chooser.
  const VRONLY = 'vrOnly';
  const VRMINE = 'vrMine';        // { vr: ['AQUBE'], notvr: ['VRTM'] }: prefixes without leading digits, upper case
  const VR18 = 'vrR18';           // { updated, vr: [...], notvr: [...], mixed: { prefix: [VR numbers] } } (lower case)
  const VR18_AT = 'vrR18Fetched'; // when the list was last asked for
  const vrOnly = () => !!GM_getValue(VRONLY, false);
  const vrBase = (p) => String(p || '').replace(/^\d+/, '').toLowerCase();   // "3DSVR" -> "dsvr", like the database
  const getVrMine = () => {
    const v = GM_getValue(VRMINE, null) || {};
    const up = (a) => uniq((Array.isArray(a) ? a : []).map((x) => vrBase(x).toUpperCase()).filter(Boolean)).sort();
    return { vr: up(v.vr), notvr: up(v.notvr) };
  };
  // Records your choice for a studio ('vr', 'not' or null to forget it).
  const setVrMine = (prefix, state) => {
    const b = vrBase(prefix).toUpperCase(), m = getVrMine();
    m.vr = m.vr.filter((x) => x !== b); m.notvr = m.notvr.filter((x) => x !== b);
    if (state === 'vr') m.vr.push(b); else if (state === 'not') m.notvr.push(b);
    GM_setValue(VRMINE, m);
  };
  let vrCache = null;   // the lists as Sets (the database list is ~25k studios: built once, again when a list changes)
  const vrSets = () => {
    if (!vrCache) {
      const m = getVrMine(), d = GM_getValue(VR18, null) || {};
      vrCache = { myVr: new Set(m.vr.map(vrBase)), myNot: new Set(m.notvr.map(vrBase)), vr: new Set(d.vr || []),
                  notvr: new Set(d.notvr || []), mixed: new Map(Object.entries(d.mixed || {}).map(([k, n]) => [k, new Set(n.map(Number))])) };
    }
    return vrCache;
  };
  // registered first, so the pages' own listeners (registered later) see the new lists
  if (typeof GM_addValueChangeListener === 'function') [VRMINE, VR18].forEach((k) => GM_addValueChangeListener(k, () => { vrCache = null; }));
  // 'vr', 'not' or '?' (unknown studio)
  function vrState(prefix, num) {
    const s = vrSets(), b = vrBase(prefix);
    if (s.myNot.has(b)) return 'not';
    if (s.myVr.has(b)) return 'vr';
    if (s.mixed.has(b)) return s.mixed.get(b).has(parseInt(num, 10)) ? 'vr' : 'not';
    if (s.vr.has(b)) return 'vr';
    if (s.notvr.has(b)) return 'not';
    if (!s.vr.size && /vr/.test(b)) return 'vr';   // no list from filehostcrawler yet: "VR" in the code is a good sign
    return '?';
  }
  const vrStateKey = (key) => { const i = (key || '').lastIndexOf('-'); return i > 0 ? vrState(key.slice(0, i), key.slice(i + 1)) : '?'; };
  // the scene is to be left out because of "VR only"
  const notVr = (key) => !!key && vrOnly() && vrStateKey(key) === 'not';
  // the "VR? yes / no" chooser is shown for this scene
  const askVr = (key) => !!key && vrOnly() && vrStateKey(key) === '?';
  // Asks filehostcrawler (`base`) for its VR studio list, at most once a day unless `force`.
  function fetchVr(base, force) {
    if (!base || (!force && Date.now() - GM_getValue(VR18_AT, 0) < 24 * 3600 * 1000)) return;
    GM_setValue(VR18_AT, Date.now());
    GM_xmlhttpRequest({
      method: 'GET', url: base + '/api/vr', timeout: 60000,
      onload: (r) => {
        if (r.status !== 200) return;
        try {
          const v = JSON.parse(r.responseText), old = GM_getValue(VR18, null);
          if (v && v.updated && (!old || old.updated !== v.updated)) GM_setValue(VR18, { updated: v.updated, vr: v.vr || [], notvr: v.notvr || [], mixed: v.mixed || {} });
        } catch (e) { /* keep the old list */ }
      },
    });
  }
  // "STUDIO VR? yes no" next to a scene of an unknown studio: records your answer for the studio.
  function vrChooser(prefix) {
    const b = vrBase(prefix).toUpperCase();
    const s = document.createElement('span');
    s.className = 'sil-vrq';
    s.title = b + ': studio not known. Is it a VR studio? (your answer is kept in the "⚙" settings, where it can be changed)';
    s.style.cssText = 'margin-right:6px;font:11px Arial,sans-serif;white-space:nowrap;color:#888';
    const btn = (text, bg, state) => {
      const a = document.createElement('a');
      a.href = '#'; a.textContent = text;
      a.style.cssText = 'display:inline-block;margin-left:2px;padding:0 4px;border-radius:3px;color:#fff !important;text-decoration:none;font:bold 11px Arial,sans-serif;background:' + bg;
      a.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); setVrMine(b, state); });
      return a;
    };
    s.append(b + ' VR?', btn('yes', '#2a8', 'vr'), btn('no', '#a44', 'not'));
    return s;
  }

  // Wanted list (scenes to look at later), shared by every site: { url: {url, title, t} }
  const WANT = 'wantedList';
  const normUrl = (u) => String(u).trim().replace(/#.*$/, '').replace(/\/+$/, '');
  const getWanted = () => GM_getValue(WANT, {});
  const codeIn = (text) => { const m = LCODE_RE.exec(text || ''); return m ? m[1].toUpperCase() + '-' + m[2] : ''; };
  const addWanted = (url, code) => {
    const w = getWanted(); const k = normUrl(url);
    w[k] = { url: url.replace(/#.*$/, ''), code: code || (w[k] && w[k].code) || codeIn(url), t: (w[k] && w[k].t) || Date.now() };
    GM_setValue(WANT, w);
    setNotInterested(w[k].code, false);
  };
  const removeWanted = (url) => { const w = getWanted(); delete w[normUrl(url)]; GM_setValue(WANT, w); };
  // Removes every wanted entry of that scene ("SIVR-013"), whatever page it was added from.
  const removeWantedCode = (code) => {
    const m = LCODE_RE.exec(code || ''); if (!m) return;
    const key = normKey(m[1], m[2]), w = getWanted();
    let changed = false;
    Object.keys(w).forEach((k) => {
      const c = LCODE_RE.exec(w[k].code || codeIn(w[k].url));
      if (c && normKey(c[1], c[2]) === key) { delete w[k]; changed = true; }
    });
    if (changed) GM_setValue(WANT, w);
  };
  // Replaces the link of a wanted scene (e.g. by its javlibrary page), keeping its code and the date it was added.
  const replaceWanted = (oldUrl, newUrl) => {
    const w = getWanted(), old = w[normUrl(oldUrl)];
    delete w[normUrl(oldUrl)];
    const k = normUrl(newUrl);
    w[k] = { url: newUrl.replace(/#.*$/, ''), code: (old && old.code) || codeIn(newUrl) || (w[k] && w[k].code) || '',
             t: (old && old.t) || (w[k] && w[k].t) || Date.now() };
    GM_setValue(WANT, w);
  };
  const isWanted = (url) => !!getWanted()[normUrl(url)];

  // Rapidgator folders spotted on these pages: { folder id: {url, name, first, page} }.
  // Every folder link the download-link scan finds (scene pages: the page itself and the javlibrary comments) is
  // kept; copy the list from the toolbar ("📁 Folders"). Nothing is sent anywhere.
  const SPOT = 'spottedFolders';
  const FOLDER_RE = /(?:https?:\/\/)?(?:www\.)?(?:rapidgator\.net|rg\.to)\/folder\/(\d+)\/([^\s"'<>?#\[\]]+?\.html)/gi;
  // { folder id: {url, name, first, page, removed} }: removed from the list (✖ / Clear). Never added again, but still
  // remembered: "Copy all known" includes them.
  const SPOT_GONE = 'spottedFoldersRemoved';
  const getSpotted = () => GM_getValue(SPOT, {});
  const getRemovedSpotted = () => Object.values(GM_getValue(SPOT_GONE, {})).filter((it) => it && it.url);
  const spottedHere = new Set();                  // folder ids already handled on this page
  function removeSpotted(ids) {
    const all = getSpotted(), gone = GM_getValue(SPOT_GONE, {}), now = new Date().toISOString();
    ids.forEach((id) => { gone[id] = Object.assign({}, all[id], { removed: now }); delete all[id]; });
    GM_setValue(SPOT_GONE, gone);
    GM_setValue(SPOT, all);
  }
  // Saves the folder links found in `text`; returns the ids that were not in the list yet.
  function spotFolders(text) {
    const found = new Map();
    FOLDER_RE.lastIndex = 0;
    let m;
    while ((m = FOLDER_RE.exec(text || ''))) {
      if (spottedHere.has(m[1])) continue;
      spottedHere.add(m[1]);
      let name = m[2];
      try { name = decodeURIComponent(name); } catch (e) { /* keep it encoded */ }
      found.set(m[1], { url: 'https://rapidgator.net/folder/' + m[1] + '/' + m[2], name: name.replace(/\.html$/i, '') });
    }
    const added = new Set();
    if (!found.size) return added;
    const all = getSpotted(), gone = GM_getValue(SPOT_GONE, {}), now = new Date().toISOString();   // read fresh: other tabs write too
    for (const [id, f] of found) {
      if (!all[id] && !gone[id]) { all[id] = { url: f.url, name: f.name, first: now, page: location.href }; added.add(id); }
    }
    if (added.size) GM_setValue(SPOT, all);
    return added;
  }
  // One line per folder: URL <tab> date first seen <tab> page it was seen on (text, easy to paste in another tool).
  const spottedLines = (list) => list.map((it) => it.url + '\t' + (it.first || '').slice(0, 10) + '\t' + (it.page || '')).join('\r\n') + '\r\n';
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* fall back below */ }
    const t = document.createElement('textarea');
    t.value = text; t.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(t); t.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
    t.remove();
    return ok;
  }
  // Copies the folders listed, or (allKnown) also the ones removed from the list. Returns the number copied, -1 if the copy failed.
  async function copySpotted(allKnown) {
    const list = Object.values(getSpotted()).concat(allKnown ? getRemovedSpotted() : [])
      .sort((a, b) => (a.first || '').localeCompare(b.first || ''));
    if (!list.length) return 0;
    return (await copyText(spottedLines(list))) ? list.length : -1;
  }

  // Seen scenes are stored under the normalised key ("vrkm-1941"). Older versions stored the
  // code as written ("vrkm-01941"): rewrite those once so every lookup agrees.
  function migrateOpened() {
    const o = getOpened(); const out = {}; let changed = false;
    Object.keys(o).forEach((c) => {
      const m = /^(.+)-(\d+)$/.exec(c);
      const k = m ? normKey(m[1], m[2]) : c;
      if (k !== c) changed = true;
      out[k] = Math.max(out[k] || 0, o[c]);
    });
    if (changed) GM_setValue(KEY, out);
  }
  const seenCodes = () => Object.keys(getOpened()).map((c) => c.toUpperCase())
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  function exportSeen() {
    const codes = seenCodes();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([codes.join('\n') + '\n'], { type: 'text/plain' }));
    a.download = 'seen-scenes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return codes.length;
  }
  // Exports the wanted list as text: one "CODE<TAB>url" line per scene, sorted by code.
  function exportWanted() {
    const list = Object.values(getWanted());
    const label = (it) => it.code || codeIn(it.title) || codeIn(it.url) || '';
    list.sort((a, b) => label(a).localeCompare(label(b), undefined, { numeric: true, sensitivity: 'base' }) || a.t - b.t);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([list.map((it) => label(it) + '\t' + it.url).join('\n') + '\n'], { type: 'text/plain' }));
    a.download = 'wanted-scenes.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    return list.length;
  }
  // Loose regex matching file names of the wanted scenes: "(AJVR.*248|DSVR.*(283|494)|...)", case-insensitive use intended.
  function wantedRegex() {
    const byPrefix = {};
    Object.values(getWanted()).forEach((it) => {
      const m = LCODE_RE.exec(it.code || codeIn(it.title) || codeIn(it.url) || '');
      if (!m) return;
      const p = m[1].toUpperCase();
      (byPrefix[p] = byPrefix[p] || new Set()).add(String(parseInt(m[2], 10)).padStart(2, '0')); // at least 2 digits ("03"), so "-3" in "OYCVR-092-3.mp4" doesn't match
    });
    const parts = Object.keys(byPrefix).sort().map((p) => {
      const nums = [...byPrefix[p]].sort((a, b) => a - b);
      return p + '.*(?<!\\d)0*' + (nums.length > 1 ? '(' + nums.join('|') + ')' : nums[0]) + '(?!\\d)';
    });
    return { regex: parts.length ? 'regex:(?<![A-Za-z])(' + parts.join('|') + ')' : '', count: parts.length }; // "regex:" prefix = JDownloader's LinkGrabber search syntax
  }
  // Reads every scene code found in `text` (any separators) and adds it to the seen list.
  function importSeen(text) {
    const re = new RegExp(LCODE_RE.source, 'g');
    const o = getOpened(); let added = 0, m;
    while ((m = re.exec(text))) {
      const k = normKey(m[1], m[2]);
      if (!o[k]) { o[k] = Date.now(); added++; }
    }
    GM_setValue(KEY, o);
    return added;
  }
  // Fuzzy import, meant for torrent / file name lists: accepts "MDVR-451", "mdvr_00451", "MDVR 451",
  // "mdvr00451", "[3DSVR-1997]"... Skips ignored prefixes and common release tags (x265, HEVC, 1080p…).
  const NOT_PREFIX = new Set(('hevc avc aac ac dts flac mp mpeg web webrip webdl hd fhd uhd sd hdr dvd bd bluray cd disc ' +
    'vol part pt ep episode season cam rip kbps fps mbps gb mb kb sample jpg png mkv avi wmv iso top hq xxx').split(' '));
  function importSeenFuzzy(text) {
    const re = /(?<![A-Za-z0-9])(\d?[A-Za-z]{2,8})([-_ .]?)0*(\d{2,5})(?!\d)/g;
    const ign = new Set(getIgnored());
    const o = getOpened(); let added = 0, found = 0, m;
    const seenNow = new Set();
    while ((m = re.exec(text))) {
      const [, prefix, sep, num] = m;
      if (NOT_PREFIX.has(prefix.toLowerCase()) || ign.has(prefix.toUpperCase())) continue;
      if (!sep && num.length < 3) continue; // "ab12" is too ambiguous without a separator
      const k = normKey(prefix, num);
      if (seenNow.has(k)) continue;
      seenNow.add(k); found++;
      if (!o[k]) { o[k] = Date.now(); added++; }
    }
    GM_setValue(KEY, o);
    return { found, added };
  }

  // ---------------------------- qBittorrent ----------------------------
  // Settings are stored by the userscript manager (menu: "Set qBittorrent Web UI").
  const QB = 'qbSettings'; // { url, user, pass, ratio }
  const DEFAULT_RATIO = 4; // pre-filled in the configure form
  const ratioOf = (cfg) => (cfg.ratio === '' || cfg.ratio == null || isNaN(Number(cfg.ratio)) ? null : Number(cfg.ratio));
  const qbReq = (cfg, path, data) => new Promise((resolve) => {
    GM_xmlhttpRequest({
      method: 'POST', url: cfg.url.replace(/\/+$/, '') + path, timeout: TIMEOUT_MS,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded',
                 Referer: cfg.url, Origin: new URL(cfg.url).origin }, // qBittorrent CSRF check
      data: new URLSearchParams(data).toString(),
      onload: (r) => resolve({ status: r.status, text: (r.responseText || '').trim() }),
      onerror: () => resolve({ status: 0, text: 'connection error' }),
      ontimeout: () => resolve({ status: 0, text: 'timeout' }),
    });
  });
  // Logs in (if needed) and checks the API answers; used by the "Save & test" button.
  async function qbTest(cfg) {
    let r = await qbReq(cfg, '/api/v2/app/version', {});
    if (r.status === 401 || r.status === 403) {
      const l = await qbReq(cfg, '/api/v2/auth/login', { username: cfg.user, password: cfg.pass });
      if (l.text !== 'Ok.') return { ok: false, msg: 'login failed: ' + (l.text || l.status) };
      r = await qbReq(cfg, '/api/v2/app/version', {});
    }
    return r.status === 200 ? { ok: true } : { ok: false, msg: r.text || ('HTTP ' + r.status) };
  }
  function qbSetup() {
    const old = GM_getValue(QB, {});
    const url = prompt('qBittorrent Web UI address (e.g. http://192.168.1.10:8080):', old.url || 'http://localhost:8080');
    if (!url) return null;
    const user = prompt('Username (empty if authentication is disabled/bypassed):', old.user || '');
    const pass = user ? prompt('Password:', old.pass || '') : '';
    const cfg = { url: url.trim(), user: user || '', pass: pass || '', ratio: old.ratio == null ? DEFAULT_RATIO : old.ratio };
    GM_setValue(QB, cfg);
    return cfg;
  }
  // Returns { ok, msg }. Prefers the magnet link, falls back to the .torrent URL.
  async function qbAdd(info) {
    const urls = info.magnet || info.torrent;
    if (!urls) return { ok: false, msg: 'no torrent/magnet link found' };
    let cfg = GM_getValue(QB, null);
    if (!cfg || !cfg.url) cfg = qbSetup();
    if (!cfg) return { ok: false, msg: 'not configured' };
    const params = { urls };
    if (ratioOf(cfg) !== null) params.ratioLimit = ratioOf(cfg);
    let r = await qbReq(cfg, '/api/v2/torrents/add', params);
    if (r.status === 401 || r.status === 403) {
      const l = await qbReq(cfg, '/api/v2/auth/login', { username: cfg.user, password: cfg.pass });
      if (l.text !== 'Ok.') return { ok: false, msg: 'login failed: ' + (l.text || l.status) };
      r = await qbReq(cfg, '/api/v2/torrents/add', params);
    }
    return r.status === 200 && r.text !== 'Fails.' ? { ok: true, msg: 'added' }
                                                 : { ok: false, msg: r.text || ('HTTP ' + r.status) };
  }
  // Wires a button-like element to qbAdd; getInfo() returns the links lazily.
  function wireQb(el, label, getInfo, onSuccess) {
    el.addEventListener('click', async (ev) => {
      ev.preventDefault();
      el.textContent = '…';
      const r = await qbAdd(getInfo());
      el.textContent = r.ok ? '✔' : '✗';
      el.title = r.ok ? 'Added to qBittorrent' : 'qBittorrent: ' + r.msg;
      setTimeout(() => { el.textContent = label; }, 3000);
      if (r.ok && onSuccess) onSuccess();
    });
  }

  // Opens a scene in a background tab right after this one. `setParent`: this tab becomes the new tab's opener, so when
  // the last of the tabs it opened is closed, the browser goes back to this tab instead of the next tab on the right.
  const openBg = (url) => GM_openInTab(url, { active: false, insert: true, setParent: true });

  // ------------------------- shared UI helpers -------------------------
  const mk = (tag, css, text) => {
    const e = document.createElement(tag);
    // Default light text colour: the host site's CSS may otherwise paint our labels dark-on-dark.
    // (Later declarations in `css` override it, e.g. dark text inside the white input boxes.)
    e.style.cssText = 'color:#eee;' + (css || '');
    if (text) e.textContent = text;
    return e;
  };
  // All added UI lives in a shadow root so the host page's CSS (fonts, colours) can't leak in.
  const shadowUI = (hostCss) => {
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;' + hostCss;
    const root = host.attachShadow({ mode: 'open' });
    const st = document.createElement('style');
    st.textContent = '*{box-sizing:border-box;font-family:Arial,Helvetica,sans-serif;line-height:1.3} a,button,input{font-family:inherit}';
    root.appendChild(st);
    return { host, root };
  };
  const PANEL = 'width:330px;max-width:90vw;max-height:80vh;overflow:auto;background:#222;color:#fff;padding:8px 10px;' +
    'border-radius:6px;font:13px Arial,sans-serif;box-shadow:0 2px 8px #0008';
  const BTN = 'display:inline-block;margin:0 6px 4px 0;padding:3px 8px;color:#fff;border-radius:3px;' +
    'text-decoration:none;cursor:pointer;border:0;font:13px sans-serif;';
  const field = (label, type, value) => {
    const wrap = mk('label', 'display:block;margin:4px 0;font-size:12px', label);
    const input = mk('input', 'display:block;width:100%;box-sizing:border-box;margin-top:2px;padding:3px;' +
      'background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:13px sans-serif');
    // A real type="password" makes Chrome offer to save a login (and it picks up the
    // neighbouring field as the "username"). Use a text field that masks its content instead.
    if (type === 'password') { input.type = 'text'; input.style.webkitTextSecurity = 'disc'; }
    else input.type = type;
    input.autocomplete = 'off';
    input.setAttribute('data-lpignore', 'true'); // password managers: ignore this field
    input.value = value || '';
    wrap.appendChild(input);
    return { wrap, input };
  };

  // Configuration form: general settings (ignored prefixes), then a qBittorrent
  // section with its own Test button, then Save / Cancel at the bottom.
  // Returns a <div>; calls onDone() after saving or cancelling.
  function configForm(onDone) {
    const f = GM_getValue(QB, null) || {};
    const heading = (text) => mk('div', 'font-weight:bold;margin:8px 0 2px;padding-top:6px;' +
      'border-top:1px solid #555;font-size:12px;color:#9cf', text);

    // --- General ---
    const ign = field('Ignored code prefixes, comma-separated (e.g. VRNC, ABC)', 'text', getIgnored().join(', '));

    const dlh = field('Download hosts for "Copy links" (javlibrary comments), comma-separated domains (e.g. rapidgator.net, k2s.cc)', 'text', getDlHosts().join(', '));

    const fhc = field('filehostcrawler address: scene pages show its Rapidgator files (e.g. http://myserver:8765, empty = off)', 'text', getFhc());

    const sortWrap = mk('label', 'display:block;margin:6px 0;font-size:12px;cursor:pointer');
    const sortBox = mk('input', 'margin-right:6px;vertical-align:middle');
    sortBox.type = 'checkbox'; sortBox.checked = getSortAlpha();
    sortWrap.append(sortBox, 'Open all unchecked in alphabetical order (otherwise page order)');

    const posWrap = mk('label', 'display:block;margin:6px 0;font-size:12px', 'Toolbar position ');
    const posSel = mk('select', 'margin-left:4px;padding:2px;background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:12px sans-serif');
    TB_POSITIONS.forEach(([v, label]) => { const o = mk('option', 'color:#000', label); o.value = v; posSel.appendChild(o); });
    posSel.value = getToolbarPos();
    posWrap.appendChild(posSel);

    const dposWrap = mk('label', 'display:block;margin:6px 0;font-size:12px', 'Description page box position ');
    const dposSel = mk('select', 'margin-left:4px;padding:2px;background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:12px sans-serif');
    TB_POSITIONS.forEach(([v, label]) => { const o = mk('option', 'color:#000', label); o.value = v; dposSel.appendChild(o); });
    dposSel.value = getDetailPos();
    dposWrap.appendChild(dposSel);

    const nextWrap = mk('label', 'display:block;margin:6px 0;font-size:12px', 'Scenes for "Open next" (0 = no button) ');
    const nextIn = mk('input', 'width:60px;margin-left:4px;padding:2px;background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:12px sans-serif');
    nextIn.type = 'number'; nextIn.min = '0'; nextIn.max = '200'; nextIn.value = String(getOpenNext());
    nextWrap.appendChild(nextIn);

    const inStyle = 'width:60px;margin-left:4px;padding:2px;background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:12px sans-serif';
    const parWrap = mk('label', 'display:block;margin:6px 0;font-size:12px', 'Parallel lookups ("threads", 1-20) ');
    const parIn = mk('input', inStyle);
    parIn.type = 'number'; parIn.min = '1'; parIn.max = '20'; parIn.value = String(getParallel());
    parWrap.appendChild(parIn);
    const dlyWrap = mk('label', 'display:block;margin:6px 0;font-size:12px', 'Delay between requests to the same site (ms) ');
    const dlyIn = mk('input', inStyle);
    dlyIn.type = 'number'; dlyIn.min = '0'; dlyIn.max = '60000'; dlyIn.step = '100'; dlyIn.value = String(getDelay());
    dlyWrap.title = 'Also the wait between two tabs of the wanted list "Open all"';
    dlyWrap.appendChild(dlyIn);

    // --- VR ---
    const vrWrap = mk('label', 'display:block;margin:6px 0;font-size:12px;cursor:pointer');
    const vrBox = mk('input', 'margin-right:6px;vertical-align:middle');
    vrBox.type = 'checkbox'; vrBox.checked = vrOnly();
    vrWrap.append(vrBox, 'VR only: grey out / hide the scenes of studios that are not VR, and skip them in "Open all" / "Open next"');
    const vm = getVrMine();
    const vrMy = field('VR studios (yours), comma-separated prefixes (e.g. AQUBE)', 'text', vm.vr.join(', '));
    const vrNot = field('Not VR studios (yours), comma-separated prefixes (e.g. VRTM)', 'text', vm.notvr.join(', '));
    const v18 = GM_getValue(VR18, null);
    const vrInfo = mk('div', 'font-size:11px;color:#aaa;margin:2px 0 4px',
      v18 ? 'From filehostcrawler (r18.dev database, ' + String(v18.updated || '').slice(0, 10) + '): ' + (v18.vr || []).length + ' VR studios, ' +
            Object.keys(v18.mixed || {}).length + ' with both (title by title), ' + (v18.notvr || []).length + ' not VR. Yours come first.'
          : 'No studio list from filehostcrawler yet (set its address above, run "Import release dates" in its Settings tab, then open its page). ' +
            'Until then: codes with "VR" in them count as VR, the others are unknown.');

    // --- Seen scenes: export / import ---
    const seenMsg = mk('span', 'font-size:12px');
    const exp = mk('button', BTN + 'background:#555', 'Export seen (A→Z)');
    exp.addEventListener('click', () => {
      seenMsg.style.color = '#6e6'; seenMsg.textContent = exportSeen() + ' codes exported';
    });
    const fileIn = mk('input', 'display:none');
    fileIn.type = 'file'; fileIn.accept = '.txt,.csv,text/plain';
    fileIn.addEventListener('change', async () => {
      const file = fileIn.files && fileIn.files[0];
      if (!file) return;
      const n = importSeen(await file.text());
      seenMsg.style.color = '#6e6'; seenMsg.textContent = n + ' new codes imported';
      fileIn.value = '';
    });
    const imp = mk('button', BTN + 'background:#555', 'Import seen…');
    imp.addEventListener('click', () => fileIn.click());
    // Fuzzy: any text / file-name list (several files allowed), codes are extracted by pattern.
    const fuzzIn = mk('input', 'display:none');
    fuzzIn.type = 'file'; fuzzIn.multiple = true;
    fuzzIn.addEventListener('change', async () => {
      let found = 0, added = 0;
      for (const file of Array.from(fuzzIn.files || [])) {
        const r = importSeenFuzzy(await file.text());
        found += r.found; added += r.added;
      }
      seenMsg.style.color = '#6e6';
      seenMsg.textContent = found + ' codes found, ' + added + ' new';
      fuzzIn.value = '';
    });
    const impFuzzy = mk('button', BTN + 'background:#555', 'Import (fuzzy)…');
    impFuzzy.title = 'Extract scene codes from any text file, e.g. a list of torrent / file names';
    impFuzzy.addEventListener('click', () => fuzzIn.click());

    // --- qBittorrent ---
    const url = field('Web UI address (e.g. http://192.168.1.10:8080)', 'text', f.url || '');
    const user = field('Username (empty if no authentication)', 'text', f.user);
    const pass = field('Password', 'password', f.pass);
    const ratio = field('Share ratio limit for added torrents (empty = no limit)', 'text',
                        f.ratio == null ? String(DEFAULT_RATIO) : f.ratio);
    const testMsg = mk('span', 'font-size:12px');
    const test = mk('button', BTN + 'background:#3582f7;margin-top:4px', 'Test connection');
    const readQb = () => ({ url: url.input.value.trim(), user: user.input.value, pass: pass.input.value,
                            ratio: ratio.input.value.trim() });
    test.addEventListener('click', async () => {
      const c = readQb();
      if (!/^https?:\/\//.test(c.url)) { testMsg.style.color = '#fc6'; testMsg.textContent = 'Address must start with http:// or https://'; return; }
      testMsg.style.color = '#ccc'; testMsg.textContent = 'Testing…';
      const r = await qbTest(c);
      testMsg.style.color = r.ok ? '#6e6' : '#fc6';
      testMsg.textContent = r.ok ? '✔ Connected' : '✗ ' + r.msg;
    });

    // --- Save / Cancel ---
    const msg = mk('div', 'font-size:12px;margin:6px 0 2px;color:#fc6');
    const save = mk('button', BTN + 'background:#2a8;margin-top:6px', 'Save');
    const cancel = mk('button', BTN + 'background:#666;margin-top:6px', 'Cancel');
    save.addEventListener('click', () => {
      const c = readQb();
      if (c.ratio !== '' && !(Number(c.ratio) >= 0)) { msg.textContent = 'Ratio must be a number (or empty)'; return; }
      if (c.url !== '' && !/^https?:\/\//.test(c.url)) { msg.textContent = 'Address must start with http:// or https://'; return; }
      const fhcUrl = fhc.input.value.trim();
      if (fhcUrl !== '' && !/^https?:\/\//.test(fhcUrl)) { msg.textContent = 'filehostcrawler address must start with http:// or https://'; return; }
      GM_setValue(FHC, fhcUrl);
      GM_setValue(IGN, parsePrefixes(ign.input.value));
      GM_setValue(DLH, parseHosts(dlh.input.value));
      GM_setValue(SORT, sortBox.checked);
      GM_setValue(VRONLY, vrBox.checked);
      { const mine = parsePrefixes(vrMy.input.value).map((x) => vrBase(x).toUpperCase()), not = parsePrefixes(vrNot.input.value).map((x) => vrBase(x).toUpperCase());
        GM_setValue(VRMINE, { vr: uniq(mine.filter((x) => !not.includes(x))), notvr: uniq(not) }); }   // in both: not VR wins
      GM_setValue(TBPOS, posSel.value);
      GM_setValue(DPOS, dposSel.value);
      GM_setValue(ONEXT, Math.max(0, parseInt(nextIn.value, 10) || 0));
      GM_setValue(PAR, Math.min(20, Math.max(1, parseInt(parIn.value, 10) || DEFAULT_PARALLEL)));
      GM_setValue(DLY, Math.min(60000, Math.max(0, parseInt(dlyIn.value, 10) || 0)));
      GM_setValue(QB, c.url === '' ? null : c); // empty address = qBittorrent not configured
      onDone();
    });
    cancel.addEventListener('click', onDone);

    const wrap = mk('div');
    wrap.append(ign.wrap, dlh.wrap, fhc.wrap, sortWrap, posWrap, dposWrap, nextWrap, parWrap, dlyWrap,
                heading('VR'), vrWrap, vrMy.wrap, vrNot.wrap, vrInfo,
                heading('Seen scenes (' + seenCodes().length + ')'), exp, imp, impFuzzy, fileIn, fuzzIn, seenMsg,
                heading('qBittorrent remote access'), url.wrap, user.wrap, pass.wrap, ratio.wrap,
                test, testMsg, msg, save, cancel);
    return wrap;
  }

  // ------------------------------ wanted list UI ------------------------------
  // Last "Check sukebei" results (this tab only): { scene key: { n, open } or { err } }
  const sukeRes = {};
  let sukeMsg = '', sukeBusy = false;
  let openAllLeft = 0; // wanted "Open all" in progress (this tab): tabs still to open
  // Opens the URLs in background tabs, one at a time with the "Delay between requests" setting between two tabs.
  async function openWantedSlowly(urls, onProgress) {
    if (openAllLeft) return;
    // new tabs are inserted right after this one: open in reverse to keep list order left-to-right
    const todo = urls.slice().reverse();
    openAllLeft = todo.length;
    try {
      for (let i = 0; i < todo.length; i++) {
        if (i) await new Promise((res) => setTimeout(res, getDelay()));
        openBg(todo[i]);
        openAllLeft = todo.length - i - 1;
        onProgress();
      }
    } finally { openAllLeft = 0; onProgress(); }
  }
  function wantedPanel() {
    const wrap = mk('div');
    let carry = null; // { msg, input, good } shown in the "Add a scene number" form after the next render()
    let sukeStatus = null; // the "Check sukebei" status line of the current render()
    let refreshOpenAll = null; // updates the "Open all" button of the current render()
    const keyOf = (code) => { const m = LCODE_RE.exec(code || ''); return m ? normKey(m[1], m[2]) : null; };
    // Searches every wanted scene on sukebei (PARALLEL at a time, with the request delay) and opens, for each
    // scene that has torrents, its torrent page (one match) or the search results (several).
    async function checkSukebei(list) {
      if (sukeBusy) return;
      const todo = [], seenK = new Set();
      list.forEach((it) => {
        const code = it.code || codeIn(it.title) || codeIn(it.url), k = keyOf(code);
        if (k && !seenK.has(k)) { seenK.add(k); todo.push({ code: code.toUpperCase(), k }); }
      });
      if (!todo.length) { sukeMsg = 'No scene code in the list.'; render(); return; }
      sukeBusy = true;
      let next = 0, done = 0;
      sukeMsg = 'Checking sukebei… (0/' + todo.length + ')';
      // progress only touches the status line: a full render() would clear what is typed in the forms below
      const progress = () => { sukeMsg = 'Checking sukebei… (' + done + '/' + todo.length + ')'; if (sukeStatus) sukeStatus.textContent = sukeMsg; };
      render();
      const worker = async () => {
        while (next < todo.length) {
          const t = todo[next++];
          sukeRes[t.k] = await sukebeiSearch(t.code);
          done++; progress();
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(getParallel(), todo.length) }, worker));
      } finally { sukeBusy = false; }
      const found = todo.filter((t) => sukeRes[t.k] && sukeRes[t.k].n > 0);
      const errs = todo.filter((t) => sukeRes[t.k] && sukeRes[t.k].err);
      // new tabs are inserted right after this one: open in reverse to keep list order left-to-right
      found.slice().reverse().forEach((t) => openBg(sukeRes[t.k].open));
      sukeMsg = found.length + ' of ' + todo.length + ' found on sukebei' + (found.length ? ' (opened)' : '') + '.' +
                (errs.length ? ' Failed: ' + errs.map((t) => t.code + ' (' + sukeRes[t.k].err + ')').join(', ') : '');
      render();
    }
    function render() {
      wrap.textContent = '';
      refreshOpenAll = null;
      const labelOf = (it) => it.code || codeIn(it.title) || codeIn(it.url) || it.url;
      const list = Object.values(getWanted())
        .sort((a, b) => labelOf(a).localeCompare(labelOf(b), undefined, { numeric: true, sensitivity: 'base' }) || a.t - b.t);
      wrap.appendChild(mk('div', 'font-weight:bold;margin-bottom:6px', '★ Wanted (' + list.length + ')'));
      if (!list.length) wrap.appendChild(mk('div', 'font-size:12px;color:#aaa;margin-bottom:6px',
        'Empty. Use "★ I want" on a scene page, or add a link below.'));
      list.forEach((it) => {
        const row = mk('div', 'display:flex;gap:6px;align-items:center;margin:3px 0');
        const a = mk('a', 'flex:1;font-size:13px;color:#9cf;text-decoration:none;overflow-wrap:anywhere',
          labelOf(it));
        a.href = it.url; a.target = '_blank'; a.rel = 'noopener'; a.title = it.url;
        const x = mk('button', 'padding:0 6px;font:12px Arial,sans-serif;cursor:pointer;border:1px solid #888;' +
          'border-radius:3px;background:#a44;color:#fff', '✖');
        x.title = 'Remove from the list';
        x.addEventListener('click', () => { removeWanted(it.url); render(); });
        // ✎: replace the link in place (only this row changes: a full render() would clear the forms below)
        const ed = mk('button', 'padding:0 6px;font:12px Arial,sans-serif;cursor:pointer;border:1px solid #888;' +
          'border-radius:3px;background:#555;color:#fff', '✎');
        ed.title = 'Replace the link (e.g. by the javlibrary page)';
        ed.addEventListener('click', () => {
          const view = Array.from(row.childNodes);
          const inp = mk('input', 'flex:1;min-width:0;padding:2px 4px;font:12px Arial,sans-serif;background:#fff;color:#000;' +
            'border:1px solid #888;border-radius:3px');
          inp.type = 'text'; inp.value = it.url; inp.title = 'New address for ' + labelOf(it);
          const ok = mk('button', 'padding:0 6px;font:12px Arial,sans-serif;cursor:pointer;border:1px solid #888;' +
            'border-radius:3px;background:#2a8;color:#fff', '✔');
          ok.title = 'Save the new link';
          const no = mk('button', 'padding:0 6px;font:12px Arial,sans-serif;cursor:pointer;border:1px solid #888;' +
            'border-radius:3px;background:#555;color:#fff', '↩');
          no.title = 'Cancel';
          const cancel = () => { row.textContent = ''; row.append(...view); };
          const save = () => {
            const u = inp.value.trim();
            if (!/^https?:\/\//.test(u)) { inp.style.borderColor = '#f66'; inp.title = 'Address must start with http:// or https://'; return; }
            if (normUrl(u) !== normUrl(it.url)) replaceWanted(it.url, u);
            render();
          };
          ok.addEventListener('click', save);
          no.addEventListener('click', cancel);
          inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') save(); else if (ev.key === 'Escape') cancel(); });
          row.textContent = '';
          row.append(inp, ok, no);
          inp.focus(); inp.select();
        });
        row.append(a);
        // result of the last "Check sukebei": ✔ N (link to the torrent / search page), ✗ none, ! error
        const res = sukeRes[keyOf(labelOf(it))];
        if (res) {
          const b = mk('a', 'font-size:11px;padding:0 4px;border-radius:3px;text-decoration:none;white-space:nowrap;' +
            (res.err ? 'background:#a60' : res.n ? 'background:#2a8' : 'background:#555;color:#bbb'),
            res.err ? '!' : res.n ? '✔ ' + res.n : '✗');
          b.title = res.err ? 'sukebei: ' + res.err : res.n ? 'Open on sukebei' : 'Nothing on sukebei';
          if (res.n) { b.href = res.open; b.target = '_blank'; b.rel = 'noopener'; }
          row.append(b);
        }
        row.append(ed, x);
        wrap.appendChild(row);
      });
      if (list.length) {
        const allLabel = () => openAllLeft ? 'Opening… (' + openAllLeft + ' left)' : 'Open all (' + list.length + ')';
        const all = mk('button', BTN + 'background:#c80;margin-top:6px', allLabel());
        all.title = 'Opens every link in background tabs, waiting the "Delay between requests" setting (' + getDelay() +
                    ' ms) between two tabs. On each page, "I want" keeps it in the list, "Close" removes it.';
        all.disabled = !!openAllLeft;
        // progress only touches the button: a full render() would clear what is typed in the forms below
        refreshOpenAll = () => { all.textContent = allLabel(); all.disabled = !!openAllLeft; };
        all.addEventListener('click', () => openWantedSlowly(list.map((it) => it.url), () => refreshOpenAll && refreshOpenAll()));
        wrap.appendChild(all);
        const sk = mk('button', BTN + 'background:#3582f7;margin-top:6px', sukeBusy ? '🔍 Checking…' : '🔍 Check sukebei');
        sk.title = 'Searches every wanted scene on sukebei and opens a tab for each one that has a torrent ' +
                   '(the torrent page, or the search results when there are several)';
        sk.disabled = sukeBusy;
        sk.addEventListener('click', () => checkSukebei(list));
        wrap.appendChild(sk);
        sukeStatus = mk('div', 'font-size:12px;color:#ccc;margin-bottom:4px', sukeMsg);
        wrap.appendChild(sukeStatus);
        // loose regex matching file names of the wanted scenes (copied to the clipboard)
        const rx = mk('button', BTN + 'background:#555;margin-top:6px', 'Copy as regex');
        rx.title = 'Loose regex matching file names of the wanted scenes';
        const rxBox = mk('textarea', 'display:none;width:100%;height:70px;margin-top:4px;background:#fff;color:#000;border:1px solid #888;border-radius:3px;font:11px monospace');
        rxBox.readOnly = true;
        rx.addEventListener('click', async () => {
          const { regex, count } = wantedRegex();
          rxBox.value = regex; rxBox.style.display = 'block'; rxBox.select();
          let ok = false;
          try { await navigator.clipboard.writeText(regex); ok = true; } catch (e) { try { ok = document.execCommand('copy'); } catch (e2) { /* ignore */ } }
          rx.textContent = ok ? '✔ Copied (' + count + ' prefixes)' : 'Copy from the box';
          setTimeout(() => { rx.textContent = 'Copy as regex'; }, 2500);
        });
        const ex = mk('button', BTN + 'background:#555;margin-top:6px', 'Export (A→Z)');
        ex.title = 'Download the wanted list as a text file (code + link)';
        ex.addEventListener('click', () => {
          const n = exportWanted();
          ex.textContent = '✔ ' + n + ' exported';
          setTimeout(() => { ex.textContent = 'Export (A→Z)'; }, 2500);
        });
        wrap.append(ex, rx, rxBox);
      }
      // add by scene number: looks the description page up on the configured sites
      wrap.appendChild(mk('div', 'border-top:1px solid #555;margin:8px 0 2px;padding-top:6px;font-size:12px;color:#9cf', 'Add a scene number'));
      const num = field('Scene numbers, separated by spaces or commas (e.g. SIVR-102)', 'text', '');
      const numMsg = mk('div', 'font-size:12px;color:#fc6');
      const numAdd = mk('button', BTN + 'background:#2a8;margin-top:4px', 'Find, add & open all');
      numAdd.title = 'Looks each scene up, adds it to the list and opens the pages it found in background tabs';
      const addByNumber = async () => {
        const re = new RegExp(LCODE_RE.source, 'g');
        const todo = [], seenK = new Set();
        let m;
        while ((m = re.exec(num.input.value))) {
          const key = normKey(m[1], m[2]);
          if (!seenK.has(key)) { seenK.add(key); todo.push({ key, code: m[1].toUpperCase() + '-' + m[2], url: null }); }
        }
        if (!todo.length) { numMsg.style.color = '#fc6'; numMsg.textContent = 'No scene number found (expected e.g. AP-661)'; return; }
        numAdd.disabled = true; numMsg.style.color = '#ccc';
        let next = 0, done = 0;
        numMsg.textContent = 'Searching… (0/' + todo.length + ')';
        const worker = async () => {
          while (next < todo.length) {
            const t = todo[next++];
            t.url = await findScene(t.key);
            markNF(t.key, t.url);
            t.err = !t.url && errCodes.has(t.key);
            numMsg.textContent = 'Searching… (' + (++done) + '/' + todo.length + ')';
          }
        };
        await Promise.all(Array.from({ length: Math.min(getParallel(), todo.length) }, worker));
        numAdd.disabled = false;
        const ok = todo.filter((t) => t.url), missing = todo.filter((t) => !t.url);
        ok.forEach((t) => addWanted(t.url, t.code));
        // new tabs are inserted right after this one: open in reverse to keep the typed order left-to-right
        ok.slice().reverse().forEach((t) => openBg(t.url));
        // the panel is rebuilt by render(): carry the result message (and the codes to retry) over to the new form
        carry = missing.length
          ? { msg: ok.length + ' opened. Not found: ' + missing.map((t) => t.code + (t.err ? ' (site error)' : '')).join(', '),
              input: missing.map((t) => t.code).join(', ') }
          : { msg: ok.length + ' opened.', input: '', good: true };
        render();
      };
      numAdd.addEventListener('click', addByNumber);
      num.input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') addByNumber(); });
      if (carry) { num.input.value = carry.input; numMsg.textContent = carry.msg; numMsg.style.color = carry.good ? '#6e6' : '#fc6'; carry = null; }
      wrap.append(num.wrap, numMsg, numAdd);
      wrap.appendChild(mk('div', 'border-top:1px solid #555;margin:8px 0 2px;padding-top:6px;font-size:12px;color:#9cf', 'Add a link manually'));
      const url = field('Address (https://…)', 'text', '');
      const msg = mk('div', 'font-size:12px;color:#fc6');
      const add = mk('button', BTN + 'background:#2a8;margin-top:4px', 'Add');
      add.addEventListener('click', () => {
        const u = url.input.value.trim();
        if (!/^https?:\/\//.test(u)) { msg.textContent = 'Address must start with http:// or https://'; return; }
        addWanted(u, codeIn(u));
        render();
      });
      wrap.append(url.wrap, msg, add);
    }
    render();
    return { el: wrap, render };
  }

  // ----------------------- spotted Rapidgator folders UI -----------------------
  function spottedPanel() {
    const wrap = mk('div');
    const MAX_ROWS = 300;
    function render() {
      wrap.textContent = '';
      const list = Object.values(getSpotted()).sort((a, b) => b.first.localeCompare(a.first));   // newest first
      const removed = getRemovedSpotted().length;
      wrap.appendChild(mk('div', 'font-weight:bold;margin-bottom:4px', '📁 Rapidgator folders (' + list.length + ')'));
      wrap.appendChild(mk('div', 'font-size:12px;color:#aaa;margin-bottom:6px',
        'Folder links seen on these pages. Copy them to paste them wherever you need them (one line per folder: link, date, page).'));
      const msg = mk('div', 'font-size:12px;color:#6e6;margin-bottom:4px');
      const copyBtn = (label, allKnown, n, title) => {
        const b = mk('button', BTN + 'background:#2a6f97', label + ' (' + n + ')');
        b.title = title;
        b.disabled = !n;
        b.addEventListener('click', async () => {
          const r = await copySpotted(allKnown);
          msg.textContent = r > 0 ? '✔ Copied ' + r + ' folder link(s).' : r < 0 ? 'Copy failed.' : 'Nothing to copy.';
        });
        return b;
      };
      const clear = mk('button', BTN + 'background:#a44', 'Clear');
      clear.title = 'Empty the list. These folders are not added again when seen later ("Copy all known" still has them).';
      clear.disabled = !list.length;
      clear.addEventListener('click', () => {
        if (!confirm('Remove the ' + list.length + ' folder(s) from the list? They will not be added again.')) return;
        removeSpotted(Object.keys(getSpotted())); render();
      });
      wrap.append(copyBtn('Copy', false, list.length, 'The folders listed below'),
                  copyBtn('Copy all known', true, list.length + removed, 'The folders listed below and the ' + removed + ' you removed from the list'),
                  clear, msg);
      list.slice(0, MAX_ROWS).forEach((it) => {
        const row = mk('div', 'display:flex;gap:6px;align-items:center;margin:3px 0');
        const a = mk('a', 'flex:1;font-size:13px;color:#9cf;text-decoration:none;overflow-wrap:anywhere', it.name);
        a.href = it.url; a.target = '_blank'; a.rel = 'noopener'; a.title = it.url;
        let host = '';
        try { host = new URL(it.page).hostname.replace(/^www\./, ''); } catch (e) { /* no page */ }
        const src = mk('a', 'font-size:11px;color:#aaa;text-decoration:none', host);
        if (it.page) { src.href = it.page; src.target = '_blank'; src.rel = 'noopener'; src.title = 'Seen on ' + it.page + ' (' + it.first.slice(0, 10) + ')'; }
        const x = mk('button', 'padding:0 6px;font:12px Arial,sans-serif;cursor:pointer;border:1px solid #888;' +
          'border-radius:3px;background:#a44;color:#fff', '✖');
        x.title = 'Remove from the list (not added again when seen later)';
        x.addEventListener('click', () => { const all = getSpotted(); removeSpotted(Object.keys(all).filter((k) => all[k].url === it.url)); render(); });
        row.append(a, src, x);
        wrap.appendChild(row);
      });
      if (list.length > MAX_ROWS) wrap.appendChild(mk('div', 'font-size:12px;color:#aaa', '… and ' + (list.length - MAX_ROWS) + ' older (Copy includes them).'));
    }
    render();
    return { el: wrap, render };
  }

  // --------------------- toolbar (every list page, position is a setting) ---------------------
  // Returns the buttons; callers attach behaviour to openAll / hide.
  // `mount`: an element of the page to put the toolbar in (inline, its panels open below it) instead of the fixed
  // position of the setting (filehostcrawler: a fixed bar would cover the page's own header).
  // `pageFilters`: the page has its own filters (filehostcrawler: Unseen only, VR only): no "Hide checked" / "VR only"
  // buttons, `hide` is null.
  function makeToolbar(withNext, mount, pageFilters) {
    const [vert, horiz] = mount ? ['top', 'left'] : getToolbarPos().split('-');   // 'top'|'bottom', 'left'|'center'|'right'
    const hCss = horiz === 'center' ? 'left:50%;transform:translateX(-50%);width:max-content;max-width:calc(100vw - 16px);'
                                    : horiz + ':8px;';
    const { host, root } = shadowUI(mount ? 'display:inline-block;position:relative;vertical-align:middle;z-index:20;'
                                          : 'display:block;position:fixed;' + vert + ':8px;' + hCss + 'z-index:2147483647;');
    const side = horiz === 'left' ? 'flex-start' : horiz === 'center' ? 'center' : 'flex-end';
    // bottom positions: the bar stays at the screen edge and the panels open above it
    const col = mk('div', 'display:flex;flex-direction:' + (vert === 'top' ? 'column' : 'column-reverse') +
      ';align-items:' + side + ';gap:4px');
    const bar = mk('div', 'display:flex;gap:6px;flex-wrap:wrap;justify-content:' + side);
    const TB_BTN = 'padding:5px 10px;font:bold 13px Arial,sans-serif;color:#fff;border:0;border-radius:4px;' +
      'cursor:pointer;margin:0;box-shadow:0 1px 4px #0006';
    const bb = (text, bg, title) => { const b = mk('button', TB_BTN + ';background:' + bg, text); if (title) b.title = title; return b; };
    const openAll = bb('Open all unchecked', '#2a8');
    const nextCount = getOpenNext();
    const openNext = withNext && nextCount ? bb('Open next ' + nextCount, '#2a8', 'Opens the next ' + nextCount + ' unseen scenes, following the next pages if needed') : null;
    const hide = pageFilters ? null : bb('', '#3582f7');
    const vrBtn = pageFilters ? null : bb(vrOnly() ? '✓ VR only' : 'VR only', vrOnly() ? '#c33' : '#555',
      vrOnly() ? 'Showing VR scenes only (studios not known stay, with a "VR? yes / no" chooser). Click to show every scene.'
               : 'Click to show VR scenes only');
    if (vrBtn) vrBtn.addEventListener('click', () => { GM_setValue(VRONLY, !vrOnly()); location.reload(); });
    const wanted = bb('★ Wanted', '#c80', 'Scenes marked "I want"');
    const spotted = bb('📁 Folders', '#2a6f97', 'Rapidgator folder links seen on these pages');
    const gear = bb('⚙', '#555', 'Settings (qBittorrent, ignored prefixes, toolbar position…)');
    // javlibrary: shortcut to the "VR, last N days" search (a link, so a middle click opens it in a new tab)
    let vrRecent = null;
    if (/(^|\.)javlibrary\.com$/.test(location.hostname)) {
      const lang = (/^\/([a-z]{2})\//.exec(location.pathname) || [])[1] || 'en';
      vrRecent = mk('a', TB_BTN + ';background:#6a4bc4;text-decoration:none;display:inline-block', 'VR, last ' + JAVLIB_RECENT_DAYS + ' days');
      vrRecent.href = location.origin + '/' + lang + '/search.php#vr-recent';
      vrRecent.title = 'New search: Genre = VR, released in the last ' + JAVLIB_RECENT_DAYS + ' days (by month)';
    }
    bar.append(openAll, ...(openNext ? [openNext] : []), ...(pageFilters ? [] : [hide, vrBtn]), wanted, spotted, ...(vrRecent ? [vrRecent] : []), gear);
    const below = mk('div', 'display:flex;flex-direction:column;align-items:' + side + ';gap:4px' +
      (mount ? ';position:absolute;top:100%;left:0;margin-top:4px' : ''));
    col.append(bar, below);
    root.appendChild(col);

    let gearPanel = null, wantPanel = null, wp = null, spotPanel = null, sp = null;
    const label = () => { wanted.textContent = '★ Wanted (' + Object.keys(getWanted()).length + ')'; };
    label();
    const spotLabel = () => { spotted.textContent = '📁 Folders (' + Object.keys(getSpotted()).length + ')'; };
    spotLabel();
    spotted.addEventListener('click', () => {
      if (spotPanel) { spotPanel.remove(); spotPanel = null; sp = null; return; }
      sp = spottedPanel();
      spotPanel = mk('div', PANEL);
      spotPanel.appendChild(sp.el);
      below.appendChild(spotPanel);
    });
    gear.addEventListener('click', () => {
      if (gearPanel) { gearPanel.remove(); gearPanel = null; return; }
      gearPanel = mk('div', PANEL);
      gearPanel.appendChild(mk('div', 'font-weight:bold;margin-bottom:6px', 'Settings'));
      gearPanel.appendChild(configForm(() => location.reload())); // reload so new settings apply
      below.appendChild(gearPanel);
    });
    wanted.addEventListener('click', () => {
      if (wantPanel) { wantPanel.remove(); wantPanel = null; wp = null; return; }
      wp = wantedPanel();
      wantPanel = mk('div', PANEL);
      wantPanel.appendChild(wp.el);
      below.appendChild(wantPanel);
    });
    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(WANT, () => { label(); if (wp) wp.render(); });
      GM_addValueChangeListener(SPOT, () => { spotLabel(); if (sp) sp.render(); });
    }
    (mount || document.body).appendChild(host);
    return { openAll, openNext, hide };
  }

  // ------------- javlibrary search page: "VR, last N days" (Combination Search) -------------
  // The Release Date Filter only has year and month, so "the last N days" becomes: from the month of
  // (today - N days) to this month. That is one month, or two when the N days cross the 1st of the month.
  const recentMonths = (days, now) => {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days);
    return { sy: from.getFullYear(), sm: from.getMonth() + 1, ey: now.getFullYear(), em: now.getMonth() + 1 };
  };
  // Fills the site's own form like a user would (click the genre block, pick the 4 date selects), then clicks its
  // Submit button: the site posts the search and opens the result page itself. Returns an error message, or ''.
  function javlibRecentSearch() {
    const block = document.querySelector('#genre_filter .multiselectblock > .block[value="' + JAVLIB_RECENT_GENRE + '"]');
    if (!block) return 'genre ' + JAVLIB_RECENT_GENRE + ' is not in the Genre Filter';
    // the site doesn't check for duplicates: only add the genre if it isn't already a filter
    if (!document.querySelector('#genre_filter .filters [id="genre_' + JAVLIB_RECENT_GENRE + '"]')) block.click();
    const r = recentMonths(JAVLIB_RECENT_DAYS, new Date());
    for (const [id, v] of [['start_year', r.sy], ['start_month', r.sm], ['end_year', r.ey], ['end_month', r.em]]) {
      const sel = document.getElementById(id);
      if (!sel) return '#' + id + ' not found';
      sel.value = String(v);
      if (sel.value !== String(v)) return '#' + id + ' has no option ' + v;   // e.g. a year the site doesn't list yet
    }
    const go = document.querySelector('input.combosearch');
    if (!go) return 'Submit button not found';
    go.click();
    return '';
  }
  // Button at the toolbar position. With "#vr-recent" at the end of the URL (a bookmark), it runs by itself.
  function javlibSearchPage() {
    const [vert, horiz] = getToolbarPos().split('-');
    const hCss = horiz === 'center' ? 'left:50%;transform:translateX(-50%);' : horiz + ':8px;';
    const { host, root } = shadowUI('display:block;position:fixed;' + vert + ':8px;' + hCss + 'z-index:2147483647;');
    const r = recentMonths(JAVLIB_RECENT_DAYS, new Date());
    const ym = (y, m) => y + '-' + pad(m, 2);
    const btn = mk('button', 'padding:5px 10px;font:bold 13px Arial,sans-serif;color:#fff;border:0;border-radius:4px;' +
      'cursor:pointer;margin:0;box-shadow:0 1px 4px #0006;background:#2a8', 'VR, last ' + JAVLIB_RECENT_DAYS + ' days');
    btn.title = 'Combination search: Genre = VR, Release Date = ' + ym(r.sy, r.sm) + ' to ' + ym(r.ey, r.em) +
      ' (the filter only has months), then Submit. Needs to be logged in.';
    const run = () => {
      const err = javlibRecentSearch();
      if (err) { btn.textContent = '✖ ' + err; btn.style.background = '#a33'; }
    };
    btn.addEventListener('click', run);
    root.appendChild(btn);
    document.body.appendChild(host);
    if (location.hash === '#vr-recent') {
      // Drop the hash from this tab's history entry, so "Back" from the results doesn't run the search again.
      history.replaceState(null, '', location.pathname + location.search);
      // The site binds its handlers right after it turns #accordion into a jQuery UI accordion: wait for that (max 10 s).
      const t0 = Date.now();
      const wait = setInterval(() => {
        if (document.querySelector('#accordion.ui-accordion')) { clearInterval(wait); run(); }
        else if (Date.now() - t0 > 10000) { clearInterval(wait); btn.textContent += ' (page not ready, click to retry)'; }
      }, 200);
    }
  }

  // ----------------- single-scene page box (position is a setting, shadow DOM) -----------------
  // info: { magnet, torrent, view } or null.  want: show "★ I want".
  // links: file-host links found in the page's comments (optional), offered through a "Copy links" button.
  // decide: the links include Rapidgator files remembered from filehostcrawler: copying them is a decision, like
  // "➕ qBittorrent" (the scene becomes seen, leaves the wanted list, and the tab closes).
  function detailBox({ code, info, want, links, decide }) {
    const { host, root } = shadowUI('display:block;' + posCss(getDetailPos(), 10) + 'z-index:2147483647;');
    const box = mk('div', 'background:#222;color:#fff;padding:8px 10px;border-radius:6px;font:13px Arial,sans-serif;' +
      'box-shadow:0 2px 8px #0008;min-width:340px;max-width:90vw');
    root.appendChild(box);
    // Browsers only let a script close tabs it opened (tabs opened by the script / its links qualify).
    const closeTab = () => {
      window.close();
      setTimeout(() => { if (!window.closed) alert('The browser refused to close this tab (it was not opened by the script).'); }, 300);
    };
    // Any decision (download, interested, not interested) marks the scene as seen.
    // (a download or "I want" also takes it off the not-interested list; "Not interested" puts it back after this)
    const markSeen = () => { const m = /^(.+)-(\d+)$/.exec(code); if (m) markOpened(normKey(m[1], m[2])); setNotInterested(code, false); };

    let status = '', fhcNote = '', formOpen = false;   // fhcNote: the filehostcrawler query ("Asking…", "no answer")
    function render(showForm) {
      formOpen = !!showForm;
      box.textContent = '';
      box.appendChild(mk('div', 'font-weight:bold;margin-bottom:6px', code));
      if (showForm) { box.appendChild(configForm(() => render(false))); return; }
      const cfg = GM_getValue(QB, null);
      const configured = !!(cfg && cfg.url);
      const BIG = 'padding:10px 14px;font-size:16px;font-weight:bold;text-align:center;color:#fff;' +
        'border-radius:4px;text-decoration:none;cursor:pointer;flex:1;white-space:nowrap;';
      const bigRow = mk('div', 'display:flex;gap:6px;margin-bottom:6px');
      if (info && configured && (info.magnet || info.torrent)) {
        // qBittorrent configured: one button sends it, no need for the raw torrent/magnet links
        const qb = mk('a', BIG + 'background:#2a8', '➕ qBittorrent');
        qb.href = '#';
        // after a successful add, close this tab (after a short pause so you see the ✔)
        wireQb(qb, '➕ qBittorrent', () => info, () => { markSeen(); setTimeout(closeTab, 800); });
        bigRow.appendChild(qb);
      } else if (info) {
        // no qBittorrent: big Torrent / Magnet buttons
        const dl = (text, url, bg) => {
          if (!url) return;
          const a = mk('a', BIG + 'background:' + bg, text);
          a.href = url;
          a.addEventListener('click', markSeen);
          bigRow.appendChild(a);
        };
        dl('⬇ Torrent', info.torrent, '#3582f7');
        dl('🧲 Magnet', info.magnet, '#3582f7');
      }
      // "I want" is only offered when there is no torrent/magnet (or remembered Rapidgator file) to download
      // (an already wanted page keeps its "Keep" button)
      const hasLink = !!(info && (info.magnet || info.torrent)) || !!(decide && links && links.length);
      if (want && (!hasLink || isWanted(location.href))) {
        const w = mk('a', BIG + 'background:#c80', isWanted(location.href) ? '★ Keep' : '★ I want');
        w.href = '#';
        w.addEventListener('click', (ev) => {
          ev.preventDefault();
          addWanted(location.href, code);
          markSeen();
          w.textContent = '★ Added';
          setTimeout(closeTab, 500);
        });
        bigRow.appendChild(w);
      }
      const close = mk('a', BIG + 'background:#a44', '✖ Not interested');
      close.href = '#';
      // Marks the scene as seen and not interested, removes it from the wanted list if it was there, and closes the tab.
      close.addEventListener('click', (ev) => { ev.preventDefault(); markSeen(); setNotInterested(code, true); removeWanted(location.href); removeWantedCode(code); closeTab(); });
      bigRow.appendChild(close);
      box.appendChild(bigRow);

      // download links found in the comments: one button copies them (one per line, ready for JDownloader)
      if (links && links.length) {
        const cRow = mk('div', 'display:flex;gap:6px;margin-bottom:6px');
        const label = '📋 Copy ' + (links.length > 1 ? links.length + ' links' : 'link');
        const cp = mk('a', BIG + 'background:#6a4bc4', label);
        cp.href = '#';
        cp.title = (decide ? 'Copies the links, marks the scene seen and closes this tab:\n' : '') + links.join('\n');
        cp.addEventListener('click', async (ev) => {
          ev.preventDefault();
          const text = links.join('\n');
          let ok = false;
          try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
            const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
            try { ok = document.execCommand('copy'); } catch (e2) { /* ignore */ }
            ta.remove();
          }
          cp.textContent = ok ? '✔ Copied' : '✗ Copy failed';
          if (ok && decide) { markSeen(); removeWanted(location.href); removeWantedCode(code); setTimeout(closeTab, 800); return; }
          setTimeout(() => { cp.textContent = label; }, 2500);
        });
        cRow.appendChild(cp);
        box.appendChild(cRow);
      }

      // no torrent / magnet on this page: second line with a shortcut to search the scene on sukebei
      if (!hasLink) {
        const sRow = mk('div', 'display:flex;gap:6px;margin-bottom:6px');
        const sk = mk('a', BIG + 'background:#3582f7', '🔍 Search on sukebei');
        sk.href = 'https://sukebei.nyaa.si/?f=0&c=0_0&q=' + encodeURIComponent(code);
        sk.target = '_blank'; sk.rel = 'noopener';
        sRow.appendChild(sk);
        box.appendChild(sRow);
      }

      if (status) box.appendChild(mk('div', 'font-size:11px;color:#aaa;margin-bottom:4px', status));
      if (fhcNote) box.appendChild(mk('div', 'font-size:11px;color:#aaa;margin-bottom:4px', fhcNote));

      if (info) {
        const cfgBtn = mk('a', BTN + 'background:#555;font-size:11px;padding:2px 6px', configured ? '⚙' : '⚙ Configure qBittorrent');
        cfgBtn.href = '#';
        cfgBtn.title = 'Configure qBittorrent remote access';
        cfgBtn.addEventListener('click', (ev) => { ev.preventDefault(); render(true); });
        box.appendChild(cfgBtn);
      }
    }
    render(false);
    document.body.appendChild(host);
    // Lets the caller refresh the box later (e.g. once more comment pages have been scanned).
    return {
      update(o) {
        if ('info' in o) info = o.info;
        if ('links' in o) links = o.links;
        if (o.addLinks) links = uniq((links || []).concat(o.addLinks));
        if ('decide' in o) decide = o.decide;
        if ('fhcNote' in o) fhcNote = o.fhcNote;
        if ('status' in o) status = o.status;
        if (!formOpen) render(false); // don't close the settings form the user is editing
      },
    };
  }

  // ---------------------- listing sites: hide seen / open all ----------------------
  function listMode(ls, items) {
    const hideKey = 'hideSeen:' + ls.domain;
    const st = document.createElement('style');
    st.textContent = '.sil-l-seen{opacity:.4} body.sil-l-hide .sil-l-seen{display:none !important}' +
      '.sil-l-badge{display:inline-block;margin-right:4px;padding:0 4px;font:11px Arial,sans-serif;color:#555;' +
      'background:#eee;border:1px solid #ccc;border-radius:3px}' +
      '.sil-l-badge.sil-l-want{color:#fff;background:#c80;border-color:#a60;font-weight:bold}' +
      'a.sil-l-info{margin-right:6px;padding:0 5px;border:1px solid #888;border-radius:3px;text-decoration:none;' +
      'background:#eef;color:#225 !important;font:bold 14px Arial,sans-serif;cursor:pointer}' +
      'a.sil-l-info.sil-nf{background:#fee;color:#a55 !important;border-color:#dbb;font-size:9px;font-weight:normal}';
    document.head.appendChild(st);
    const { openAll, openNext, hide } = makeToolbar(true);
    // the element holding the scene's link: the title itself, or (linkSelf) the whole item
    const linkEl = (el, t) => (ls.linkSelf ? el : ls.linkSel ? el.querySelector(ls.linkSel) : t);
    // first title element that is not one of our own ℹ links (those sit next to the title and have href="#")
    const isOurs = (x) => x.classList.contains('sil-l-info') || (x.tagName === 'A' && /^#?$/.test(x.getAttribute('href') || '#'));
    const findTitle = (el) => [...el.querySelectorAll(ls.title)].find((x) => !isOurs(x)) || null;
    const entries = items.map((el) => {
      let t = findTitle(el);
      const a = t && linkEl(el, t);
      if (!a) t = null; // no title or no link: not a usable scene
      const m = t && LCODE_RE.exec(t.textContent + ' ' + (t.getAttribute('title') || ''));
      return { el, t, a, key: m ? normKey(m[1], m[2]) : null, badge: null };
    });
    // ℹ link before each title: finds the scene's description page (same lookup as on sukebei)
    entries.forEach((e) => {
      if (!e.key || !e.t) return;
      const [kp, kn] = e.key.split('-');
      if (getIgnored().includes(kp.toUpperCase())) return;
      const link = document.createElement('a');
      link.className = 'sil-l-info'; link.href = '#'; link.textContent = 'ℹ';
      // long ids (e.g. "AV-1399778673") can't be found on the lookup sites: the scene page of this site is the info page
      if (kn.length > 6) {
        link.href = e.a.href; link.target = '_blank'; link.rel = 'noopener';
        link.title = 'Open the scene page ' + e.key.toUpperCase();
        e.t.insertAdjacentElement('beforebegin', link);
        return;
      }
      link.title = 'Find info for ' + e.key.toUpperCase();
      if (vrOnly()) { e.vrq = vrChooser(kp); e.t.insertAdjacentElement('beforebegin', e.vrq); }
      const paintInfo = () => { const nf = !!getNF()[e.key]; link.classList.toggle('sil-nf', nf); link.textContent = nf ? 'ℹ✗' : 'ℹ'; };
      paintInfo();
      let busy = false;
      link.addEventListener('click', async (ev) => {
        ev.preventDefault(); ev.stopPropagation();
        if (busy) return;
        busy = true;
        const tab = window.open('about:blank', '_blank'); // inside the click, so popup blockers allow it
        link.textContent = '…';
        const found = await findScene(e.key, (name) => { link.title = 'Trying ' + name + '…'; });
        markNF(e.key, found);
        paintInfo();
        if (tab) tab.location.href = found || 'https://www.google.com/search?q=' + encodeURIComponent(e.key);
        busy = false;
      });
      e.t.insertAdjacentElement('beforebegin', link);
    });
    const seenSet = () => new Set(Object.keys(getOpened()).map((c) => { const [p, n] = c.split('-'); return normKey(p, n); }));
    // keys of the wanted scenes (by the code saved with each entry, or found in its URL)
    const wantedKeys = () => new Set(Object.values(getWanted()).map((w) => {
      const m = LCODE_RE.exec(w.code || codeIn(w.url)); return m ? normKey(m[1], m[2]) : null;
    }).filter(Boolean));
    function apply() {
      const seen = seenSet(), want = wantedKeys();
      let n = 0;
      entries.forEach((e) => {
        // wanted scenes keep full visibility (never greyed out or hidden) and get a ★ badge
        const wanted = !!(e.t && ((e.key && want.has(e.key)) || isWanted(e.a.href)));
        const isSeen = !wanted && !!(e.key && seen.has(e.key));
        const nvr = !wanted && !isSeen && notVr(e.key);            // "VR only": treated like a seen scene
        const is = isSeen || nvr;
        e.el.classList.toggle('sil-l-seen', is);
        if (is) n++;
        if (e.vrq) e.vrq.style.display = askVr(e.key) ? '' : 'none';
        const text = wanted ? '★ wanted' : isSeen ? '✓ seen' : nvr ? 'not VR' : '';
        if (text && e.t) {
          if (!e.badge) { e.badge = document.createElement('span'); e.t.parentNode.insertBefore(e.badge, e.t); }
          e.badge.className = 'sil-l-badge' + (wanted ? ' sil-l-want' : '');
          e.badge.textContent = text;
        } else if (!text && e.badge) { e.badge.remove(); e.badge = null; }
      });
      const h = GM_getValue(hideKey, true);
      document.body.classList.toggle('sil-l-hide', h);
      hide.textContent = (h ? 'Show seen' : 'Hide seen') + ' (' + n + ')';
    }
    hide.addEventListener('click', () => { GM_setValue(hideKey, !GM_getValue(hideKey, true)); apply(); });
    openAll.addEventListener('click', () => {
      const seen = seenSet();
      const todo = entries.filter((e) => e.key && e.t && e.a.getAttribute('href') && !/^#/.test(e.a.getAttribute('href')) && !seen.has(e.key) && !notVr(e.key) && e.el.offsetParent !== null);
      if (!todo.length) { alert('Nothing unchecked to open.'); return; }
      if (getSortAlpha()) todo.sort((x, y) => x.key.localeCompare(y.key, undefined, { numeric: true }));
      todo.reverse(); // new tabs are inserted right after this one
      todo.forEach((e) => openBg(e.a.href));
    });
    // "Open next N": unseen scenes of this page first, then of the following pages (/page/2/, /page/3/...).
    // From page 1, it resumes a few pages before the last page it picked from last time (remembered per listing).
    const pageOf = (href) => {
      if (ls.pageParam) return parseInt(new URL(href).searchParams.get(ls.pageParam), 10) || 1; // "?page=N"
      const m = /\/page\/(\d+)\/?$/.exec(new URL(href).pathname); return m ? parseInt(m[1], 10) : 1;
    };
    const listBase = (u) => {
      let path = u.pathname.replace(/\/page\/\d+\/?$/, '/').replace(/\/?$/, '/');
      if (path === '/' && /myjavbay\.com$/.test(u.hostname)) path = '/index.php/';
      return path;
    };
    const pageUrl = (href, n) => {
      const u = new URL(href);
      if (ls.pageParam) { if (n > 1) u.searchParams.set(ls.pageParam, n); else u.searchParams.delete(ls.pageParam); u.hash = ''; return u.href; }
      u.pathname = listBase(u) + (n > 1 ? 'page/' + n + '/' : '');
      u.hash = '';
      return u.href;
    };
    const memKey = () => {
      const u = new URL(location.href);
      if (ls.pageParam) { u.searchParams.delete(ls.pageParam); u.searchParams.sort(); return u.hostname + u.pathname + u.search; }
      return u.hostname + listBase(u);
    };
    const LIMIT = getOpenNext();
    let busyNext = false;
    if (openNext) openNext.addEventListener('click', async () => {
      if (busyNext) return;
      busyNext = true;
      const label = openNext.textContent;
      try {
        const seen = seenSet(), want = wantedKeys();
        const picked = [], keys = new Set();
        const cur = pageOf(location.href);
        let lastPickPage = 0;
        const consider = (key, href, page) => {
          if (picked.length >= LIMIT || !key || !href || keys.has(key)) return;
          if (seen.has(key) || want.has(key) || isWanted(href) || notVr(key)) return;
          keys.add(key); picked.push({ key, href }); lastPickPage = Math.max(lastPickPage, page);
        };
        entries.forEach((e) => { if (e.el.offsetParent !== null && e.t) consider(e.key, e.a.href, cur); });
        // from page 1, skip the pages that were already worked through last time
        const mem = GM_getValue(LASTP, {})[memKey()] || 0;
        let page = cur + 1;
        if (cur === 1 && mem - RESUME_BACK_PAGES > page) page = mem - RESUME_BACK_PAGES;
        const firstPage = page;
        let fetched = 0, stop = '';
        while (picked.length < LIMIT && fetched < 40) {
          openNext.textContent = (page === firstPage && firstPage > cur + 1 ? 'Resuming at page ' : 'Page ') + page +
                                 '… (' + picked.length + '/' + LIMIT + ')';
          const url = pageUrl(location.href, page);
          // A pause between pages (the "Delay between requests" setting), then a normal same-origin request with the
          // page's cookies: Cloudflare sites (javlibrary...) answer 403 to GM_xmlhttpRequest and to fast series of requests.
          if (fetched) await new Promise((res) => setTimeout(res, getDelay()));
          const r = await sameGet(url);
          fetched++;
          if (r.status !== 200) { stop = r.status === 404 ? 'No more pages.' : 'Page ' + page + ' failed (HTTP ' + r.status + ').'; break; }
          const doc = new DOMParser().parseFromString(r.text, 'text/html');
          const els = [...doc.querySelectorAll(ls.item)];
          if (!els.length) { stop = 'No more pages.'; break; }
          els.forEach((el) => {
            const t = findTitle(el);
            const m = t && LCODE_RE.exec(t.textContent + ' ' + (t.getAttribute('title') || ''));
            const a = t && linkEl(el, t);
            if (m && a) consider(normKey(m[1], m[2]), new URL(a.getAttribute('href'), url).href, page);
          });
          page++;
        }
        if (lastPickPage) { // remember where we got to (from page 1 this is authoritative, otherwise keep the furthest)
          const all = GM_getValue(LASTP, {});
          all[memKey()] = cur === 1 ? lastPickPage : Math.max(all[memKey()] || 0, lastPickPage);
          GM_setValue(LASTP, all);
        }
        if (!picked.length) { alert('Nothing unseen to open.' + (stop ? ' ' + stop : '')); return; }
        if (picked.length < LIMIT && stop) alert('Only ' + picked.length + ' unseen scenes found. ' + stop);
        if (getSortAlpha()) picked.sort((x, y) => x.key.localeCompare(y.key, undefined, { numeric: true }));
        picked.reverse(); // new tabs are inserted right after this one
        picked.forEach((e) => openBg(e.href));
      } finally {
        openNext.textContent = label;
        busyNext = false;
      }
    });
    window.addEventListener('focus', apply);
    document.addEventListener('visibilitychange', apply);
    if (typeof GM_addValueChangeListener === 'function') [KEY, WANT, VRMINE, VR18].forEach((k) => GM_addValueChangeListener(k, apply));
    apply();
  }

  // HTTP GET through the userscript manager (cross-origin), used for the site lookups.
  const get = (url, headers) => new Promise((resolve) => {
    GM_xmlhttpRequest({
      method: 'GET', url, timeout: TIMEOUT_MS, headers: headers || {},
      onload: (r) => resolve({ status: r.status, text: r.responseText || '', url: r.finalUrl || url }),
      onerror: () => resolve({ status: 0, text: '' }),
      ontimeout: () => resolve({ status: 0, text: '' }),
    });
  });

  // Asks filehostcrawler (address in the "⚙" form) for the Rapidgator links of one scene ("3DSVR-0949"): its
  // videos, files marked not working left out. Returns [] when it has none, null when it is not set or didn't answer.
  // (Long timeout: each request reads every file the server knows, ~2 s, one at a time: 20 tabs opened at once wait
  // for each other; and after a quiet time the server reads its file lists again, 15-20 s.)
  function fhcSceneFiles(code) {
    const base = getFhc(), m = LCODE_RE.exec(code || '');
    if (!base || !m) return Promise.resolve(null);
    const n = parseInt(m[2], 10), want = m[1].toUpperCase() + '-' + pad(n, 3);   // the server's form: "3DSVR-949"
    const rx2 = '(?<![A-Za-z])(' + m[1] + '.*(?<!\\d)0*' + n + '(?!\\d))';
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET', timeout: 120000,
        url: base + '/api/files?' + new URLSearchParams({ rx2, type: 'video', nw: 'hide', sort: 'file', dir: 'asc', limit: 2000 }),
        onload: (r) => {
          if (r.status !== 200) { resolve(null); return; }
          try { resolve(uniq(JSON.parse(r.responseText).items.filter((x) => (x.code || '').toUpperCase() === want).map((x) => x.url))); }
          catch (e) { resolve(null); }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  // Per-site throttle: waits until the global delay setting has passed since the last request to that site.
  // (Declared here, before the listing-site branch returns: the wanted panel uses it on every site.)
  const lastReq = {};
  async function throttle(site) {
    const wait = (lastReq[site.name] || 0) + getDelay() - Date.now();
    lastReq[site.name] = Date.now() + Math.max(0, wait); // reserve the slot so concurrent lookups queue up
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
  }

  // Searches sukebei for one scene code. Only results whose title holds the code (fuzzy on leading zeros) count.
  // Returns { n: matching torrents, open: page to open (the torrent's page if only one, else the search) } or { err }.
  const SUKEBEI = { name: 'sukebei' };
  const sukebeiSearchUrl = (code) => 'https://sukebei.nyaa.si/?f=0&c=0_0&q=' + encodeURIComponent(code);
  async function sukebeiSearch(code) {
    const url = sukebeiSearchUrl(code);
    await throttle(SUKEBEI);
    const r = await get(url);
    if (r.status !== 200) return { err: r.status ? 'HTTP ' + r.status : 'no response' };
    const doc = new DOMParser().parseFromString(r.text, 'text/html');
    if (!doc.querySelector('table.torrent-list') && BLOCK_RE.test(r.text.slice(0, 3000))) return { err: 'anti-bot page' };
    const re = codeRegex(code);
    const hits = [...doc.querySelectorAll('table.torrent-list tbody tr td[colspan="2"] a:not(.comments)')]
      .filter((a) => re.test(a.textContent));
    return { n: hits.length, open: hits.length === 1 ? new URL(hits[0].getAttribute('href'), url).href : url };
  }

  // Same-origin GET with the page's own cookies / referrer (a real browser request, unlike GM_xmlhttpRequest).
  const sameGet = async (url) => {
    try { const r = await fetch(url, { credentials: 'include' }); return { status: r.status, text: await r.text(), url: r.url }; }
    catch (e) { return { status: 0, text: '' }; }
  };

  // ---- site error reporting: a toast in the corner (one per site + error, with a counter) ----
  // cooldown shared by every tab (stored): { siteName: timestamp until which it is skipped }
  const CD = 'siteCooldown';
  const coolingUntil = (name) => (GM_getValue(CD, {})[name] || 0);
  const startCooldown = (name) => { const c = GM_getValue(CD, {}); c[name] = Date.now() + COOLDOWN_MS; GM_setValue(CD, c); };
  const errCodes = new Set(); // codes whose lookup hit a site error: not recorded as "not found"
  const markNF = (code, found) => {
    if (found) { errCodes.delete(code); setNF(code, false); return; }
    if (errCodes.has(code)) return; // a site failed: the scene may exist, don't remember it as not found
    setNF(code, true);
  };
  const toasts = {};
  let toastBox = null;
  function siteError(site, status, detail) {
    const why = status === 0 ? 'no response (timeout / connection refused)'
      : status === 429 ? 'rate limited (HTTP 429)'
      : status === 403 ? 'access denied (HTTP 403)'
      : status === 200 ? (detail || 'anti-bot / captcha page')
      : 'HTTP ' + status;
    const key = site + '|' + why;
    if (!toastBox) {
      const ui = shadowUI('display:block;position:fixed;bottom:8px;right:8px;z-index:2147483647;');
      toastBox = mk('div', 'display:flex;flex-direction:column;gap:4px;align-items:flex-end');
      ui.root.appendChild(toastBox);
      document.body.appendChild(ui.host);
    }
    let t = toasts[key];
    if (!t) {
      const el = mk('div', 'max-width:360px;background:#a33;color:#fff;padding:8px 10px;border-radius:6px;' +
        'font:13px Arial,sans-serif;box-shadow:0 2px 8px #0008;cursor:pointer');
      el.title = 'Click to dismiss';
      t = toasts[key] = { el, n: 0 };
      el.addEventListener('click', () => { el.remove(); delete toasts[key]; });
      toastBox.appendChild(el);
    }
    t.n++;
    t.el.textContent = '⚠ ' + site + ': ' + why + (t.n > 1 ? ' (x' + t.n + ')' : '') +
      '. Your IP may be blocked or limited: skipping this site for ' + Math.round(COOLDOWN_MS / 60000) + ' min, trying the others.';
  }
  const BLOCK_RE = /just a moment|cf-chrome|captcha|access denied|attention required|too many requests/i;

  migrateOpened();
  if (vrOnly()) fetchVr(getFhc(), false);

  // ================= filehostcrawler web UI: the Files tab (Rapidgator files) =================
  // Like sukebei, but the rows are Rapidgator files: an ℹ link before each scene code looks the description page up
  // and remembers every Rapidgator link of the scene (the page's Videos / All files choice, files marked not working
  // left out), so the description page offers "📋 Copy N links". The table is rebuilt by the page at every search,
  // sort and page change: rows are decorated again each time.
  const isFhcPage = () => document.title.trim() === 'filehostcrawler' && !!document.getElementById('filesBody');
  function fhcMode() {
    const body = document.getElementById('filesBody');
    const bars = document.querySelectorAll('#t-files .bar');
    if (GM_getValue(FHC, null) === null) GM_setValue(FHC, location.origin);   // first visit: scene pages can ask this server
    // Exchange with the server: it gets the wanted, seen, not-interested and not-found lists (and your VR / not VR
    // studios) for its Files tab filters ("Unseen only", "VR only"; wanted scenes first): the server leaves the checked scenes
    // out of its pages, so they are full. Sent now and at every change made in any tab;
    // this script gets its VR studio list (from the r18.dev database).
    let pushTimer = null, pushedOnce = false;
    const pushLists = async () => {
      const wanted = Object.values(getWanted()).map((it) => ({ code: it.code || codeIn(it.title) || codeIn(it.url) || '', url: it.url })).filter((x) => x.code);
      const m = getVrMine();
      try {
        const r = await fetch('/api/triage', { method: 'POST', headers: { 'X-Filehostcrawler': '1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ wanted, not_interested: Object.keys(GM_getValue(NI, {})).map((k) => k.toUpperCase()),
                                 seen: Object.keys(getOpened()).map((k) => k.toUpperCase()),
                                 not_found: Object.keys(getNF()).map((k) => k.toUpperCase()), vr: m.vr, notvr: m.notvr }) });
        if (r.ok && !pushedOnce) {                 // first sync: show the list again with the new filters
          pushedOnce = true;
          const unseen = document.getElementById('qUnseen');
          if (unseen) unseen.dispatchEvent(new Event('change'));
        }
      } catch (e) { /* the server is older or down: no filters, nothing else changes */ }
    };
    pushLists();
    if (typeof GM_addValueChangeListener === 'function') [WANT, NI, KEY, NF, VRMINE].forEach((k) => GM_addValueChangeListener(k, () => {
      clearTimeout(pushTimer); pushTimer = setTimeout(pushLists, 1500);
    }));
    fetchVr(location.origin, true);
    const st = document.createElement('style');
    st.textContent = `
      a.sil-link { margin-right:6px; padding:0 5px; border:1px solid #888; border-radius:3px; text-decoration:none;
                   background:#eef; color:#225 !important; font:bold 14px Arial,sans-serif; cursor:pointer; }
      a.sil-link.sil-seen { background:#eee; color:#888 !important; border-color:#ccc; font-size:9px; font-weight:normal; }
      a.sil-link.sil-nf { background:#fee; color:#a55 !important; border-color:#dbb; font-size:9px; font-weight:normal; }
      span.sil-want { margin-right:4px; padding:0 4px; font:bold 11px Arial,sans-serif; color:#fff; background:#c80;
                      border:1px solid #a60; border-radius:3px; }
      tr.sil-seen td, tr.sil-nf td { opacity:.45; }`;
    document.head.appendChild(st);
    // The page's own filters (Unseen only, VR only) leave rows out on the server: this script hides nothing here
    const { openAll, openNext } = makeToolbar(true, bars[bars.length - 1], true);
    const val = (sel) => { const e = document.querySelector(sel); return e ? e.value : ''; };
    const checked = (sel) => { const e = document.querySelector(sel); return !!(e && e.checked); };
    const filterOn = (sel) => !checked('#qAll') && checked(sel);   // the page's filters, left out by its "Everything"
    const pageType = () => (filterOn('#qVideo') ? 'video' : 'all');
    // "STUDIO VR? yes / no" for a scene of an unknown studio: while the page's VR only filter is on
    const askVrHere = (key) => !!key && filterOn('#qVr') && vrStateKey(key) === '?';
    const api = async (params) => {
      const r = await fetch('/api/files?' + new URLSearchParams(params), { headers: { 'X-Filehostcrawler': '1' } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || 'HTTP ' + r.status);
      return d;
    };
    // [["SIVR", "13"], ...] -> (?<![A-Za-z])(SIVR.*(?<!\d)0*(13|14)(?!\d)|...), the page's own "JAV codes" regex
    const codesRx = (pairs) => {
      const by = {};
      pairs.forEach(([p, n]) => { (by[p.toUpperCase()] = by[p.toUpperCase()] || new Set()).add(String(parseInt(n, 10))); });
      const parts = Object.keys(by).sort().map((p) => { const n = [...by[p]]; return p + '.*(?<!\\d)0*' + (n.length > 1 ? '(' + n.join('|') + ')' : n[0]) + '(?!\\d)'; });
      return parts.length ? '(?<![A-Za-z])(' + parts.join('|') + ')' : '';
    };
    // Every file of these scenes (server codes, "SIVR-013"): one request (2000 rows at a time), then exact code match.
    // Returns Map "SIVR-013" -> [{ url, name }].
    async function filesFor(codes) {
      const want = new Set(codes.map((c) => c.toUpperCase())), out = new Map();
      if (!want.size) return out;
      const rx2 = codesRx([...want].map((c) => c.split('-')));
      for (let offset = 0; ; offset += 2000) {
        const d = await api({ rx2, type: pageType(), nw: 'hide', sort: 'file', dir: 'asc', limit: 2000, offset });
        (d.items || []).forEach((r) => {
          const c = (r.code || '').toUpperCase();
          if (want.has(c)) { if (!out.has(c)) out.set(c, []); out.get(c).push({ url: r.url, name: r.name }); }
        });
        if (!d.items || !d.items.length || offset + 2000 >= d.total) break;
      }
      return out;
    }
    // The lookup sites want the number as the studio writes it: the server stores "3DSVR-949" for "3DSVR-0949-A.mp4",
    // so take it from the file name when it has 3 or 4 digits there (as sukebei titles do), else the server's form.
    const lookupCode = (code, name) => {
      const [p, n] = code.split('-');
      const m = new RegExp('(?<![A-Za-z0-9])' + p + '[-_ ]?(0*' + parseInt(n, 10) + ')(?!\\d)', 'i').exec(name || '');
      return (p + '-' + (m && m[1].length >= 3 && m[1].length <= 4 ? m[1] : n)).toLowerCase();
    };
    // Remembers the scene's files (for the description page), then looks it up. Returns the URL found, or null.
    async function lookupScene(lc, files, onProgress) {
      if (files && files.length) saveLinks(lc, { files: files.map((f) => f.url), view: location.origin + '/#files' });
      const found = await findScene(lc, onProgress);
      markNF(lc, found);
      return found;
    }
    const wantedKeys = () => new Set(Object.values(getWanted()).map((w) => {
      const m = LCODE_RE.exec(w.code || codeIn(w.url)); return m ? normKey(m[1], m[2]) : null;
    }).filter(Boolean));
    const busy = new Set();                     // scene keys being looked up
    // state: 'busy', 'seen', 'nf' (no site has it), 'want' (wanted: never greyed out or hidden) or '' (unchecked)
    const stateOf = (e, o, nf, want) => busy.has(e.key) ? 'busy' : want.has(e.key) ? 'want'
      : o[e.key] ? 'seen' : nf[e.lc] ? 'nf' : '';

    let registry = [];                          // the rows of the table shown now: { tr, code, key, lc, link, badge }
    function paintAll() {
      const o = getOpened(), nf = getNF(), want = wantedKeys();
      registry.forEach((e) => {
        const s = stateOf(e, o, nf, want);
        e.link.classList.toggle('sil-seen', s === 'seen');
        e.link.classList.toggle('sil-nf', s === 'nf');
        e.link.textContent = s === 'busy' ? '…' : s === 'seen' ? 'ℹ✓' : s === 'nf' ? 'ℹ✗' : 'ℹ';
        e.tr.classList.toggle('sil-seen', s === 'seen');
        e.tr.classList.toggle('sil-nf', s === 'nf');
        e.badge.style.display = s === 'want' ? '' : 'none';
        e.vrq.style.display = askVrHere(e.key) ? '' : 'none';
      });
    }

    // One ℹ link per row. File rows: Scene | Release | File (link) | ...; "one row per scene": Scene (bold) | Files | Example | ...
    function decorate(tr) {
      const td = tr.cells[0];
      const m = td && LCODE_RE.exec(td.textContent);
      if (!m || getIgnored().includes(m[1].toUpperCase())) return null;
      const code = m[1].toUpperCase() + '-' + m[2];
      const nameEl = tr.querySelector('td.fname a') || tr.cells[2];
      const e = { tr, code, key: normKey(m[1], m[2]), lc: lookupCode(code, nameEl && nameEl.textContent) };
      e.link = document.createElement('a');
      e.link.className = 'sil-link'; e.link.href = '#'; e.link.title = 'Find info for ' + code + ' (remembers its Rapidgator links)';
      e.badge = document.createElement('span');
      e.badge.className = 'sil-want'; e.badge.textContent = '★ wanted';
      e.vrq = vrChooser(m[1]);
      const onUse = async (ev) => {
        if (ev.type === 'auxclick' && ev.button !== 1) return;
        ev.preventDefault(); ev.stopPropagation();
        if (busy.has(e.key)) return;
        const tab = window.open('about:blank', '_blank');   // inside the click, so popup blockers allow it
        busy.add(e.key); paintAll();
        let found = null;
        try {
          let files = [];
          try { files = (await filesFor([code])).get(code) || []; }
          catch (err) { e.link.title = 'filehostcrawler: ' + err.message + ' (links not remembered)'; }
          found = await lookupScene(e.lc, files, (name) => { e.link.title = 'Trying ' + name + '…'; });
          if (!found) e.link.title = errCodes.has(e.lc) ? 'Lookup failed (site error), try again later' : 'Not found on any site';
        } finally { busy.delete(e.key); paintAll(); }
        if (tab) tab.location.href = found || 'https://www.google.com/search?q=' + encodeURIComponent(code);
      };
      e.link.addEventListener('click', onUse);
      e.link.addEventListener('auxclick', onUse);
      td.prepend(e.link, e.badge, e.vrq);
      return e;
    }
    // The page replaces the whole table body: decorate the new rows, forget the old ones.
    let drawing = false;
    function redraw() {
      if (drawing) return;
      drawing = true;
      try {
        registry = [];
        body.querySelectorAll('tr').forEach((tr) => {
          if (!tr.silEntry) tr.silEntry = decorate(tr) || 'none';
          if (tr.silEntry !== 'none') registry.push(tr.silEntry);
        });
        paintAll();
      } finally { drawing = false; }
    }
    new MutationObserver(() => { if (!drawing) redraw(); }).observe(body, { childList: true });
    window.addEventListener('focus', paintAll);
    document.addEventListener('visibilitychange', paintAll);
    if (typeof GM_addValueChangeListener === 'function') [KEY, NF, WANT, VRMINE, VR18].forEach((k) => GM_addValueChangeListener(k, paintAll));
    redraw();

    // Looks the scenes up (PARALLEL at a time, their files first, in one request) and opens what is found in
    // background tabs. `limit`: stop once that many were found. Tabs open as found, or at the end in code order.
    async function lookupAndOpen(cands, limit, progress) {
      const found = [];
      const filesBy = await filesFor(cands.map((c) => c.code)).catch(() => new Map());
      const sortAlpha = getSortAlpha();
      let i = 0;
      const worker = async () => {
        while (i < cands.length && found.length < limit) {
          const c = cands[i++];
          busy.add(c.key); paintAll();
          let url = null;
          try { url = await lookupScene(c.lc, filesBy.get(c.code), null); } finally { busy.delete(c.key); paintAll(); }
          if (url && found.length < limit) {
            const f = { code: c.code, url };
            found.push(f);
            if (!sortAlpha) { f.opened = true; openBg(url); }
          }
          if (progress) progress(found.length);
        }
      };
      await Promise.all(Array.from({ length: Math.min(getParallel(), cands.length) }, worker));
      return found;
    }
    const openFound = (found) => {
      if (getSortAlpha()) found.sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
      found.reverse();                          // new tabs are inserted right after this one
      found.filter((f) => !f.opened).forEach((f) => openBg(f.url));
    };
    const unchecked = (e, o, nf) => !busy.has(e.key) && !o[e.key] && !nf[e.lc];   // not VR: the page's VR only filter

    // "Open all unchecked": the unchecked scenes of the rows shown.
    let busyAll = false;
    openAll.addEventListener('click', async () => {
      if (busyAll) return;
      const o = getOpened(), nf = getNF(), keys = new Set();
      const todo = registry.filter((e) => e.tr.offsetParent !== null && unchecked(e, o, nf) && !keys.has(e.key) && keys.add(e.key));
      if (!todo.length) { alert('Nothing unchecked to open.'); return; }
      busyAll = true;
      const label = openAll.textContent;
      try {
        openAll.textContent = 'Looking up… (0/' + todo.length + ')';
        const found = await lookupAndOpen(todo, Infinity, (n) => { openAll.textContent = 'Looking up… (' + n + ' found)'; });
        if (!found.length) alert('None of the ' + todo.length + ' scenes was found on the lookup sites.');
        openFound(found);
      } finally { openAll.textContent = label; busyAll = false; }
    });

    // "Open next N": the unchecked scenes of the whole search (the page's search fields, filters and sort), one row
    // per scene, from the top of the list. Seen scenes are skipped without a request: no page to remember.
    // Only scenes that have a description page count toward N.
    let busyNext = false;
    if (openNext) openNext.addEventListener('click', async () => {
      if (busyNext) return;
      busyNext = true;
      const LIMIT = getOpenNext(), label = openNext.textContent;
      try {
        let sort = {};
        try { sort = JSON.parse(localStorage.rgSort || '{}'); } catch (err) { /* the page's default */ }
        // the page's search box: only scene codes -> matched as codes, like the page does; anything else -> text
        const text = val('#qText'), CODE = /(\d{0,4}[A-Za-z]+)[-_ ]*(\d+)/g;
        const typed = [...text.matchAll(CODE)].map((m) => [m[1], m[2]]);
        const onlyCodes = typed.length > 0 && !text.replace(CODE, '').replace(/[\s,;]+/g, '');
        const query = { q: onlyCodes ? '' : text.trim(), rx2: onlyCodes ? codesRx(typed) : '', type: pageType(),
                        unmarked: filterOn('#qUnmarked') ? '1' : '', nw: filterOn('#qWorking') ? 'hide' : 'show',
                        sort: sort.key || 'seen', dir: sort.dir || 'desc', group: 'code', limit: 2000,
                        tri: 'hideni', vr: filterOn('#qVr') ? '1' : '' };   // checked (and, with VR only, not VR) scenes left out by the server
        const o = getOpened(), nf = getNF(), ign = getIgnored(), keys = new Set();
        const found = [];
        let offset = 0, total = Infinity, queue = [], stop = '';
        while (found.length < LIMIT) {
          if (queue.length) {                   // look up only as many as are still needed
            const batch = queue.splice(0, LIMIT - found.length);
            found.push(...await lookupAndOpen(batch, LIMIT - found.length,
              (n) => { openNext.textContent = 'Looking up… (' + (found.length + n) + '/' + LIMIT + ')'; }));
            continue;
          }
          if (offset >= total) { stop = 'End of the list.'; break; }
          openNext.textContent = 'Reading the list… (' + found.length + '/' + LIMIT + ')';
          let d;
          try { d = await api(Object.assign({}, query, { offset })); }
          catch (err) { stop = 'filehostcrawler: ' + err.message; break; }
          total = d.total || 0;
          offset += 2000;
          (d.items || []).forEach((r) => {
            const m = LCODE_RE.exec(r.code || '');
            if (!m || ign.includes(m[1].toUpperCase())) return;
            const code = m[1].toUpperCase() + '-' + m[2];
            const e = { code, key: normKey(m[1], m[2]), lc: lookupCode(code, r.name) };
            if (keys.has(e.key) || !unchecked(e, o, nf)) return;
            keys.add(e.key);
            queue.push(e);
          });
        }
        if (!found.length) { alert('Nothing to open.' + (stop ? ' ' + stop : '')); return; }
        if (found.length < LIMIT && stop) alert('Only ' + found.length + ' scenes found. ' + stop);
        openFound(found);
      } finally { openNext.textContent = label; busyNext = false; }
    });
  }

  // ======================= LISTING / DESTINATION SITES =======================
  if (isFhcPage()) { fhcMode(); return; }
  if (!/(^|\.)nyaa\.si$/.test(location.hostname)) {
    const ls = LIST_SITES.find((x) => location.hostname === x.domain || location.hostname.endsWith('.' + x.domain));
    const titleText = () => ((document.querySelector('h1.entry-title, h1.post-title, h1.title, h1') || {}).textContent || '') + ' ' + document.title;
    const pageCode = () => {
      const idEl = document.querySelector('#video_id .text'); // javlibrary
      const m = (idEl && LCODE_RE.exec(idEl.textContent)) || LCODE_RE.exec(titleText()) || LCODE_RE.exec(location.search); // last: "?id=CODE" (jvrlibrary)
      return m ? m[1].toUpperCase() + '-' + m[2] : null;
    };
    // Links remembered for a lookup destination (matched by code in the URL / title), from every matching key
    // ("3dsvr-0949" from sukebei, "3dsvr-949"...): info = the newest torrent / magnet (or null), files = the
    // Rapidgator files from filehostcrawler.
    const savedInfo = () => {
      const links = GM_getValue(LINKS, {});
      const keys = Object.keys(links)
        .filter((k) => codeRegex(k).test(location.href) || codeRegex(k).test(document.title))
        .sort((a, b) => links[b].t - links[a].t);
      if (!keys.length) return null;
      const tor = keys.find((k) => links[k].magnet || links[k].torrent);
      return { code: keys[0].toUpperCase(), info: tor ? links[tor] : null,
               files: uniq([].concat(...keys.map((k) => links[k].files || []))) };
    };

    // javlibrary keeps each comment's text (BBCode) in a hidden textarea
    const commentTexts = (root) => [...root.querySelectorAll('textarea.hidden')].map((t) => t.value || t.textContent).join('\n');
    // Scans comment text for a magnet / .torrent link (rare) and links to the file hosts configured in the "⚙" form.
    const scanText = (all) => {
      const clean = (u) => u.replace(/[.,;:!)]+$/, '');
      const magnet = (/magnet:\?[^\s\[\]'"<>]+/.exec(all) || [])[0] || null;
      const torrentM = /https?:\/\/[^\s\[\]'"<>]+\.torrent(?![A-Za-z0-9])[^\s\[\]'"<>]*/i.exec(all);
      const hosts = getDlHosts();
      const files = uniq((all.match(/https?:\/\/[^\s\[\]'"<>]+/g) || []).map(clean).filter((u) => {
        try { const h = new URL(u).hostname.toLowerCase(); return hosts.some((d) => h === d || h.endsWith('.' + d)); }
        catch (e) { return false; }
      }));
      spotFolders(files.join('\n'));                               // Rapidgator folders also go to the "📁 Folders" list
      return { magnet, torrent: torrentM ? clean(torrentM[0]) : null, files };
    };

    if (ls) {
      if (ls.domain === 'javlibrary.com' && /^\/[a-z]{2}\/search\.php$/i.test(location.pathname)) {
        javlibSearchPage();                                          // "VR, last N days" button
        return;
      }
      if (ls.detail.test(location.pathname)) {                       // a single-scene page
        const code = pageCode();
        const saved = ls.alsoDestination ? savedInfo() : null;
        let info = saved ? saved.info : null;
        const savedFiles = saved ? saved.files : [];                 // Rapidgator files remembered from filehostcrawler
        // file-host links (rapidgator...) found anywhere on the page itself: link targets and plain text
        let pageFiles = uniq(savedFiles.concat(scanText([...document.querySelectorAll('a[href]')].map((a) => a.href).join('\n') + '\n' +
                                   ((document.body && document.body.textContent) || '')).files));
        let links = pageFiles;
        const infoFrom = (c, prev) => (c.magnet || c.torrent ? { magnet: c.magnet, torrent: c.torrent, view: location.href } : prev);
        let localTexts = '';
        if (ls.comments) {                                           // torrent / download links posted in the comments
          localTexts = commentTexts(document);                       // the comments shown on this page, available right away
          const c = scanText(localTexts);
          info = infoFrom(c, info);
          links = uniq(c.files.concat(pageFiles));
        }
        if (ls.qb) {                                                 // take the magnet link from the page
          const mg = document.querySelector('a[href^="magnet:"]');
          if (mg) info = { magnet: mg.href, torrent: null, view: location.href };
        }
        const isCommentsPage = /videocomments\.php$/.test(location.pathname);   // javlibrary's "all comments" page
        const box = (code || saved) ? detailBox({ code: code || saved.code, info, want: !!ls.want && !isCommentsPage, links,
                                                  decide: savedFiles.length > 0 }) : null;
        // the scene's Rapidgator files, straight from filehostcrawler (kept in pageFiles for the comment scan below);
        // not when the Files tab already gave them (no need to ask again, the server answers one request at a time)
        if (box && getFhc() && !savedFiles.length) {
          box.update({ fhcNote: 'Asking filehostcrawler…' });
          fhcSceneFiles(code || saved.code).then((files) => {
            if (!files) { box.update({ fhcNote: 'filehostcrawler: no answer (' + getFhc() + ')' }); return; }
            if (files.length) pageFiles = uniq(pageFiles.concat(files));
            box.update(files.length ? { addLinks: files, decide: true, fhcNote: '' } : { fhcNote: '' });
          });
        }
        if (box && ls.comments) {
          // Then read ALL the comments (every language, every page) from "videocomments.php?v=ID&mode=2"
          // Like a user would: follow the page's own "Show Comments in All Languages" link (or "See All comments"),
          // then the "Next Page" link of each comments page, sending the previous page as the referrer.
          const vid = (/\/(jav[a-z0-9]+)\.html$/i.exec(location.pathname) || [])[1] || new URLSearchParams(location.search).get('v');
          // "#video_comments_all" is "See All comments". ("#video_comments_alllang" is the language toggle: it can read
          // "Show Comments in English only", so it must not be used.) Its link has no "mode=2" on some pages: force it (all languages).
          const allLink = document.querySelector('#video_comments_all a[href]');
          let url = null;
          try {
            const u = allLink ? new URL(allLink.href)
              : vid ? new URL(location.origin + '/' + location.pathname.split('/')[1] + '/videocomments.php?v=' + encodeURIComponent(vid)) : null;
            if (u) { u.searchParams.set('mode', '2'); url = u.href; }
          } catch (e) { url = null; }
          if (url) (async () => {
            const MAX_PAGES = 10;
            let all = localTexts, pages = 0, comments = 0, err = '';
            const visited = new Set();
            try {
              for (let page = 1; url && !visited.has(url) && page <= MAX_PAGES; page++) {
                visited.add(url);
                box.update({ status: 'Scanning comments, page ' + page + '…' });
                const r = await sameGet(url);
                if (r.status !== 200) { err = ' (page ' + page + ': HTTP ' + r.status + ')'; break; }
                const doc = new DOMParser().parseFromString(r.text, 'text/html');
                all += '\n' + commentTexts(doc);
                pages++; comments += doc.querySelectorAll('textarea.hidden').length;
                const nx = doc.querySelector('.page_selector a.page.next[href]');   // "Next Page" (absent on the last page)
                url = nx ? new URL(nx.getAttribute('href'), url).href : null;
              }
              const c = scanText(all);
              box.update({ info: infoFrom(c, info), links: uniq(c.files.concat(pageFiles)),
                           status: 'Scanned ' + comments + ' comments on ' + pages + ' page(s)' + err });
            } catch (e) { box.update({ status: 'Comment scan failed: ' + e.message }); }
          })();
        }
        return;
      }
      const items = [...document.querySelectorAll(ls.item)];
      if (items.length >= 2) listMode(ls, items);                    // a listing page
      return;
    }
    // other lookup destinations (javdatabase, r18...): sukebei torrent / filehostcrawler files box, shown when
    // something was remembered for the scene or filehostcrawler has files of it
    const saved = savedInfo();
    let box = saved ? detailBox({ code: saved.code, info: saved.info, want: false, links: saved.files, decide: saved.files.length > 0 }) : null;
    const code = saved ? saved.code : pageCode();
    if (code && getFhc() && !(saved && saved.files.length)) {
      if (box) box.update({ fhcNote: 'Asking filehostcrawler…' });
      fhcSceneFiles(code).then((files) => {
        if (!files) { if (box) box.update({ fhcNote: 'filehostcrawler: no answer (' + getFhc() + ')' }); return; }
        if (box) box.update(files.length ? { addLinks: files, decide: true, fhcNote: '' } : { fhcNote: '' });
        else if (files.length) box = detailBox({ code, info: null, want: false, links: files, decide: true });
      });
    }
    return;
  }

  // ============================ NYAA SIDE ============================
  // Returns the URL of the first site that has the scene, or null.
  async function findScene(code, onProgress) {
    const [prefix, num] = code.split('-');
    const re = codeRegex(code);
    let hadError = false;
    errCodes.delete(code);
    for (const site of SITES) {
      if (Date.now() < coolingUntil(site.name)) { hadError = true; continue; } // cooling down after an error
      for (const url of site.probe(prefix, num)) {
        onProgress && onProgress(site.name);
        await throttle(site);
        const r = await get(url);
        if (r.status !== 200) {
          if (r.status !== 404) { siteError(site.name, r.status); hadError = true; startCooldown(site.name); break; }
          continue;
        }
        if (BLOCK_RE.test(r.text.slice(0, 3000)) && !re.test(r.text)) { siteError(site.name, 200); hadError = true; startCooldown(site.name); break; }
        if (site.search) {
          const doc = new DOMParser().parseFromString(r.text, 'text/html');
          for (const a of doc.querySelectorAll('a[href]')) {
            let u; try { u = new URL(a.getAttribute('href'), url); } catch (e) { continue; }
            if (u.pathname !== '/' && !u.search && re.test(u.pathname) && (!site.detail || site.detail.test(u.pathname))) { u.hash = ''; return u.href; }
          }
        } else if (site.noVerify || re.test(r.text)) {
          return r.url || url;
        }
      }
    }
    if (hadError) errCodes.add(code);
    return null;
  }


  const STYLE = document.createElement('style');
  STYLE.textContent = `
    a.sil-link { margin-right:6px; padding:0 5px; border:1px solid #888; border-radius:3px;
                 text-decoration:none; background:#eef; color:#225 !important;
                 font:bold 14px Arial,sans-serif; cursor:pointer; }
    a.sil-link.sil-seen { background:#eee; color:#888 !important; border-color:#ccc;
                          font-size:9px; font-weight:normal; }
    a.sil-link.sil-nf { background:#fee; color:#a55 !important; border-color:#dbb;
                        font-size:9px; font-weight:normal; }
    tr.sil-seen a[href^="/view/"]:not(.comments):not(.sil-link),
    tr.sil-nf a[href^="/view/"]:not(.comments):not(.sil-link),
    tr.sil-nocode a[href^="/view/"]:not(.comments):not(.sil-link),
    tr.sil-notvr a[href^="/view/"]:not(.comments):not(.sil-link) { opacity:.55; }
    body.sil-hide tr.sil-old { display:none; }
  `;
  document.head.appendChild(STYLE);

  // state: 'seen' (found), 'nf' (not found anywhere) or '' (unchecked)
  const stateOf = (code, o, nf) => {
    const [p, n] = code.split('-');
    return o[normKey(p, n)] ? 'seen' : nf[code] ? 'nf' : '';
  };
  function paint(link, row, state) {
    link.classList.toggle('sil-seen', state === 'seen');
    link.classList.toggle('sil-nf', state === 'nf');
    link.textContent = state === 'seen' ? 'ℹ✓' : state === 'nf' ? 'ℹ✗' : 'ℹ';
    if (row) { row.classList.toggle('sil-seen', state === 'seen'); row.classList.toggle('sil-nf', state === 'nf'); }
  }

  // "hide checked rows": applies to rows already checked when toggled/loaded,
  // so a row you just clicked doesn't vanish under your cursor.
  const { openAll: openAllBtn, openNext: openNextBtn, hide: btn } = makeToolbar(!!document.querySelector('table.torrent-list'));
  function applyHide() {
    const hide = GM_getValue('hideSeen', true);
    document.querySelectorAll('tr.sil-old').forEach((r) => r.classList.remove('sil-old'));
    const DONE = 'tr.sil-seen, tr.sil-nf, tr.sil-nocode, tr.sil-notvr';
    if (hide) document.querySelectorAll(DONE).forEach((r) => r.classList.add('sil-old'));
    document.body.classList.toggle('sil-hide', hide);
    const n = document.querySelectorAll(DONE).length;
    btn.textContent = (hide ? 'Show' : 'Hide') + ' checked rows (' + n + ')';
  }
  btn.addEventListener('click', () => { GM_setValue('hideSeen', !GM_getValue('hideSeen', true)); applyHide(); });

  const registry = [];
  // "VR only": a scene of a studio that is not VR counts as checked; unknown studios get the "VR? yes / no" chooser
  const paintVr = (r) => {
    if (r.row) r.row.classList.toggle('sil-notvr', notVr(r.key));
    if (r.vrq) r.vrq.style.display = askVr(r.key) ? '' : 'none';
  };
  function refresh() {
    const o = getOpened(), nf = getNF();
    registry.forEach((r) => { paint(r.link, r.row, stateOf(r.code, o, nf)); paintVr(r); });
  }
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', refresh);
  if (typeof GM_addValueChangeListener === 'function') [KEY, NF, VRMINE, VR18].forEach((k) => GM_addValueChangeListener(k, refresh));

  function decorate(titleEl, row) {
    if (titleEl.dataset.silDone) return;
    const m = CODE_RE.exec(titleEl.textContent);
    titleEl.dataset.silDone = '1';
    const scope = row || document;
    const collect = () => {
      const t = scope.querySelector('a[href$=".torrent"], a[href^="/download/"]');
      const mg = scope.querySelector('a[href^="magnet:"]');
      return { torrent: t && t.href, magnet: mg && mg.href,
               view: row ? (titleEl.href || location.href) : location.href };
    };
    if (!m || getIgnored().includes(m[1].toUpperCase())) { if (row) row.classList.add('sil-nocode'); return; }
    const code = (m[1] + '-' + m[2]).toLowerCase();
    const link = document.createElement('a');
    link.className = 'sil-link';
    link.href = '#';
    link.title = `Find info for ${code.toUpperCase()}`;
    paint(link, row, stateOf(code, getOpened(), getNF()));

    let busy = false;
    // Probe the sites and navigate `tab` (opened inside a user click) to the result.
    // Without `tab`, a found page is opened in a background tab (no popup blocker).
    // Looks the scene up (and updates the ✓/✗ state). Returns the URL found, or null.
    const lookup = async () => {
      if (busy) return null;
      busy = true;
      saveLinks(code, collect());
      link.textContent = '…';
      const found = await findScene(code, (name) => { link.title = 'Trying ' + name + '…'; });
      markNF(code, found); // "seen" is set later, by a decision on the scene's page
      if (!found) link.title = errCodes.has(code) ? 'Lookup failed (site error), try again later' : 'Not found on any site';
      paint(link, row, stateOf(code, getOpened(), getNF()));
      busy = false;
      return found;
    };
    const run = async (tab) => {
      if (busy) { if (tab) tab.close(); return false; }
      const found = await lookup();
      if (found) {
        if (tab) tab.location.href = found; else openBg(found);
      } else if (tab) {
        // plain Google search so the tab isn't empty
        tab.location.href = 'https://www.google.com/search?q=' + encodeURIComponent(code);
      }
      return !!found;
    };
    const onUse = (ev) => {
      if (ev.type === 'auxclick' && ev.button !== 1) return;
      ev.preventDefault();
      if (busy) return;
      // Open the tab now (inside the click) so popup blockers allow it.
      run(window.open('about:blank', '_blank'));
    };
    const r = { code, key: normKey(m[1], m[2]), link, row, run, lookup, isBusy: () => busy };
    registry.push(r);
    link.addEventListener('click', onUse);
    link.addEventListener('auxclick', onUse);
    titleEl.insertAdjacentElement('beforebegin', link);
    if (row && vrOnly()) { r.vrq = vrChooser(m[1]); titleEl.insertAdjacentElement('beforebegin', r.vrq); }
    paintVr(r);
  }

  const pending = () => {
    const o = getOpened(), nf = getNF();
    return registry.filter((r) => r.row && !r.isBusy() && !stateOf(r.code, o, nf) && !notVr(r.key) &&
                                  r.row.offsetParent !== null);
  };

  openAllBtn.addEventListener('click', () => {
    const todo = pending();
    if (!todo.length) { alert('Nothing unchecked to open.'); return; }
    if (getSortAlpha()) todo.sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
    // Each new background tab is inserted right after this page, pushing the earlier ones
    // to the right. So open them in REVERSE order to end up with the wanted order left-to-right.
    todo.reverse();
    // Look scenes up PARALLEL at a time, but open the tabs strictly in that sequence.
    const results = todo.map(() => null);
    const ready = todo.map((_, i) => new Promise((res) => { results[i] = res; }));
    let next = 0;
    const worker = async () => {
      while (next < todo.length) { const i = next++; results[i](await todo[i].lookup()); }
    };
    for (let i = 0; i < getParallel(); i++) worker();
    (async () => {
      for (const p of ready) {
        const url = await p;
        if (url) openBg(url);
      }
    })();
  });

  // "Open next N" on sukebei: the unchecked scenes of this page, then of the following pages (?p=2, ?p=3...).
  // Each scene is looked up (PARALLEL at a time) and only scenes that have a description page count toward N.
  // From page 1 it resumes near the last page it picked from (remembered per search).
  if (openNextBtn) {
    const LIMIT = getOpenNext();
    const pageOf = (href) => parseInt(new URL(href).searchParams.get('p'), 10) || 1;
    const pageUrl = (href, n) => { const u = new URL(href); if (n > 1) u.searchParams.set('p', n); else u.searchParams.delete('p'); u.hash = ''; return u.href; };
    const memKey = () => { const u = new URL(location.href); u.searchParams.delete('p'); u.searchParams.sort(); return u.hostname + u.pathname + u.search; };
    // unchecked scenes of a fetched page (same rules as the page itself): [{ code, lookup }]
    const candidatesOf = (doc, base, page, seenKeys) => {
      const o = getOpened(), nf = getNF(), out = [];
      let rows = 0, sig = '';
      doc.querySelectorAll('table.torrent-list tbody tr').forEach((row) => {
        const a = row.querySelector('td[colspan="2"] a:not(.comments)');
        if (!a) return;
        rows++;
        sig += a.getAttribute('href') + '|'; // page signature: sukebei repeats the last page past its 1000-result limit
        const m = CODE_RE.exec(a.textContent);
        if (!m || getIgnored().includes(m[1].toUpperCase())) return;
        const code = (m[1] + '-' + m[2]).toLowerCase();
        const k = normKey(m[1], m[2]);
        if (stateOf(code, o, nf) || seenKeys.has(k) || notVr(k)) return;
        seenKeys.add(k);
        const t = row.querySelector('a[href$=".torrent"], a[href^="/download/"]');
        const mg = row.querySelector('a[href^="magnet:"]');
        const info = { torrent: t && new URL(t.getAttribute('href'), base).href, magnet: mg && mg.getAttribute('href'),
                       view: new URL(a.getAttribute('href'), base).href };
        out.push({ code, page, lookup: async () => {
          saveLinks(code, info);
          const found = await findScene(code);
          markNF(code, found);
          return found;
        } });
      });
      return { out, rows, sig };
    };
    let busyNext = false;
    openNextBtn.addEventListener('click', async () => {
      if (busyNext) return;
      busyNext = true;
      const label = openNextBtn.textContent;
      try {
        const cur = pageOf(location.href);
        const seenKeys = new Set();
        const queue = [];      // candidates waiting for their lookup
        const found = [];      // { code, url, page, opened }
        const sortAlpha = getSortAlpha(); // alphabetical order needs all results first, so tabs open at the end
        const lookupBatch = async (batch) => {
          let i = 0;
          const worker = async () => {
            while (i < batch.length) {
              const c = batch[i++];
              const url = await c.lookup();
              if (url) {
                const f = { code: c.code, url, page: c.page };
                found.push(f);
                if (!sortAlpha) { f.opened = true; openBg(url); } // open as soon as found
              }
              openNextBtn.textContent = 'Looking up… (' + found.length + '/' + LIMIT + ')';
            }
          };
          await Promise.all(Array.from({ length: getParallel() }, worker));
        };
        // this page (rows already on screen, with their ℹ links)
        pending().forEach((r) => {
          const k = r.code.split('-'); seenKeys.add(normKey(k[0], k[1]));
          queue.push({ code: r.code, page: cur, lookup: r.lookup });
        });
        const mem = GM_getValue(LASTP, {})[memKey()] || 0;
        let page = cur + 1;
        if (cur === 1 && mem - RESUME_BACK_PAGES > page) page = mem - RESUME_BACK_PAGES;
        const firstPage = page;
        let fetched = 0, stop = '', lastSig = '';
        while (found.length < LIMIT) {
          if (queue.length) {                                  // look up only as many as are still needed
            await lookupBatch(queue.splice(0, LIMIT - found.length));
            continue;
          }
          if (stop || fetched >= 40) break;                    // queue drained, and no more pages
          openNextBtn.textContent = (page === firstPage && firstPage > cur + 1 ? 'Resuming at page ' : 'Page ') + page +
                                    '… (' + found.length + '/' + LIMIT + ')';
          const url = pageUrl(location.href, page);
          const r = await get(url);
          fetched++;
          if (r.status !== 200) { stop = r.status === 404 ? 'No more pages.' : 'Page ' + page + ' failed (HTTP ' + r.status + ').'; continue; }
          const c = candidatesOf(new DOMParser().parseFromString(r.text, 'text/html'), url, page, seenKeys);
          if (!c.rows || c.sig === lastSig) { stop = 'No more pages.'; continue; }
          lastSig = c.sig;
          queue.push(...c.out);
          page++;
        }
        const lastPickPage = found.reduce((mx, f) => Math.max(mx, f.page), 0);
        if (lastPickPage) {
          const all = GM_getValue(LASTP, {});
          all[memKey()] = cur === 1 ? lastPickPage : Math.max(all[memKey()] || 0, lastPickPage);
          GM_setValue(LASTP, all);
        }
        if (!found.length) { alert('Nothing to open.' + (stop ? ' ' + stop : '')); return; }
        if (found.length < LIMIT && stop) alert('Only ' + found.length + ' scenes found. ' + stop);
        if (sortAlpha) found.sort((x, y) => x.code.localeCompare(y.code, undefined, { numeric: true }));
        found.reverse(); // new tabs are inserted right after this one
        found.filter((f) => !f.opened).forEach((f) => openBg(f.url));
      } finally {
        openNextBtn.textContent = label;
        busyNext = false;
      }
    });
  }

  // listing page
  document.querySelectorAll('table.torrent-list tbody tr').forEach((row) => {
    const a = row.querySelector('td[colspan="2"] a:not(.comments)');
    if (a) decorate(a, row);
  });
  // single torrent page
  const h = document.querySelector('.panel-title');
  if (h && /^\/view\//.test(location.pathname)) decorate(h, null);

  applyHide();

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Clear opened-scenes history', () => {
      if (confirm('Forget all opened scenes?')) { GM_setValue(KEY, {}); GM_setValue(NF, {}); GM_setValue(LASTP, {}); location.reload(); }
    });
    GM_registerMenuCommand('Set qBittorrent Web UI', qbSetup);
    GM_registerMenuCommand('Set ignored code prefixes', () => {
      const t = prompt('Ignored code prefixes, comma-separated:', getIgnored().join(', '));
      if (t !== null) { GM_setValue(IGN, parsePrefixes(t)); location.reload(); }
    });
    GM_registerMenuCommand('Forget "Open next" remembered pages', () => { GM_setValue(LASTP, {}); alert('Done: "Open next" will start from the current page again.'); });
    GM_registerMenuCommand('Show opened count', () =>
      alert(Object.keys(getOpened()).length + ' scenes opened'));
  }
})();
