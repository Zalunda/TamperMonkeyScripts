"""Core of rgwatch: Rapidgator folder page parsing, JAV classification, folder modes and the crawler.

Site behaviour this relies on (checked 2026-12-02, see README.md):
  - 100 rows per page ("?page=N"); a page past the end silently returns the LAST page, so the
    page count comes from "Total objects in folder N" (which counts subfolders too).
  - The folder URL must carry the folder's exact name ("/folder/<id>/<name>.html"), else 404.
  - Small folders list by name; big folders keep insertion order (new files on the last pages).
"""
import collections
import datetime as dt
import gzip
import html
import math
import os
import random
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from rg_store import BASE, now_iso, parse_iso

PAGE_SIZE = 100
UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
APP_DIR = Path(__file__).resolve().parent
MODES = ('auto', 'update', 'rare', 'once', 'skip')

URL_RE = re.compile(r'^https?://(?:www\.)?(?:rapidgator\.net|rg\.to)(/folder/(\d+)/[^?#]+)', re.I)


def parse_folder_url(url):
    """'https://rg.to/folder/6542507/IPVR%20VR.html' -> ('6542507', 'https://rapidgator.net/folder/6542507/IPVR%20VR.html', 'IPVR VR')"""
    m = URL_RE.match(url.strip())
    if not m:
        raise ValueError('Not a Rapidgator folder URL: ' + url)
    path = m.group(1).replace(' ', '%20')
    name = urllib.parse.unquote(path.rsplit('/', 1)[-1])
    if name.lower().endswith('.html'):
        name = name[:-5]
    return m.group(2), BASE + path, name


# ---------------------------------------------------------------- JAV classification
# Scene codes, tried in this order:
# SIVR-119, vrkm-1477, also glued to what follows: SIVR-489_8K_..., sivr-363_3_8k, SIVR-327d. Not when the number
# starts the next code (ARCHIVE-420hhl-106, MD-91CM-112: that one is the code); a part letter is fine (SIVR-999b-1920p).
CODE_DASH = re.compile(r'(?<![A-Za-z0-9])((?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{2,10})-(\d{2,10})(?!\d)'
                       r'(?![A-Za-z]{2,}[A-Za-z0-9]*-\d)')
RESOLUTION_AFTER = re.compile(r'[pPiI](?![A-Za-z])|[xX]\d|_\d+[xX]\d')   # Forever-1080p, helpers-5760x2880, official-180_180x180
NOT_A_CODE_DASH = re.compile(r'\d+[xX]\d+-\d+|.*-\d+fps', re.I)            # 5760x2880-60fps
CODE_UNDERSCORE = re.compile(r'(?<![A-Za-z0-9])(\d{0,4}[A-Z]{2,8})[_ ](\d{2,4})(?![0-9A-Za-z]|[.\-]\d)')   # ADN_529, 230OREC_1024 (capitals only)
CODE_GLUED = re.compile(r'(?<![A-Za-z0-9])(\d{0,4}[A-Z]{2,8})(\d{3,4})(?=[A-Z]?[._\- ])')               # SIVR029D.VR.mp4 (capitals only)
NOT_GLUED_PREFIXES = {'FISHEYE', 'MKV', 'MP', 'HEVC', 'AAC', 'DTS', 'AV', 'VR', 'LR', 'SBS', 'TB'}   # FISHEYE190, AV1...
CODE_DMM = re.compile(r'(?<![A-Za-z0-9])(\d{0,4}[a-z]{2,8})(00\d{3})(?![0-9])')                   # dsvr00079pl, sivr00119vrv1
# numbers that are resolutions / VR lens angles, not scene numbers (underscore and DMM forms; dash form: only before p, x...)
NOT_SCENE_NUMBERS = {180, 360, 480, 720, 1080, 1440, 1920, 2048, 2160, 2880, 3072, 3584, 3840, 4000, 4096, 5400, 5760, 6144, 7680, 8192}
SIZE_RE = re.compile(r'([\d.]+)\s*([KMGT]?B)', re.I)
UNIT_MB = {'B': 1 / 1048576, 'KB': 1 / 1024, 'MB': 1, 'GB': 1024, 'TB': 1048576}


def words(s):
    return frozenset(x.lower() for x in re.split(r'[\s,;]+', str(s or '')) if x)


class Classifier:
    """file name + size -> code, size in MB, big video?, JAV file?  A JAV file has a scene code AND is a video
    of at least jav_min_video_mb, or an archive (the 'movie' folder has JAV as .rar parts)."""

    def __init__(self, settings):
        self.ignored = frozenset(x.upper() for x in words(settings['ignored_prefixes']))
        self.videos = words(settings['video_extensions'])
        self.archives = words(settings['archive_extensions'])
        self.min_mb = float(settings['jav_min_video_mb'])

    def code(self, name):
        for rx in (CODE_DASH, CODE_UNDERSCORE, CODE_DMM, CODE_GLUED):
            for m in rx.finditer(name):
                prefix, num = m.group(1).upper(), int(m.group(2))
                if prefix in self.ignored or (rx is CODE_GLUED and prefix in NOT_GLUED_PREFIXES):
                    continue
                year = len(m.group(2)) == 4 and 1950 <= num <= 2035
                if rx is CODE_DASH:
                    if year and re.match(r'[-._]\d{2}', name[m.end():]):
                        continue   # "site-2024-05-10"
                    if NOT_A_CODE_DASH.match(name[m.start():m.end() + 3]):
                        continue   # "5760x2880-60fps"
                    if num in NOT_SCENE_NUMBERS and RESOLUTION_AFTER.match(name, m.end()):
                        continue   # "Forever-1080p", "helpers-5760x2880"
                elif num in NOT_SCENE_NUMBERS or year:
                    continue   # "ashby_winter_2024", "LR_180", "HBR_4096"
                return '%s-%03d' % (prefix, num)
        return None

    def classify(self, name, size):
        code = self.code(name)
        m = SIZE_RE.search(size or '')
        mb = round(float(m.group(1)) * UNIT_MB.get(m.group(2).upper(), 1), 1) if m else None
        ext = name.rsplit('.', 1)[-1].lower() if '.' in name else ''
        big_video = ext in self.videos and (mb is None or mb >= self.min_mb)
        jav = bool(code) and (big_video or ext in self.archives)
        return code, mb, big_video, jav


def empty_stats():
    return {'files': 0, 'big_videos': 0, 'jav': 0}


def analysis_of(stats, scanned):
    if not scanned:
        return None
    if stats['jav']:
        return 'jav'
    return 'no-jav' if stats['files'] else 'empty'


# ---------------------------------------------------------------- modes
def root_ids(cfg):
    out = set()
    for u in cfg['roots']:
        try:
            out.add(parse_folder_url(u)[0])
        except ValueError:
            pass
    return out


FID_RE = re.compile(r'var fid = (\d+)')
# (internal file number, upload time): the site's file number grows with every upload. Learned points are added
# to state.json (fid_anchors) when a re-check finds a new file.
FID_ANCHORS = [[484597176, '2020-06-02T12:00:00Z'],    # JAVDAILY/FOLDER/2020/2020_ June/06022020
               [487342223, '2020-06-22T12:00:00Z'],    # JAVDAILY/FOLDER/2020/2020_ June/06222020
               [874029914, '2025-10-15T00:00:00Z'],    # MetartNetwork_2025-10 (month only)
               [892974890, '2026-03-15T00:00:00Z'],    # .NEW-2026-03 (month only)
               [913839906, '2026-08-17T12:00:00Z'],    # JAVDAILY/FOLDER/2026/2026_08_August/08172026
               [917698726, '2026-09-17T12:00:00Z'],    # vre.passthrough.260917
               [919854274, '2026-10-06T12:00:00Z'],    # Jav.RM.261006
               [921567191, '2026-10-18T12:00:00Z']]    # JAVDAILY/FOLDER/2026/2026_10_October/10182026


def id_key(fid):
    return int(fid) if fid.isdigit() else 0


def anchors_of(state):
    pts = sorted([list(x) for x in FID_ANCHORS + ((state or {}).get('fid_anchors') or [])])
    out = []
    for n, at in pts:          # keep them consistent: a higher number is never older
        if not out or (n > out[-1][0] and parse_iso(at) > out[-1][1]):
            out.append((n, parse_iso(at)))
    return out


def fid_time(n, anchors, s):
    """Approximate upload time of the file numbered n (between two known points: in proportion; past the last
    one: at uploads_per_day, at the latest now)."""
    if not n:
        return None
    if n <= anchors[0][0]:
        (n0, t0), (n1, t1) = anchors[0], anchors[1]
    elif n >= anchors[-1][0]:
        n0, t0 = anchors[-1]
        rate = float(s.get('uploads_per_day') or 150000)
        return min(dt.datetime.now(dt.timezone.utc), t0 + dt.timedelta(days=(n - n0) / rate))
    else:
        i = next(i for i in range(1, len(anchors)) if anchors[i][0] >= n)
        (n0, t0), (n1, t1) = anchors[i - 1], anchors[i]
    return t0 + (t1 - t0) * ((n - n0) / (n1 - n0))


def own_newest(f):
    """(number of this folder's newest file or None, known): known once every candidate file was looked up."""
    nums = f.get('edge_fids') or {}
    edges = f.get('edges')
    if f.get('last_scan') or f.get('full_state') == 'done':
        has_files = bool((f.get('stats') or {}).get('files'))
    else:
        has_files = (f.get('total') or 0) > len(f.get('children') or [])
    if not has_files:
        return None, True
    if not f.get('edges_v'):
        return max((v for v in nums.values() if v), default=None), False
    if not edges:
        return None, True
    known = all(e[0] in nums for e in edges)
    return max((v for v in nums.values() if v), default=None), known


def build_tree(folders, cfg, anchors=None):
    """Adds to each folder record (in place): children, relpath, mode (your choice), eff_mode + why, eff_interval, is_new,
    user_skip, newest_fid / newest_at / newest_complete (newest file in the folder and everything below it)."""
    s = cfg['settings']
    anchors = anchors or anchors_of(None)
    roots_cfg = root_ids(cfg)
    for f in folders.values():
        f['children'] = []
        f['is_root'] = f['id'] in roots_cfg
    for f in sorted(folders.values(), key=lambda x: x['name'].lower()):
        if f.get('parent') in folders and not f['is_root']:
            folders[f['parent']]['children'].append(f['id'])
    reviewed = parse_iso(cfg.get('reviewed_at'))
    rare_hours = float(s.get('rare_check_days') or 180) * 24

    def walk(fid, relpath, parent):
        f = folders[fid]
        fc = cfg['folders'].get(fid) or {}
        f['relpath'] = relpath
        f['mode'] = fc.get('mode', 'auto')
        f['interval_hours'] = fc.get('interval_hours')
        container = False
        f['user_skip'] = bool(f['mode'] == 'skip' or (parent and parent['user_skip']))
        if parent and parent['eff_mode'] == 'skip':
            eff, why = 'skip', 'a parent is skipped'
        elif f['mode'] != 'auto':
            eff, why = f['mode'], 'your choice'
        elif f['is_root']:
            eff, why = ('rare', 'root, analysed No JAV (yet)') if f.get('analysis') == 'no-jav' else ('update', 'root')
        elif (parent and parent.get('analysis') == 'no-jav' and (parent.get('stats') or {}).get('big_videos')
              and parent['mode'] == 'auto' and s['no_jav_skips_subfolders'] and not f.get('last_scan')):
            # only folders never read, and only when the parent has big videos, none JAV (not just a screenshot .rar)
            eff, why = 'skip', 'parent analysed No JAV'
        elif f['children'] and s.get('container_interval_hours'):
            eff, why, container = 'update', 'holds subfolders (container_interval_hours)', True
        else:
            eff, why = 'once', 'subfolder'
        f['eff_mode'], f['eff_why'] = eff, why
        f['eff_interval'] = float(f['interval_hours'] or (s['container_interval_hours'] if container else None)
                                  or (rare_hours if eff == 'rare' else None) or s['default_interval_hours'])
        d = parse_iso(f.get('discovered'))
        f['is_new'] = bool(not f['is_root'] and d and (reviewed is None or d > reviewed))
        for c in f['children']:
            walk(c, relpath + '/' + folders[c]['name'], f)

    for f in folders.values():
        if f['is_root'] or f.get('parent') not in folders:
            walk(f['id'], f['name'], None)

    for f in folders.values():
        if f['is_root'] or f.get('parent') not in folders:
            walk(f['id'], f['name'], None)

    # Newest file in each folder and everything below it (skipped and gone folders left out). Complete only when
    # every folder below was read and its newest file looked up: only then can a folder be called static.
    def newest(f):
        own, known = own_newest(f)
        done = known and bool(f.get('last_scan')) and f.get('full_state') != 'running'
        best = own
        for c in f['children']:
            g = folders[c]
            if g['eff_mode'] == 'skip' or g.get('status') == 'gone':
                continue
            n, d = newest(g)
            best = max(best or 0, n or 0) or None
            done = done and d
        f['newest_fid'], f['newest_complete'] = best, done
        t = fid_time(best, anchors, s)
        f['newest_at'] = t.strftime('%Y-%m-%dT%H:%M:%SZ') if t else None
        return best, done

    now = dt.datetime.now(dt.timezone.utc)
    static_days = float(s.get('static_after_days') or 0)
    for f in folders.values():
        if f['is_root'] or f.get('parent') not in folders:
            newest(f)
    for f in folders.values():
        if 'newest_fid' not in f:            # under a skipped folder
            f['newest_fid'], f['newest_complete'], f['newest_at'] = None, False, None
        auto_update = f['mode'] == 'auto' and f['eff_mode'] == 'update'
        if auto_update and static_days and f['newest_complete'] and f['newest_at']:
            days = (now - parse_iso(f['newest_at'])).total_seconds() / 86400
            if days >= static_days:
                f['eff_mode'], f['eff_why'] = 'rare', 'static: newest file ~%d days old' % days
                f['eff_interval'] = float(f['interval_hours'] or rare_hours)
    return folders


def new_folder(fid, url, name, parent, root):
    return {'id': fid, 'name': name, 'url': url, 'parent': parent, 'root': root, 'path': name,
            'status': 'ok', 'note': None, 'total': None, 'stats': empty_stats(), 'analysis': None,
            'full_state': None, 'full_resume_page': None, 'full_done_at': None,
            'last_scan': None, 'last_new': None, 'discovered': now_iso()}


def sync_roots(store, cfg=None):
    """Makes sure every root URL in config.json has a folder record."""
    cfg = cfg or store.load_config()
    folders = store.load_folders()
    changed = False
    for u in cfg['roots']:
        fid, url, name = parse_folder_url(u)
        if fid not in folders:
            folders[fid] = new_folder(fid, url, name, None, fid)
            changed = True
        elif folders[fid].get('parent') or folders[fid].get('root') != fid:
            folders[fid]['parent'], folders[fid]['root'] = None, fid   # was a subfolder, now a root of its own
            changed = True
    if changed:
        store.save_folders(folders)
    return folders


# ---------------------------------------------------------------- fetching & parsing
ROW_RE = re.compile(r'<td><a href="(?P<href>/(?P<kind>file|folder)/[^"]+)"><img[^>]*?_small\.png[^>]*>\s*(?P<name>[^<]*)</a>\s*</td>\s*<td[^>]*>(?P<size>[^<]*)</td>')
TOTAL_RE = re.compile(r'Total objects in folder\s+(\d+)')
FILE_HREF_RE = re.compile(r'^/file/([0-9a-f]{32})/')
FOLDER_HREF_RE = re.compile(r'^/folder/(\d+)/')


class Blocked(Exception):
    """The site itself answers with something that is not a folder listing (captcha, 403, 429...)."""


class OddPage(Exception):
    """This one folder answers with something that is not a listing, while the site itself works."""


class Gone(Exception):
    """404: folder deleted, or its name changed."""


class StopRun(Exception):
    pass


class Page:
    def __init__(self, total, files, folders):
        self.total, self.files, self.folders = total, files, folders


def parse_listing(text):
    """Page, or None when the HTML is not a recognisable folder listing."""
    if '<table class="items">' not in text:
        return None
    m = TOTAL_RE.search(text)
    if m:
        total = int(m.group(1))
    elif 'class="empty"' in text:
        total = 0
    else:
        return None
    files, folders = [], []
    for r in ROW_RE.finditer(text):
        href = html.unescape(r.group('href')).replace(' ', '%20')
        name = html.unescape(r.group('name')).strip()
        if r.group('kind') == 'file':
            fm = FILE_HREF_RE.match(href)
            if fm:
                files.append((fm.group(1), name, r.group('size').strip(), href))
        else:
            dm = FOLDER_HREF_RE.match(href)
            if dm:
                folders.append((dm.group(1), name, href))
    if total and not files and not folders:
        return None
    return Page(total, files, folders)


def ascii_url(url):
    """Percent-encodes what HTTP can't carry (Thai, Japanese... names) the way a browser does; %xx already there stay."""
    return urllib.parse.quote(url, safe=":/?&=%#+~@!$'()*,;[]")


def http_get(url):
    req = urllib.request.Request(ascii_url(url), headers={'User-Agent': UA, 'Accept-Encoding': 'gzip', 'Accept-Language': 'en-US,en;q=0.9'})
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            body = resp.read()
            if resp.headers.get('Content-Encoding') == 'gzip':
                body = gzip.decompress(body)
            return resp.status, body.decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, ''


# ---------------------------------------------------------------- crawler
class Crawler:
    """One crawl run. Reads only folders that are due according to their mode (no request limit unless max_requests is given);
    a block sign stops the run and pauses the site for block_cooldown_hours. Everything found goes to the
    journal first and is merged into the permanent files at the end of the run."""

    def __init__(self, store, log=print, max_requests=None, only=None, stop_event=None):
        self.store = store
        self.log = log
        store.merge_journal()                     # leftovers of a crashed run
        self.cfg = store.load_config()
        self.s = self.cfg['settings']
        self.folders = sync_roots(store, self.cfg)
        self.roots = root_ids(self.cfg)
        self.cls = Classifier(self.s)
        self.max_requests = int(max_requests) if max_requests else None   # only for a one-off limited run
        self.only = set(only or [])
        self.stop_event = stop_event
        self.requests = 0
        self.last_request = 0.0
        self.last_good = None
        self.known = {}          # root id -> set of file ids
        self.new_files = 0
        self.new_jav = 0
        self.warnings = []
        self.errors = 0
        self.full_queue = []
        self.edge_cache = {}
        self.learned = list(store.load_state().get('fid_anchors') or [])
        self.anchors = anchors_of({'fid_anchors': self.learned})
        self.lookups = 0
        self.lookup_limit_logged = False
        # live progress (shown by the UI while the crawl runs)
        self.started_ts = time.time()
        self.phase, self.current = 'starting', ''
        self.folders_read = 0
        self.new_folders = 0
        self.rows_seen = 0

    def status(self):
        elapsed = time.time() - self.started_ts
        return {'phase': self.phase, 'current': self.current, 'elapsed_s': round(elapsed),
                'requests': self.requests, 'max_requests': self.max_requests, 'lookups': self.lookups,
                'folders_read': self.folders_read, 'new_folders': self.new_folders, 'rows_seen': self.rows_seen,
                'new_files': self.new_files, 'new_jav': self.new_jav, 'warnings': len(self.warnings), 'errors': self.errors,
                'full_queue': len(self.full_queue)}

    # -- requests
    def pause(self):
        lo, hi = sorted((int(self.s['delay_min_ms']), int(self.s['delay_max_ms'])))
        wait = random.randint(lo, hi) / 1000 - (time.time() - self.last_request)   # a random whole number of ms
        if wait > 0:
            time.sleep(wait)

    def fetch(self, url, page, newest_first=False):
        """One listing page. newest_first: sorted by upload, newest first (the site honours it on small folders only)."""
        q = (['sort=created.desc'] if newest_first else []) + (['page=%d' % page] if page > 1 else [])
        full = url + ('?' + '&'.join(q) if q else '')
        page_obj = parse_listing(self.get(full))
        if page_obj is None:
            self.check_site(full)   # raises Blocked if the site itself misbehaves
            raise OddPage('page is not a folder listing (password? interstitial?): ' + full)
        self.last_good = full
        return page_obj

    def get(self, full):
        """One request (pause, cap, retries): the HTML of a 200; raises Gone on 404 and Blocked on a block sign."""
        for backoff in (10, 30, 60, None):
            if self.stop_event is not None and self.stop_event.is_set():
                raise StopRun('stopped')
            if self.max_requests and self.requests >= self.max_requests:
                raise StopRun('request limit reached (%d)' % self.max_requests)
            self.pause()
            self.requests += 1
            problem = None
            try:
                status, text = http_get(full)
            except Exception as e:  # network error / timeout: retry
                status, text, problem = 0, '', str(e)
            finally:
                self.last_request = time.time()
            if status == 404:
                raise Gone(full)
            if status in (403, 429, 503):
                raise Blocked('HTTP %d on %s' % (status, full))
            if status == 200:
                return text
            problem = problem or 'HTTP %d' % status
            if backoff is None:
                raise RuntimeError('%s on %s' % (problem, full))
            self.log('  %s on %s, retry in %ds' % (problem, full, backoff))
            time.sleep(backoff)

    def check_site(self, odd_url):
        """One control request to a page known to work: if it fails too, it's a block, not this folder."""
        control = self.last_good
        if control is None:
            ok = [f for f in self.folders.values() if f['status'] == 'ok' and f.get('last_scan') and f['url'] not in odd_url]
            ok.sort(key=lambda f: (f['id'] not in self.roots, f.get('total') or 0))
            control = ok[0]['url'] if ok else None
        if control is None:
            raise Blocked('page is not a folder listing and there is no known-good page to compare with: ' + odd_url)
        self.pause()
        self.requests += 1
        try:
            status, text = http_get(control)
        except Exception as e:
            status, text = 0, str(e)
        finally:
            self.last_request = time.time()
        if status != 200 or parse_listing(text) is None:
            raise Blocked('page is not a folder listing (captcha? layout change?) and the control page %s fails too' % control)
        self.log('  control page OK: only this folder is odd')

    # -- storage (everything goes to the journal first)
    DERIVED = ('children', 'relpath', 'mode', 'interval_hours', 'eff_mode', 'eff_why', 'eff_interval', 'is_new', 'is_root',
               'user_skip', 'newest_fid', 'newest_at', 'newest_complete')

    def save_folder(self, f):
        self.store.journal([{'t': 'folder', 'f': {k: v for k, v in f.items() if k not in self.DERIVED}}])

    def known_set(self, root):
        if root not in self.known:
            self.known[root] = self.store.known_ids(root)
        return self.known[root]

    def store_files(self, f, files, pass_ids):
        known = self.known_set(f['root'])
        self.rows_seen += len(files)
        ts = now_iso()
        recs, n, jav, dupes = [], 0, 0, 0
        for fid, name, size, href in files:
            if fid in pass_ids:
                dupes += 1          # the site sometimes lists a file twice
            pass_ids.add(fid)
            if fid in known:
                continue
            known.add(fid)
            code, mb, big_video, is_jav = self.cls.classify(name, size)
            recs.append({'t': 'file', 'root': f['root'],
                         'r': {'id': fid, 'folder': f['id'], 'name': name, 'size': size, 'mb': mb, 'code': code,
                               'jav': is_jav, 'url': BASE + href, 'seen': ts}})
            st = f['stats']
            st['files'] += 1
            st['big_videos'] += big_video
            st['jav'] += is_jav
            n += 1
            jav += is_jav
        if recs:
            self.store.journal(recs)
            f['last_new'] = ts
        self.new_files += n
        self.new_jav += jav
        return n, dupes

    def sync_subfolders(self, f, found, complete):
        """Adds new subfolders; on a complete pass, marks the ones no longer listed as gone."""
        for sid, (name, href) in found.items():
            g = self.folders.get(sid)
            if g is None:
                g = new_folder(sid, BASE + href, name, f['id'], f['root'])
                self.folders[sid] = g
                self.new_folders += 1
                self.log('  new subfolder: %s/%s' % (f['relpath'], name))
                self.save_folder(g)
            elif sid not in self.roots:   # roots you listed stay roots
                changed = (g.get('parent'), g['name'], g['url'], g.get('root')) != (f['id'], name, BASE + href, f['root'])
                g.update(parent=f['id'], name=name, url=BASE + href, root=f['root'])
                if g['status'] == 'gone':
                    g['status'], g['note'], changed = 'ok', None, True
                if changed:
                    self.save_folder(g)
        if complete:
            for c in list(f.get('children', [])):
                g = self.folders[c]
                if c not in found and g['status'] != 'gone':
                    g['status'], g['note'] = 'gone', 'no longer listed in its parent'
                    self.save_folder(g)
        build_tree(self.folders, self.cfg, self.anchors)

    # -- newest file (dates, static roots)
    def set_edges(self, f, files):
        """Candidates for the folder's newest file (small folders are read newest first, big ones are in upload order)."""
        edges = []
        for fid, name, size, href in files:
            if fid not in [e[0] for e in edges]:
                edges.append([fid, BASE + href])
        old = f.get('edge_fids') or {}
        if f.get('edges_v') and old and any(e[0] not in old for e in edges):
            f['recheck_new'] = True          # a re-check found a newer file: it was uploaded since the last check
        f['edges'], f['edges_v'] = edges, 2
        f['edge_fids'] = {k: v for k, v in old.items() if k in [e[0] for e in edges]}

    def stored_edges(self, f):
        """Big folders read before candidates were recorded: first and last stored file (stored in listing order)."""
        root = f['root']
        if root not in self.edge_cache:
            m = {}
            for r in self.store.iter_files(root):
                m.setdefault(r['folder'], [r, r])[1] = r
            self.edge_cache[root] = m
        pair = self.edge_cache[root].get(f['id'])
        if not pair:
            return []
        return [[r['id'], r['url']] for r in ([pair[0]] if pair[0]['id'] == pair[1]['id'] else pair)]

    def file_number(self, url):
        """The site's internal number of a file (grows with every upload); 0 if the file is gone, None if unreadable."""
        self.lookups += 1
        try:
            text = self.get(url)
        except Gone:
            return 0
        m = FID_RE.search(text)
        if not m:
            self.check_site(url)
            self.log('  no file number on %s (layout change?)' % url)
            return None
        return int(m.group(1))

    def fill_numbers(self, roots, roots_only=False):
        """Looks up the newest file of folders already read (one request each, once; at most max_lookups_per_run).
        Top levels first. Small folders read before this existed are read again, newest first (one more request)."""
        budget = int(self.s.get('max_lookups_per_run') or 0)
        small_max = int(self.s['small_folder_max_pages']) * PAGE_SIZE
        todo = []
        for f in self.folders.values():
            if roots_only and not f['is_root']:
                continue
            if (f.get('root') in roots and f['eff_mode'] != 'skip' and f['status'] == 'ok' and f.get('last_scan')
                    and f.get('full_state') != 'running' and not own_newest(f)[1]):
                todo.append(f)
        todo.sort(key=lambda x: (not x['is_root'], x['relpath'].count('/'), x['relpath']))
        done = 0
        if todo:
            self.phase = 'newest-file dates (%d to do, at most %d lookups)' % (len(todo), budget)
        for f in todo:
            self.current = f['relpath']
            if self.lookups >= budget:
                if not self.lookup_limit_logged:
                    self.log('Date lookups: limit of %d reached, %d folder(s) left for the next runs' % (budget, len(todo) - done))
                    self.lookup_limit_logged = True
                break
            try:
                if not f.get('edges_v'):
                    if (f.get('total') or 0) <= small_max:
                        self.lookups += 1
                        first = self.fetch(f['url'], 1, newest_first=True)
                        self.store_files(f, first.files, set())
                        old_last = (f.get('edges') or [])[-1:]
                        self.set_edges(f, first.files[:1])
                        if (f.get('total') or 0) > 1000 and old_last and old_last[0][0] not in [e[0] for e in f['edges']]:
                            f['edges'] += old_last       # the site might not honour the sort there
                    else:
                        f['edges'], f['edges_v'] = f.get('edges') or self.stored_edges(f), 2
                nums = f.setdefault('edge_fids', {})
                for fid, url in [e for e in f['edges'] if e[0] not in nums]:
                    n = self.file_number(url)
                    if n is not None:
                        nums[fid] = n
            except (Blocked, StopRun):
                raise
            except Exception as e:
                self.log('%s: date lookup failed: %s' % (f['relpath'], e))
                continue
            newest = max((v for v in nums.values() if v), default=None)
            if f.pop('recheck_new', False) and newest and newest > max(a[0] for a in self.anchors):
                self.learned.append([newest, now_iso()])   # found new by a re-check: uploaded about now
                self.anchors = anchors_of({'fid_anchors': self.learned})
            self.save_folder(f)
            t = fid_time(newest, self.anchors, self.s)
            self.log('%s: newest file ~%s' % (f['relpath'], t.strftime('%Y-%m') if t else '?'))
            done += 1
        if done:
            build_tree(self.folders, self.cfg, self.anchors)

    def warn(self, f, msg):
        self.warnings.append('%s: %s' % (f['relpath'], msg))
        self.log('  WARNING ' + msg)

    # -- scanning
    def is_due(self, f, now):
        fc = self.cfg['folders'].get(f['id']) or {}
        last = parse_iso(f.get('last_scan'))
        req = parse_iso(fc.get('check_requested'))
        if req and (last is None or req > last):
            return True                              # "check next run"
        if f['eff_mode'] == 'skip':
            return False
        if f.get('full_state') == 'running' or last is None:
            return True
        if f['eff_mode'] == 'once':
            return False
        return now >= last + dt.timedelta(hours=f['eff_interval'])

    def scan(self, f):
        fc = self.cfg['folders'].get(f['id']) or {}
        rescan = parse_iso(fc.get('full_rescan_requested'))
        if rescan and f.get('full_state') == 'done' and (parse_iso(f.get('full_done_at')) or rescan) <= rescan:
            f['full_state'] = None                   # "full rescan" asked after the last full scan
        pass_ids = set()
        self.phase, self.current = 'reading folders', f['relpath']
        try:
            first = self.fetch(f['url'], 1, newest_first=True)   # big folders ignore the sort: upload order
        except Gone:
            f.update(status='gone', note='404: deleted or renamed', last_scan=now_iso())
            self.save_folder(f)
            self.warn(f, 'folder returns 404 (deleted or renamed)')
            return
        prev_total = f.get('total')
        pages = max(1, math.ceil(first.total / PAGE_SIZE))
        found = {sid: (name, href) for sid, name, href in first.folders}
        new, dupes = self.store_files(f, first.files, pass_ids)
        read, complete, mode, note = 1, False, 'all', None
        last_files = first.files
        newest_row = first.files[:1]
        if pages <= int(self.s['small_folder_max_pages']):
            for p in range(2, pages + 1):
                self.current = '%s (page %d / %d)' % (f['relpath'], p, pages)
                r = self.fetch(f['url'], p, newest_first=True)
                found.update({sid: (name, href) for sid, name, href in r.folders})
                n, d = self.store_files(f, r.files, pass_ids)
                new, dupes, read = new + n, dupes + d, read + 1
                last_files = r.files or last_files
                newest_row = newest_row or r.files[:1]
            complete = True
        elif f.get('full_state') != 'done':
            mode = 'full scan queued'
            self.full_queue.append(f['id'])
        else:
            mode = 'tail'
            quiet, p = 0, pages
            while p >= 2 and quiet < int(self.s['tail_stop_pages']):
                self.current = '%s (checking the end: page %d / %d)' % (f['relpath'], p, pages)
                r = self.fetch(f['url'], p)
                if p == pages:
                    last_files = r.files or last_files
                found.update({sid: (name, href) for sid, name, href in r.folders})
                n, _ = self.store_files(f, r.files, pass_ids)
                new, read = new + n, read + 1
                quiet = 0 if n else quiet + 1
                p -= 1
            new_subs = len([x for x in found if x not in self.folders])
            growth = first.total - (prev_total or 0) - new_subs
            if prev_total is not None and growth > new:
                note = 'grew by %d but the tail scan found %d new: files may have been inserted elsewhere, use "full rescan"' % (growth, new)
                self.warn(f, note)
        self.sync_subfolders(f, found, complete)
        if complete:
            known = f['stats']['files']
            expected = first.total - len(found)
            if known + dupes < expected:
                note = 'lists %d files but only %d are known' % (expected, known)
                self.warn(f, note)
        f.update(total=first.total, status='ok', note=note)
        if mode != 'full scan queued':
            f['last_scan'] = now_iso()
            # newest file: first row of a small folder (newest first); a big folder's last row (upload order).
            # The other end too where the site might not honour the sort (more than 10 pages).
            self.set_edges(f, newest_row + (last_files[-1:] if mode == 'tail' or pages > 10 else []))
        else:
            f['first_file'] = first.files[:1]   # first edge, completed by the full scan
        f['analysis'] = analysis_of(f['stats'], f.get('last_scan') or f.get('full_state'))
        self.save_folder(f)
        self.folders_read += 1
        build_tree(self.folders, self.cfg, self.anchors)
        self.log('%s: %d new, %d page(s), total %d [%s]%s' % (f['relpath'], new, read, first.total, mode,
                                                             ' -> %s' % f['analysis'] if f['analysis'] else ''))

    def full_scan(self, f):
        """Resumable full scan of a big folder, checkpointed (in the journal) after every page."""
        if f.get('full_state') != 'running':
            f.update(full_state='running', full_resume_page=2)
        p = max(2, int(f.get('full_resume_page') or 2))
        if p > 2:
            p -= 1   # one page of overlap in case rows shifted
        pages = max(1, math.ceil((f.get('total') or 0) / PAGE_SIZE))
        self.log('%s: full scan from page %d / %d' % (f['relpath'], p, pages))
        pass_ids, new, found, last_files = set(), 0, {}, []
        while p <= pages:
            self.phase = 'full scans (%d queued)' % len(self.full_queue)
            self.current = '%s (page %d / %d)' % (f['relpath'], p, pages)
            r = self.fetch(f['url'], p)
            last_files = r.files or last_files
            pages = max(1, math.ceil(r.total / PAGE_SIZE))   # the folder can change while we read it
            found.update({sid: (name, href) for sid, name, href in r.folders})
            n, _ = self.store_files(f, r.files, pass_ids)
            new += n
            f.update(full_resume_page=p + 1, total=r.total, analysis=analysis_of(f['stats'], True))
            self.save_folder(f)
            if p % 50 == 0:
                self.log('  page %d / %d, %d new so far' % (p, pages, new))
            p += 1
        if found:
            self.sync_subfolders(f, found, complete=False)
        f.update(full_state='done', full_resume_page=None, full_done_at=now_iso(), last_scan=now_iso(),
                 analysis=analysis_of(f['stats'], True))
        self.set_edges(f, [tuple(x) for x in f.pop('first_file', None) or []] + last_files[-1:])
        self.save_folder(f)
        self.log('%s: full scan done, %d new -> %s' % (f['relpath'], new, f['analysis']))

    def run(self):
        now = dt.datetime.now(dt.timezone.utc)
        state = self.store.load_state()
        blocked = parse_iso(state.get('blocked_until'))
        if blocked and blocked > now:
            self.log('Paused after a block sign until %s (UTC). Clear it in the Crawl tab to force a run.' % state['blocked_until'])
            return {'status': 'paused'}
        started = now_iso()
        status = 'ok'
        build_tree(self.folders, self.cfg, self.anchors)
        try:
            roots = sorted((f for f in self.folders.values() if f['is_root']), key=lambda f: f['name'].lower())
            if self.only:
                roots = [f for f in roots if f['id'] in self.only or f['name'] in self.only]

            def visit(fid):
                f = self.folders[fid]
                if self.is_due(f, now):
                    try:
                        self.scan(f)
                    except (Blocked, StopRun):
                        raise
                    except Exception as e:
                        self.errors += 1
                        f.update(status='error', note=str(e))
                        self.save_folder(f)
                        self.log('%s: ERROR %s' % (f['relpath'], e))
                        return
                if f['eff_mode'] == 'skip':
                    return
                for c in list(f['children']):
                    visit(c)

            # Getting every file comes first, dates are secondary:
            # 0) dates of the roots only (a handful of requests; a static root then waits for its Rarely check)
            # 1) exploring: unread folders, due checks, new subfolders; 2) big full scans, shortest first
            # 3) dates of the subfolders, with what is left (at most max_lookups_per_run)
            run_roots = {r['id'] for r in roots}
            self.fill_numbers(run_roots, roots_only=True)
            for r in roots:
                visit(r['id'])
            for fid in sorted(self.full_queue, key=lambda x: self.folders[x].get('total') or 0):
                f = self.folders[fid]
                try:
                    self.full_scan(f)
                except (Blocked, StopRun):
                    raise
                except Exception as e:
                    self.errors += 1
                    f['note'] = str(e)
                    self.save_folder(f)
                    self.log('%s: ERROR %s' % (f['relpath'], e))
            self.fill_numbers(run_roots)
        except StopRun as e:
            status = 'stopped: %s' % e
            self.log('Run stopped: %s. The next run continues where this one stopped.' % e)
        except Blocked as e:
            until = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=float(self.s['block_cooldown_hours']))).strftime('%Y-%m-%dT%H:%M:%SZ')
            state['blocked_until'] = until
            status = 'blocked: %s' % e
            self.log('BLOCK SIGN: %s. No more requests until %s (UTC).' % (e, until))
        state.pop('fid_ref', None)
        state['fid_anchors'] = self.learned
        self.store.save_state(state)
        if self.errors and status == 'ok':
            status = 'errors: %d' % self.errors
        run = {'started': started, 'ended': now_iso(), 'status': status, 'requests': self.requests, 'date_requests': self.lookups,
               'new_files': self.new_files, 'new_jav': self.new_jav, 'warnings': self.warnings}
        self.store.journal([{'t': 'run', 'run': run}])
        self.phase, self.current = 'saving (merging the journal into data/files)', ''
        merged = self.store.merge_journal()
        self.phase = 'finished: %s' % status
        self.log('Done: %s, %d request(s), %d new file(s), %d JAV. Merged %d file(s) into data/files.%s' % (
            status, self.requests, self.new_files, self.new_jav, merged,
            ' %d warning(s).' % len(self.warnings) if self.warnings else ''))
        run['errors'] = self.errors
        return run


# ---------------------------------------------------------------- folders spotted while browsing (Probe tab)
SPOTTED_RE = re.compile(r'(?:https?://)?(?:www\.)?(?:rapidgator\.net|rg\.to)/folder/(\d+)/([^\s"\'<>?#]+?\.html)', re.I)
LINE_DATE_RE = re.compile(r'\b(20\d\d-\d\d-\d\d)')
LINE_URL_RE = re.compile(r'https?://[^\s"\'<>]+')


def parse_spotted(text):
    """{folder id: {...}} for every folder link in pasted text. The userscript's lines are
    'folder URL <tab> date <tab> page it was seen on', but any text with folder links works (a forum post, a list)."""
    out = {}
    for line in text.splitlines():
        for m in SPOTTED_RE.finditer(line):
            if m.group(1) in out:
                continue
            fid, url, name = parse_folder_url('%s/folder/%s/%s' % (BASE, m.group(1), m.group(2)))
            d = LINE_DATE_RE.search(line)
            src = next((u for u in LINE_URL_RE.findall(line) if not SPOTTED_RE.search(u)), None)
            out[fid] = {'id': fid, 'url': url, 'name': name, 'seen_at': d.group(1) if d else None, 'seen_on': src}
    return out


def known_codes(store):
    """Every scene code already stored from the folders you watch."""
    return {r.code for root in store.root_ids_with_files() for r in store.cached_files(root) if r.code}


def probe_folder(c, url, have):
    """A sample of a folder you don't watch: page 1 newest first and, when there are more pages, the last page
    (both ends of the folder; 1-2 requests). Then the date of its newest file when the site honours the order
    (small folders, 1 more request). have: the scene codes you already have."""
    first = c.fetch(url, 1, newest_first=True)
    pages = max(1, math.ceil((first.total or 0) / PAGE_SIZE))
    rows = list(first.files)
    if pages > 1:
        seen = {r[0] for r in rows}
        rows += [r for r in c.fetch(url, pages, newest_first=True).files if r[0] not in seen]
    jav_files, videos, codes = 0, 0, set()
    for fid, name, size, href in rows:
        code, mb, big, is_jav = c.cls.classify(name, size)
        videos += big
        if is_jav:
            jav_files += 1
            codes.add(code)
    c.rows_seen += len(rows)
    new = sorted(codes - have)
    total_files = max(0, (first.total or 0) - (len(first.folders) if pages == 1 else 0))   # subfolders count in the total
    res = {'status': 'ok', 'total': first.total, 'pages': pages, 'sample_files': len(rows), 'subfolders': len(first.folders),
           'subfolder_names': [n for _, n, _ in first.folders[:10]], 'videos': videos, 'jav_files': jav_files,
           'scenes': len(codes), 'new_scenes': len(new), 'new_codes': new[:40],
           'new_prefixes': [p for p, _ in collections.Counter(x.rsplit('-', 1)[0] for x in new).most_common(8)],
           # whole folder, if it is like the sample: new scenes per file sampled x files in the folder
           'est_new_scenes': round(len(new) / len(rows) * total_files) if rows else 0,
           'newest_at': None}
    small_max = int(c.s['small_folder_max_pages']) * PAGE_SIZE
    if first.files and (first.total or 0) <= small_max:
        n = c.file_number(BASE + first.files[0][3])
        t = fid_time(n, c.anchors, c.s) if n else None
        res['newest_at'] = t.strftime('%Y-%m-%dT%H:%M:%SZ') if t else None
    return res


def probe_spotted(store, ids, log=print, stop_event=None, on_start=None):
    """Probes the spotted folders given (Probe tab), with the crawl's pauses and block handling.
    Call it holding the crawl lock. Each result is saved as soon as it is known."""
    c = Crawler(store, log=log, stop_event=stop_event)
    if on_start:
        on_start(c)
    state = store.load_state()
    blocked = parse_iso(state.get('blocked_until'))
    if blocked and blocked > dt.datetime.now(dt.timezone.utc):
        log('Paused after a block sign until %s (UTC). Clear it in the Crawl tab to probe anyway.' % state['blocked_until'])
        return {'status': 'paused'}
    spotted = store.load_spotted()
    todo = [spotted[i] for i in ids if i in spotted]
    c.phase = 'probing: reading the scene codes you already have'
    have = known_codes(store)
    log('Probing %d folder(s); you have %d scene codes.' % (len(todo), len(have)))
    status, done = 'ok', 0

    def keep(fid, res):
        def change(d):
            if fid in d:
                d[fid]['probe'] = res
        store.update_spotted(change)
    try:
        for n, s in enumerate(todo, 1):
            c.phase, c.current = 'probing %d/%d' % (n, len(todo)), s['name']
            try:
                res = probe_folder(c, s['url'], have)
                msg = '%s item(s), %d JAV file(s) in a sample of %d, %d scene(s), %d new (~%d in the folder)' % (
                    res['total'], res['jav_files'], res['sample_files'], res['scenes'], res['new_scenes'], res['est_new_scenes'])
            except Gone:
                res, msg = {'status': 'gone'}, 'gone (404)'
            except OddPage as e:
                res, msg = {'status': 'odd', 'note': str(e)}, str(e)
            res['at'] = now_iso()
            keep(s['id'], res)
            c.folders_read += 1
            done += 1
            log('  %s: %s' % (s['name'], msg))
    except StopRun as e:
        status = 'stopped: %s' % e
    except Blocked as e:
        until = (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=float(c.s['block_cooldown_hours']))).strftime('%Y-%m-%dT%H:%M:%SZ')
        state = store.load_state()
        state['blocked_until'] = until
        store.save_state(state)
        status = 'blocked: %s' % e
        log('BLOCK SIGN: %s. No more requests until %s (UTC).' % (e, until))
    c.phase, c.current = 'finished: %s' % status, ''
    log('Probe done: %s, %d folder(s), %d request(s).' % (status, done, c.requests))
    return {'status': status, 'probed': done, 'requests': c.requests}


# ---------------------------------------------------------------- reading files (UI, analyse)
def tree_now(store):
    cfg = store.load_config()
    return cfg, build_tree(store.load_folders(), cfg, anchors_of(store.load_state()))


def all_files(store, folders):
    roots = set(store.root_ids_with_files())
    for root in sorted(roots):
        for r in store.cached_files(root):
            yield r


def reanalyse(store):
    """Re-applies the current JAV rule to every stored file and recomputes the folder counts (no requests).
    Call only while holding the crawl lock."""
    store.merge_journal()
    cfg = store.load_config()
    cls = Classifier(cfg['settings'])
    folders = store.load_folders(with_journal=False)
    for f in folders.values():
        f['stats'] = empty_stats()
    n = 0
    for root in store.root_ids_with_files():
        recs = list(store.iter_files(root))
        for r in recs:
            r['code'], r['mb'], big_video, r['jav'] = cls.classify(r['name'], r['size'])
            f = folders.get(r['folder'])
            if f:
                f['stats']['files'] += 1
                f['stats']['big_videos'] += big_video
                f['stats']['jav'] += r['jav']
        store.rewrite_files(root, recs)
        n += len(recs)
    for f in folders.values():
        f['analysis'] = analysis_of(f['stats'], f.get('last_scan') or f.get('full_state'))
    store.save_folders(folders)
    return n


# ---------------------------------------------------------------- single-run lock (across processes)
class CrawlLock:
    def __init__(self, data_dir):
        self.path = Path(data_dir) / 'crawl.lock'
        self.fh = None

    def __enter__(self):
        self.fh = open(self.path, 'a+')
        self.fh.seek(0)
        try:
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.fh.close()
            raise RuntimeError('A crawl is already running.')
        return self

    def __exit__(self, *exc):
        try:
            if os.name == 'nt':
                import msvcrt
                self.fh.seek(0)
                msvcrt.locking(self.fh.fileno(), msvcrt.LK_UNLCK, 1)
        finally:
            self.fh.close()
