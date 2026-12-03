"""Plain-text storage for rgwatch: everything is JSON you can open in an editor.

data/config.json          yours: root folder URLs, per-folder choices, settings (the crawler only reads it)
data/folders.json         every folder seen: counts, analysis, last check, scan progress
data/files/<root>.jsonl   permanent file list, one JSON object per line, one file per root folder
data/journal.jsonl        dynamic file: what a crawl run found, merged into the two above at the end of the run
data/not_working.txt      files you marked "not working": id <tab> date <tab> name, one per line
data/spotted.json         folders you spotted while browsing (pasted in the Probe tab) and what a probe found
data/runs.jsonl           one line per crawl run
data/state.json           crawler state that is not yours to edit (pause after a block sign)
"""
import collections
import datetime as dt
import json
import os
import re
import sys
import threading
import time
from pathlib import Path

BASE = 'https://rapidgator.net'

DEFAULT_SETTINGS = {
    'delay_min_ms': 500,                # random pause between two requests, in whole milliseconds (JDownloader: a fixed 500)
    'delay_max_ms': 1000,
    'default_interval_hours': 24,       # "Need update" folders (and roots in Auto) are checked this often
    'container_interval_hours': None,   # Auto subfolders that hold subfolders: None = read once like the others
    'block_cooldown_hours': 24,         # after a block sign (403/429/503/captcha): no request until then
    'small_folder_max_pages': 50,       # folders up to this many pages are read in full at each check
    'tail_stop_pages': 2,               # big folders: stop after N pages in a row with nothing new
    'jav_min_video_mb': 500,            # a JAV file: scene code + (video of at least this size, or archive)
    'video_extensions': 'mp4 mkv avi wmv mov m4v ts',
    'archive_extensions': 'rar zip 7z',
    'ignored_prefixes': 'PART CD DISC EP VOL SEASON HD SD FHD UHD HQ BD HEVC AVC AAC MP VR LR TB SBS OU HBR SLR',   # not scene codes
    'no_jav_skips_subfolders': False,   # Auto: subfolders (not read yet) of a folder with big videos but no JAV are not read
    'static_after_days': 180,           # Auto roots (and containers): newest file older than this -> "Rarely" ("static"). 0 = off
    'rare_check_days': 180,             # "Rarely" folders (static or No JAV roots, or your choice) are checked this often
    'uploads_per_day': 150000,          # how fast the site's internal file number grows (dates past the last known point)
    'max_lookups_per_run': 300,         # newest-file lookups (file pages) per run; the backlog spreads over the next runs
}

CONFIG_HELP = {
    'roots': 'Root folder URLs to scan (rg.to or rapidgator.net).',
    'folders': 'Your choice per folder id: mode = auto | update ("Need update") | once | skip; interval_hours; '
               'check_requested / full_rescan_requested = timestamps of "check next run" / "full rescan".',
    'reviewed_at': 'Folders discovered after this time are shown as new.',
    'settings': 'See README.md.',
}


def now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def parse_iso(s):
    return dt.datetime.strptime(s, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc) if s else None


def replace_file(tmp, path):
    """os.replace, retried: on Windows it fails while another program (an editor, the UI) has the file open."""
    for attempt in range(50):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 49:
                raise
            time.sleep(0.2)


def write_json(path, obj):
    """Atomic write of pretty JSON (UTF-8, readable names)."""
    tmp = Path(str(path) + '.tmp')
    with open(tmp, 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)
        fh.write('\n')
    replace_file(tmp, path)


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default


FileRec = collections.namedtuple('FileRec', 'id folder name size mb code jav url seen')   # in-memory copy of a file line


def derived_url(fid, name):
    return '%s/file/%s/%s.html' % (BASE, fid, name.replace(' ', '%20'))


def file_url(rec):
    return rec.url or derived_url(rec.id, rec.name)


def safe_name(s):
    return re.sub(r'[\\/:*?"<>|]', '_', s).strip()[:80]


class Store:
    def __init__(self, home):
        self.home = Path(home)
        self.data = self.home / 'data'
        self.files_dir = self.data / 'files'
        self.files_dir.mkdir(parents=True, exist_ok=True)
        self.config_path = self.data / 'config.json'
        self.folders_path = self.data / 'folders.json'
        self.journal_path = self.data / 'journal.jsonl'
        self.not_working_path = self.data / 'not_working.txt'
        self.spotted_path = self.data / 'spotted.json'
        self.runs_path = self.data / 'runs.jsonl'
        self.state_path = self.data / 'state.json'
        self.lock = threading.RLock()
        self._cache = {}   # root id -> (mtime, size, [file records])
        if not self.config_path.exists():
            self.save_config({})

    # ---------------------------------------------------------------- config (yours)
    def load_config(self):
        cfg = read_json(self.config_path, {})
        cfg.setdefault('roots', [])
        cfg.pop('excludes', None)   # removed feature: set such folders to Skip instead
        cfg.setdefault('folders', {})
        cfg.setdefault('reviewed_at', None)
        settings = dict(DEFAULT_SETTINGS)
        raw = dict(cfg.get('settings') or {})
        for old, new in (('delay_min_s', 'delay_min_ms'), ('delay_max_s', 'delay_max_ms')):   # older configs: seconds
            if old in raw and new not in raw:
                raw[new] = int(round(float(raw[old]) * 1000))
        settings.update({k: v for k, v in raw.items() if k in DEFAULT_SETTINGS})
        cfg['settings'] = settings
        return cfg

    def save_config(self, cfg):
        with self.lock:
            out = {'_help': CONFIG_HELP}
            out.update({k: v for k, v in cfg.items() if k != '_help'})
            out.setdefault('roots', [])
            out.pop('excludes', None)
            out.setdefault('folders', {})
            out.setdefault('reviewed_at', None)
            s = dict(DEFAULT_SETTINGS)
            s.update(out.get('settings') or {})
            out['settings'] = s
            out['folders'] = {k: v for k, v in out['folders'].items() if v}   # drop empty entries
            write_json(self.config_path, out)

    def folder_cfg(self, cfg, fid):
        return cfg['folders'].get(fid) or {}

    def update_folder_cfg(self, fid, **changes):
        with self.lock:
            cfg = self.load_config()
            fc = dict(cfg['folders'].get(fid) or {})
            for k, v in changes.items():
                if v is None or v == '' or (k == 'mode' and v == 'auto'):
                    fc.pop(k, None)
                else:
                    fc[k] = v
            cfg['folders'][fid] = fc
            self.save_config(cfg)

    # ---------------------------------------------------------------- state (crawler)
    def load_state(self):
        return read_json(self.state_path, {})

    def save_state(self, state):
        with self.lock:
            write_json(self.state_path, state)

    # ---------------------------------------------------------------- folders
    def load_folders(self, with_journal=True):
        """{id: record} from folders.json, plus the folder records of an unmerged journal (live progress)."""
        folders = {f['id']: f for f in read_json(self.folders_path, {}).get('folders', [])}
        if with_journal and self.journal_path.exists():
            for rec in self._journal_lines():
                if rec.get('t') == 'folder':
                    folders[rec['f']['id']] = rec['f']
        return folders

    def save_folders(self, folders):
        with self.lock:
            paths = {}

            def path_of(fid, depth=0):
                if fid in paths:
                    return paths[fid]
                f = folders[fid]
                p = f['name'] if not f.get('parent') or f['parent'] not in folders or depth > 50 else path_of(f['parent'], depth + 1) + '/' + f['name']
                paths[fid] = p
                return p
            for fid in folders:
                folders[fid]['path'] = path_of(fid)
            ordered = sorted(folders.values(), key=lambda f: f['path'].lower())
            write_json(self.folders_path, {'folders': ordered})

    # ---------------------------------------------------------------- files (permanent, per root)
    def root_file(self, root_id, root_name=None):
        existing = sorted(self.files_dir.glob('%s *.jsonl' % root_id)) + sorted(self.files_dir.glob('%s.jsonl' % root_id))
        if existing:
            return existing[0]
        return self.files_dir / ('%s %s.jsonl' % (root_id, safe_name(root_name or ''))).replace(' .jsonl', '.jsonl')

    def iter_files(self, root_id):
        p = self.root_file(root_id)
        if not p.exists():
            return
        with open(p, encoding='utf-8') as fh:
            for line in fh:
                line = line.strip()
                if line:
                    yield json.loads(line)

    def known_ids(self, root_id):
        """Ids only; fast path: every line starts with {"id": "<32 hex>"."""
        p = self.root_file(root_id)
        ids = set()
        if not p.exists():
            return ids
        with open(p, encoding='utf-8') as fh:
            for line in fh:
                if line.startswith('{"id": "') and line[40:41] == '"':
                    ids.add(line[8:40])
                elif line.strip():
                    ids.add(json.loads(line)['id'])
        return ids

    def root_ids_with_files(self):
        out = []
        for p in self.files_dir.glob('*.jsonl'):
            m = re.match(r'^(\d+)', p.name)
            if m:
                out.append(m.group(1))
        return out

    def cached_files(self, root_id):
        """Compact file records (FileRec) of one root, cached in memory until the file changes (for the UI)."""
        p = self.root_file(root_id)
        if not p.exists():
            return []
        st = p.stat()
        c = self._cache.get(root_id)
        if c and c[0] == st.st_mtime and c[1] == st.st_size:
            return c[2]
        intern = sys.intern
        recs = []
        for r in self.iter_files(root_id):
            url = r.get('url')
            if url == derived_url(r['id'], r['name']):
                url = None   # rebuilt on demand: saves memory
            recs.append(FileRec(r['id'], intern(r['folder']), r['name'], intern(r.get('size') or ''), r.get('mb'),
                                intern(r['code']) if r.get('code') else None, bool(r.get('jav')), url, intern(r.get('seen') or '')))
        self._cache[root_id] = (st.st_mtime, st.st_size, recs)
        return recs

    def rewrite_files(self, root_id, records):
        p = self.root_file(root_id)
        tmp = Path(str(p) + '.tmp')
        with open(tmp, 'w', encoding='utf-8', newline='\n') as fh:
            for r in records:
                fh.write(json.dumps(r, ensure_ascii=False) + '\n')
        replace_file(tmp, p)

    # ---------------------------------------------------------------- journal (dynamic, merged at the end of a run)
    def journal(self, records):
        with self.lock:
            with open(self.journal_path, 'a', encoding='utf-8', newline='\n') as fh:
                for r in records:
                    fh.write(json.dumps(r, ensure_ascii=False) + '\n')
                fh.flush()

    def _journal_lines(self):
        with open(self.journal_path, encoding='utf-8') as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except ValueError:
                    pass   # a line cut by a crash

    def merge_journal(self):
        """Folds journal.jsonl into folders.json, files/*.jsonl and runs.jsonl, then deletes it.
        Call only while holding the crawl lock."""
        with self.lock:
            if not self.journal_path.exists():
                return 0
            folders = self.load_folders(with_journal=True)
            by_root, runs = {}, []
            for rec in self._journal_lines():
                if rec.get('t') == 'file':
                    by_root.setdefault(rec['root'], []).append(rec['r'])
                elif rec.get('t') == 'run':
                    runs.append(rec['run'])
            n = 0
            for root, recs in by_root.items():
                known = self.known_ids(root)
                name = folders.get(root, {}).get('name')
                with open(self.root_file(root, name), 'a', encoding='utf-8', newline='\n') as fh:
                    for r in recs:
                        if r['id'] not in known:
                            known.add(r['id'])
                            fh.write(json.dumps(r, ensure_ascii=False) + '\n')
                            n += 1
            self.save_folders(folders)
            if runs:
                with open(self.runs_path, 'a', encoding='utf-8', newline='\n') as fh:
                    for r in runs:
                        fh.write(json.dumps(r, ensure_ascii=False) + '\n')
            os.remove(self.journal_path)
            return n

    # ---------------------------------------------------------------- folders spotted while browsing (Probe tab)
    def load_spotted(self):
        """{folder id: {id, url, name, added, seen_at, seen_on, state ('new' | 'ignored'), probe}}"""
        return read_json(self.spotted_path, {})

    def update_spotted(self, change):
        """Load, change (a function that edits the dict in place), save: one at a time (UI and a probe both write)."""
        with self.lock:
            spotted = self.load_spotted()
            result = change(spotted)
            write_json(self.spotted_path, spotted)
            return result

    # ---------------------------------------------------------------- files marked "not working"
    def not_working(self):
        """{file id: 'date<tab>name'} of the files you marked "not working"."""
        out = {}
        try:
            with open(self.not_working_path, encoding='utf-8') as fh:
                for line in fh:
                    fid, _, rest = line.rstrip('\n').partition('\t')
                    if fid.strip():
                        out[fid.strip()] = rest
        except FileNotFoundError:
            pass
        return out

    def set_not_working(self, fid, on, name=''):
        with self.lock:
            marks = self.not_working()
            if on:
                marks.setdefault(fid, '%s\t%s' % (now_iso()[:10], name))
            else:
                marks.pop(fid, None)
            tmp = Path(str(self.not_working_path) + '.tmp')
            with open(tmp, 'w', encoding='utf-8', newline='\n') as fh:
                for k, v in marks.items():
                    fh.write('%s\t%s\n' % (k, v))
            replace_file(tmp, self.not_working_path)
        return len(marks)

    def runs(self, limit=50):
        try:
            with open(self.runs_path, encoding='utf-8') as fh:
                lines = fh.readlines()[-limit:]
        except FileNotFoundError:
            return []
        return [json.loads(x) for x in reversed(lines) if x.strip()]
