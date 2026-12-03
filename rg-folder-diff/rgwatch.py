"""rgwatch: watch public Rapidgator folders, keep every file seen in plain JSON files, search them and copy the links you want into JDownloader.

    python rgwatch.py                  # web UI on http://127.0.0.1:8765 (opens the browser)
    python rgwatch.py crawl            # one crawl run (nightly script); exit 0 ok, 1 errors, 2 already running, 3 paused/block sign
    python rgwatch.py add URL          # add a root folder to data/config.json
    python rgwatch.py analyse          # re-apply the JAV rule to every stored file (after changing settings; no requests)
"""
import argparse
import collections
import datetime as dt
import json
import os
import re
import sys
import threading
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import rg_core as core
from rg_store import DEFAULT_SETTINGS, Store, file_url, now_iso

HOME = Path(os.environ.get('RGWATCH_HOME') or core.APP_DIR)   # where data/ and out/ live
OUT_DIR = HOME / 'out'
STORE = Store(HOME)


def file_logger(prefix):
    (OUT_DIR / 'logs').mkdir(parents=True, exist_ok=True)
    path = OUT_DIR / 'logs' / ('%s-%s.log' % (dt.datetime.now().strftime('%Y%m%d-%H%M%S'), prefix))

    def log(msg):
        line = '%s %s' % (dt.datetime.now().strftime('%H:%M:%S'), msg)
        with open(path, 'a', encoding='utf-8') as fh:
            fh.write(line + '\n')
        return line
    return log


def run_crawl(log, max_requests=None, only=None, stop_event=None, on_start=None):
    with core.CrawlLock(STORE.data):
        crawler = core.Crawler(STORE, log=log, max_requests=max_requests, only=only, stop_event=stop_event)
        if on_start:
            on_start(crawler)
        return crawler.run()


def add_root(url):
    fid, full, name = core.parse_folder_url(url)
    cfg = STORE.load_config()
    if fid not in core.root_ids(cfg):
        cfg['roots'].append(full)
        STORE.save_config(cfg)
    core.sync_roots(STORE, cfg)
    return fid, name


# ---------------------------------------------------------------- web UI
class CrawlManager:
    """The one background job of the UI: a crawl or a probe (never both: they share the crawl lock and the pauses)."""

    def __init__(self):
        self.kind = None
        self.thread = None
        self.stop_event = threading.Event()
        self.lines = collections.deque(maxlen=400)
        self.result = None
        self.crawler = None

    @property
    def running(self):
        return self.thread is not None and self.thread.is_alive()

    def start(self, max_requests=None, only=None):
        self.start_job('crawl', lambda log, on_start: run_crawl(log, max_requests, only, self.stop_event, on_start=on_start))

    def start_probe(self, ids):
        def job(log, on_start):
            with core.CrawlLock(STORE.data):
                return core.probe_spotted(STORE, ids, log, self.stop_event, on_start=on_start)
        self.start_job('probe', job)

    def start_job(self, kind, job):
        if self.running:
            raise RuntimeError('A %s is already running.' % self.kind)
        self.kind = kind
        self.stop_event.clear()
        self.lines.clear()
        self.result = None
        self.crawler = None
        to_file = file_logger(kind)

        def log(msg):
            self.lines.append(to_file(msg))

        def work():
            try:
                self.result = job(log, lambda c: setattr(self, 'crawler', c))
            except Exception as e:
                log('ERROR: %s' % e)
                self.result = {'status': 'error: %s' % e}
        self.thread = threading.Thread(target=work, daemon=True)
        self.thread.start()


CRAWL = CrawlManager()
TREE_FIELDS = ('id', 'name', 'url', 'relpath', 'children', 'is_root', 'mode', 'eff_mode', 'eff_why', 'interval_hours', 'eff_interval',
               'status', 'note', 'total', 'stats', 'analysis', 'full_state', 'full_resume_page', 'last_scan', 'last_new', 'is_new', 'newest_at', 'newest_complete')


def api_spotted():
    """The spotted folders, with what rgwatch already knows about each (a root, a folder under one, skipped)."""
    _, folders = core.tree_now(STORE)
    items = []
    for s in STORE.load_spotted().values():
        f = folders.get(s['id'])
        known = {'relpath': f['relpath'], 'is_root': f['is_root'], 'skip': f['eff_mode'] == 'skip'} if f else None
        items.append(dict(s, known=known))
    return {'items': items, 'running': CRAWL.running, 'kind': CRAWL.kind}


def api_tree():
    cfg, folders = core.tree_now(STORE)
    out = []
    for f in folders.values():
        d = {k: f.get(k) for k in TREE_FIELDS}
        d['parent'] = None if f['is_root'] or f.get('parent') not in folders else f['parent']
        out.append(d)
    return {'folders': out, 'crawl_running': CRAWL.running, 'reviewed_at': cfg.get('reviewed_at'),
            'paused_until': STORE.load_state().get('blocked_until'), 'data_dir': str(STORE.data)}


def natural(s):
    """Sort key: 'SIVR-99' before 'SIVR-100', case ignored."""
    return [int(x) if i % 2 else x for i, x in enumerate(NUM_SPLIT.split((s or '').lower()))]


NUM_SPLIT = re.compile(r'(\d+)')
FILE_SORT = {'scene': lambda r: (r.code is None, natural(r.code), natural(r.name)), 'file': lambda r: natural(r.name),
             'size': lambda r: (r.mb or 0, natural(r.name)), 'seen': lambda r: (r.seen, r.folder, r.name)}
GROUP_SORT = {'scene': lambda g: natural(g['code']), 'files': lambda g: (g['parts'], natural(g['code'])),
              'seen': lambda g: (g['seen'], g['code'])}


def api_files(q):
    cfg, folders = core.tree_now(STORE)
    ids = None
    if q.get('folder'):
        ids, stack = set(), [q['folder']]
        while stack:
            x = stack.pop()
            if x in folders and x not in ids:
                ids.add(x)
                stack.extend(folders[x]['children'])
    text = (q.get('q') or '').lower()
    videos = core.words(cfg['settings']['video_extensions']) if (q.get('type') or 'video') == 'video' else None   # video | all
    min_mb = float(cfg['settings']['jav_min_video_mb'] or 0)   # a video smaller than that (samples, 0-byte uploads) is not one
    patterns = []
    for key in ('rx', 'rx2'):                    # your regex (e.g. from the Tampermonkey script), the JAV codes box
        src = (q.get(key) or '').strip()
        if src.lower().startswith('regex:'):
            src = src[6:]
        if src:
            try:
                patterns.append(re.compile(src, re.IGNORECASE))
            except re.error as e:
                raise ValueError('regex: %s' % e)
    broken = STORE.not_working()
    nw = q.get('nw') or 'hide'                  # not working files: hide | show | only
    rows = []
    nw_count = 0                                # files matching the other filters that are marked not working
    for r in core.all_files(STORE, folders):
        if ids is not None and r.folder not in ids:
            continue
        if videos is not None and (r.name.rpartition('.')[2].lower() not in videos or (r.mb is not None and r.mb < min_mb)):
            continue
        # search text, JAV codes, regex: a file matching any of them is listed (the results add up)
        if (text or patterns) and not ((text and (text in r.name.lower() or text in (r.code or '').lower()))
                                       or any(rx.search(r.name) for rx in patterns)):
            continue
        is_broken = r.id in broken
        nw_count += is_broken
        if (nw == 'hide' and is_broken) or (nw == 'only' and not is_broken):
            continue
        rows.append(r)
    if q.get('links') == '1':                   # every link that matches, for the clipboard (JDownloader's LinkGrabber)
        rows.sort(key=lambda r: (r.code or '~', r.name))
        return ''.join(file_url(r) + '\r\n' for r in rows)
    limit, offset = min(int(q.get('limit', 200)), 2000), int(q.get('offset', 0))
    path = lambda fid: folders[fid]['relpath'] if fid in folders else fid
    sort, desc = q.get('sort') or 'seen', q.get('dir', 'desc') != 'asc'   # column to sort on (scene, file, size, seen; files when grouped)
    if q.get('group') == 'code':
        groups = {}
        for r in rows:
            if r.code:
                g = groups.setdefault(r.code, {'code': r.code, 'parts': 0, 'seen': r.seen, 'name': r.name, 'folders': set()})
                g['parts'] += 1
                g['seen'] = min(g['seen'], r.seen)
                g['folders'].add(path(r.folder))
        items = sorted(groups.values(), key=GROUP_SORT.get(sort, GROUP_SORT['seen']), reverse=desc)
        page = [dict(g, folders=sorted(g['folders'])) for g in items[offset:offset + limit]]
        return {'total': len(items), 'not_working': nw_count, 'items': page}
    rows.sort(key=FILE_SORT.get(sort, FILE_SORT['seen']), reverse=desc)
    return {'total': len(rows), 'not_working': nw_count, 'items': [dict(r._asdict(), url=file_url(r), folder_path=path(r.folder), not_working=r.id in broken)
                                          for r in rows[offset:offset + limit]]}


def typed_setting(key, value):
    default = DEFAULT_SETTINGS[key]
    if isinstance(default, bool):
        return value in (True, 1, '1', 'true', 'True', 'yes', 'on')
    if isinstance(default, (int, float)) or default is None:
        if value in (None, ''):
            if default is None:
                return None
            raise ValueError('%s needs a number' % key)
        v = float(value)
        return int(v) if v.is_integer() and isinstance(default, int) else v
    return str(value)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype='application/json; charset=utf-8'):
        data = body if isinstance(body, bytes) else (json.dumps(body) if not isinstance(body, str) else body).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return json.loads(self.rfile.read(n) or b'{}') if n else {}

    def do_GET(self):
        self.route('GET')

    def do_POST(self):
        self.route('POST')

    def do_DELETE(self):
        self.route('DELETE')

    def route(self, method):
        u = urllib.parse.urlsplit(self.path)
        q = {k: v[-1] for k, v in urllib.parse.parse_qs(u.query).items()}
        p = u.path.rstrip('/') or '/'
        if method != 'GET' and self.headers.get('X-Rgwatch') != '1':   # blocks cross-site form posts
            return self.send(403, {'error': 'missing X-Rgwatch header'})
        try:
            if p == '/' and method == 'GET':
                return self.send(200, (core.APP_DIR / 'ui.html').read_bytes(), 'text/html; charset=utf-8')
            res = self.api(method, p, q)
            return self.send(200, res, 'text/plain; charset=utf-8') if isinstance(res, str) else self.send(200, res)
        except KeyError as e:
            self.send(404, {'error': 'not found: %s' % e})
        except Exception as e:
            self.send(400, {'error': str(e)})

    def api(self, method, p, q):
        parts = p.strip('/').split('/')
        if p == '/api/tree':
            return api_tree()
        if p == '/api/files':
            return api_files(q)
        if p == '/api/roots':
            if method == 'POST':
                fid, name = add_root(self.body()['url'])
                return {'id': fid, 'name': name}
            if method == 'DELETE':   # stop scanning a root; forget=1 also deletes what was collected under it
                fid = q['id']
                cfg = STORE.load_config()
                cfg['roots'] = [u for u in cfg['roots'] if core.parse_folder_url(u)[0] != fid]
                STORE.save_config(cfg)
                if q.get('forget') == '1':
                    with core.CrawlLock(STORE.data):
                        STORE.merge_journal()
                        folders = STORE.load_folders(with_journal=False)
                        gone = [k for k, f in folders.items() if f.get('root') == fid]
                        for k in gone:
                            del folders[k]
                        STORE.save_folders(folders)
                        fp = STORE.root_file(fid)
                        if fp.exists():
                            fp.unlink()
                    return {'forgotten_folders': len(gone)}
                return {'ok': True}
        if len(parts) >= 3 and parts[:2] == ['api', 'folder']:
            fid = parts[2]
            action = parts[3] if len(parts) > 3 else ''
            if method == 'POST' and action == '':
                b = self.body()
                ch = {}
                if 'mode' in b:
                    if b['mode'] not in core.MODES:
                        raise ValueError('mode must be one of %s' % ', '.join(core.MODES))
                    ch['mode'] = b['mode']
                if 'interval_hours' in b:
                    ch['interval_hours'] = float(b['interval_hours']) if b['interval_hours'] not in (None, '') else None
                STORE.update_folder_cfg(fid, **ch)
                return {'ok': True}
            if method == 'POST' and action == 'checknow':
                STORE.update_folder_cfg(fid, check_requested=now_iso())
                return {'ok': True}
            if method == 'POST' and action == 'rescan':
                t = now_iso()
                STORE.update_folder_cfg(fid, check_requested=t, full_rescan_requested=t)
                return {'ok': True}
        if p == '/api/reviewed' and method == 'POST':
            cfg = STORE.load_config()
            cfg['reviewed_at'] = now_iso()
            STORE.save_config(cfg)
            return {'ok': True}
        if p == '/api/files/notworking' and method == 'POST':
            b = self.body()
            return {'count': STORE.set_not_working(str(b['id']), bool(b.get('on', True)), str(b.get('name') or ''))}
        if p == '/api/settings':
            cfg = STORE.load_config()
            if method == 'POST':
                for k, v in self.body().items():
                    if k in DEFAULT_SETTINGS:
                        cfg['settings'][k] = typed_setting(k, v)
                STORE.save_config(cfg)
            return {'settings': cfg['settings'], 'paused_until': STORE.load_state().get('blocked_until')}
        if p == '/api/pause/clear' and method == 'POST':
            st = STORE.load_state()
            st.pop('blocked_until', None)
            STORE.save_state(st)
            return {'ok': True}
        if p == '/api/analyse' and method == 'POST':
            with core.CrawlLock(STORE.data):
                return {'files': core.reanalyse(STORE)}
        if p == '/api/runs':
            return {'items': STORE.runs()}
        if p == '/api/crawl':
            if method == 'POST':
                b = self.body()
                CRAWL.start(b.get('max_requests') or None, b.get('only') or None)
            return {'running': CRAWL.running, 'kind': CRAWL.kind, 'lines': list(CRAWL.lines), 'result': CRAWL.result,
                    'progress': CRAWL.crawler.status() if CRAWL.crawler else None}
        if p == '/api/spotted':
            return api_spotted()
        if p == '/api/spotted/add' and method == 'POST':
            found = core.parse_spotted(self.body().get('text') or '')

            def add(d):
                n = 0
                for fid, s in found.items():
                    if fid in d:
                        for k in ('seen_at', 'seen_on'):
                            d[fid][k] = d[fid].get(k) or s[k]
                    else:
                        d[fid] = dict(s, added=now_iso(), state='new', probe=None)
                        n += 1
                return n
            return {'found': len(found), 'added': STORE.update_spotted(add)}
        if p == '/api/spotted/probe' and method == 'POST':
            ids = self.body().get('ids')
            if not ids:     # every folder not probed yet, that you don't watch and didn't ignore
                _, folders = core.tree_now(STORE)
                ids = [s['id'] for s in STORE.load_spotted().values()
                       if not s.get('probe') and s.get('state') != 'ignored' and s['id'] not in folders]
            if ids:
                CRAWL.start_probe(ids)
            return {'count': len(ids)}
        if p == '/api/spotted/set' and method == 'POST':
            b = self.body()
            fid, action = str(b['id']), b['action']
            if action == 'watch':
                add_root(STORE.load_spotted()[fid]['url'])
            elif action in ('ignore', 'unignore'):
                STORE.update_spotted(lambda d: d[fid].update(state='ignored' if action == 'ignore' else 'new') if fid in d else None)
            elif action == 'remove':
                STORE.update_spotted(lambda d: d.pop(fid, None))
            else:
                raise ValueError('unknown action: %s' % action)
            return {'ok': True}
        if p == '/api/crawl/stop' and method == 'POST':
            CRAWL.stop_event.set()
            return {'ok': True}
        raise KeyError(p)


def serve(port, open_browser):
    try:   # leftovers of a crashed run
        with core.CrawlLock(STORE.data):
            STORE.merge_journal()
    except RuntimeError:
        pass
    core.sync_roots(STORE)
    httpd = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    url = 'http://127.0.0.1:%d/' % port
    print('rgwatch UI on %s (Ctrl+C to quit)' % url)
    if open_browser:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


def main():
    ap = argparse.ArgumentParser(description='Watch Rapidgator folders; search them and copy the links you want into JDownloader.')
    sub = ap.add_subparsers(dest='cmd')
    s = sub.add_parser('serve', help='web UI (default)')
    s.add_argument('--port', type=int, default=8765)
    s.add_argument('--no-browser', action='store_true')
    c = sub.add_parser('crawl', help='one crawl run')
    c.add_argument('--max-requests', type=int)
    c.add_argument('--only', nargs='*', help='root folder ids or names')
    a = sub.add_parser('add', help='add a root folder')
    a.add_argument('url')
    sub.add_parser('analyse', help='re-apply the JAV rule to every stored file (no requests)')
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):   # nightly script redirects output: cp1252 would choke on Japanese names
        stream.reconfigure(encoding='utf-8', errors='replace')

    if args.cmd in (None, 'serve'):
        serve(getattr(args, 'port', 8765), not getattr(args, 'no_browser', False))
    elif args.cmd == 'crawl':
        to_file = file_logger('crawl')

        def log(msg):
            print(to_file(msg), flush=True)
        try:
            r = run_crawl(log, args.max_requests, args.only)
        except RuntimeError as e:
            print(e)
            sys.exit(2)
        st = r['status']
        sys.exit(3 if st == 'paused' or st.startswith('blocked') else 1 if r.get('errors') else 0)
    elif args.cmd == 'add':
        fid, name = add_root(args.url)
        print('root folder %s (%s) is in %s' % (fid, name, STORE.config_path))
    elif args.cmd == 'analyse':
        with core.CrawlLock(STORE.data):
            print('%d file(s) re-analysed.' % core.reanalyse(STORE))


if __name__ == '__main__':
    main()
