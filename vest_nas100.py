"""Read-only Vest Markets public candles: multi-symbol, multi-timeframe, local history merging,
and background auto-collector. No account, cookies, or trading endpoints."""
from datetime import datetime, timezone, timedelta
import csv
import json
import math
import os
import threading
import time
from pathlib import Path
from flask import jsonify, request, send_file
import requests

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
COLLECTOR_STATE_FILE = DATA / '.collector_state.json'
SOURCE = 'https://api-gateway.hz.vestmarkets.com/v2/klines'
TW = timezone(timedelta(hours=8))
MAX_STORED_BARS = 25_000

SYMBOLS = {
    'NAS100': {'api': 'NDX-USD-PERP',  'name': 'NAS100',  'cat': '指數永續', 'decimals': 2, 'unit': '點'},
    'SPX500': {'api': 'SPX-USD-PERP',  'name': 'SPX500',  'cat': '指數永續', 'decimals': 2, 'unit': '點'},
    'BTC':    {'api': 'BTC-PERP',      'name': 'BTC',     'cat': '加密永續', 'decimals': 2, 'unit': 'USD'},
    'ETH':    {'api': 'ETH-PERP',      'name': 'ETH',     'cat': '加密永續', 'decimals': 2, 'unit': 'USD'},
    'SOL':    {'api': 'SOL-PERP',      'name': 'SOL',     'cat': '加密永續', 'decimals': 3, 'unit': 'USD'},
    'NVDA':   {'api': 'NVDA-USD-PERP', 'name': 'NVDA',    'cat': '美股永續', 'decimals': 2, 'unit': 'USD'},
    'TSLA':   {'api': 'TSLA-USD-PERP', 'name': 'TSLA',    'cat': '美股永續', 'decimals': 2, 'unit': 'USD'},
    'AAPL':   {'api': 'AAPL-USD-PERP', 'name': 'AAPL',    'cat': '美股永續', 'decimals': 2, 'unit': 'USD'},
    'EURUSD': {'api': 'EUR-USD-PERP',  'name': 'EUR/USD', 'cat': '外匯永續', 'decimals': 5, 'unit': ''},
}
SYMBOL_ORDER = ('NAS100', 'SPX500', 'BTC', 'ETH', 'SOL', 'NVDA', 'TSLA', 'AAPL', 'EURUSD')
DEFAULT_SYMBOL = 'NAS100'

INTERVALS = {
    '1m':  {'step': 60_000,     'label': '1 分鐘',  'ttl': 5},
    '5m':  {'step': 300_000,    'label': '5 分鐘',  'ttl': 8},
    '15m': {'step': 900_000,    'label': '15 分鐘', 'ttl': 10},
    '30m': {'step': 1_800_000,  'label': '30 分鐘', 'ttl': 12},
    '1h':  {'step': 3_600_000,  'label': '1 小時',  'ttl': 15},
    '4h':  {'step': 14_400_000, 'label': '4 小時',  'ttl': 20},
    '1d':  {'step': 86_400_000, 'label': '1 天',    'ttl': 30},
}
INTERVAL_ORDER = ('1m', '5m', '15m', '30m', '1h', '4h', '1d')
DEFAULT_INTERVAL = '5m'

gate = threading.Lock()
caches = {}


def normalize_symbol(value):
    if not value:
        return DEFAULT_SYMBOL
    key = str(value).strip().upper()
    if key in SYMBOLS:
        return key
    for k, spec in SYMBOLS.items():
        if spec['api'].upper() == key or spec['name'].upper() == key:
            return k
    raise ValueError(f'不支援的交易標的：{value}')


def normalize_interval(value):
    iv = (value or DEFAULT_INTERVAL).strip().lower()
    if iv not in INTERVALS:
        raise ValueError(f'不支援的 K 線週期：{value}')
    return iv


def filename_for(interval, symbol=DEFAULT_SYMBOL):
    sym = normalize_symbol(symbol)
    iv = normalize_interval(interval)
    return f'Vest_{sym}_{iv}.csv'


def parse_vest_filename(name):
    if not isinstance(name, str) or not name.startswith('Vest_') or not name.endswith('.csv'):
        return None
    core = name[len('Vest_'):-len('.csv')]
    if '_' not in core:
        return None
    sym, iv = core.rsplit('_', 1)
    if sym in SYMBOLS and iv in INTERVALS:
        return sym, iv
    return None


def interval_from_filename(name):
    parsed = parse_vest_filename(name)
    return parsed[1] if parsed else None


def symbol_from_filename(name):
    parsed = parse_vest_filename(name)
    return parsed[0] if parsed else None


def pull(interval=DEFAULT_INTERVAL, force=False, symbol=DEFAULT_SYMBOL):
    sym = normalize_symbol(symbol)
    iv = normalize_interval(interval)
    sym_spec = SYMBOLS[sym]
    iv_spec = INTERVALS[iv]
    step = iv_spec['step']
    ttl = iv_spec['ttl']
    cache_key = (sym, iv)
    with gate:
        cached = caches.get(cache_key)
        if not force and cached and time.time() - cached['received'] / 1000 < ttl:
            return cached
        res = requests.get(
            SOURCE,
            params={'symbol': sym_spec['api'], 'interval': iv, 'limit': 500},
            timeout=(4, 8),
        )
        res.raise_for_status()
        now = int(time.time() * 1000)
        indexed = {}
        for row in res.json()['data']:
            ts = int(row[0])
            o, h, l, c, v = map(float, row[1:6])
            if (
                ts % step
                or ts > now + 5000
                or not all(math.isfinite(q) for q in (o, h, l, c, v))
                or min(o, h, l, c) <= 0
                or l > h
            ):
                raise ValueError('invalid market data')
            h = max(h, o, c)
            l = min(l, o, c)
            v = max(0.0, v)
            indexed[ts] = [ts, o, h, l, c, v]
        rows = sorted(indexed.values())
        if len(rows) < 2:
            raise ValueError('no bars')
        result = dict(
            bars=rows,
            received=now,
            symbol=sym_spec['api'],
            symbol_id=sym,
            symbol_name=sym_spec['name'],
            decimals=sym_spec['decimals'],
            interval=iv,
            step_ms=step,
            label=iv_spec['label'],
            filename=filename_for(iv, sym),
        )
        caches[cache_key] = result
        return result


def _read_existing_csv(target):
    merged = {}
    if not target.is_file():
        return merged
    try:
        with target.open(encoding='utf-8-sig', newline='') as f:
            reader = csv.DictReader(f)
            for row in reader:
                raw_ts = row.get('timestamps') or row.get('timestamp')
                if not raw_ts:
                    continue
                dt = datetime.fromisoformat(raw_ts.strip())
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=TW)
                ts = int(dt.timestamp() * 1000)
                o = float(row['open'])
                h = float(row['high'])
                l = float(row['low'])
                c = float(row['close'])
                v = float(row.get('volume') or 0.0)
                if all(math.isfinite(q) for q in (o, h, l, c, v)) and min(o, h, l, c) > 0 and l <= h:
                    merged[ts] = [ts, o, max(h, o, c), min(l, o, c), c, max(0.0, v)]
    except (OSError, ValueError, KeyError, csv.Error):
        return {}
    return merged


def snapshot(data):
    sym = normalize_symbol(data.get('symbol_id') or data.get('symbol'))
    iv = normalize_interval(data.get('interval'))
    step = INTERVALS[iv]['step']
    closed_bars = [b for b in data['bars'] if b[0] + step <= data['received']]
    if len(closed_bars) < 40:
        raise ValueError('incomplete')
    DATA.mkdir(exist_ok=True)
    target = DATA / filename_for(iv, sym)
    with gate:
        merged = _read_existing_csv(target)
        prev_count = len(merged)
        for b in closed_bars:
            merged[b[0]] = b
        rows = [merged[k] for k in sorted(merged.keys())][-MAX_STORED_BARS:]
        tmp = target.with_suffix('.csv.part')
        with tmp.open('w', newline='', encoding='utf-8') as f:
            w = csv.writer(f)
            w.writerow(['timestamps', 'open', 'high', 'low', 'close', 'volume'])
            for t, *values in rows:
                w.writerow([datetime.fromtimestamp(t / 1000, TW).strftime('%Y-%m-%d %H:%M:%S'), *values])
        os.replace(tmp, target)
    start_iso = datetime.fromtimestamp(rows[0][0] / 1000, TW).strftime('%Y-%m-%dT%H:%M:%S')
    end_iso = datetime.fromtimestamp(rows[-1][0] / 1000, TW).strftime('%Y-%m-%dT%H:%M:%S')
    return dict(
        count=len(rows),
        added=max(0, len(rows) - prev_count),
        fetched=len(closed_bars),
        symbol_id=sym,
        interval=iv,
        label=INTERVALS[iv]['label'],
        step_ms=step,
        file_name=target.name,
        file_path=str(target),
        start_date=start_iso,
        end_date=end_iso,
    )


def describe_inventory():
    items = []
    if not DATA.exists():
        return items
    for p in sorted(DATA.glob('Vest_*.csv')):
        parsed = parse_vest_filename(p.name)
        if not parsed:
            continue
        sym, iv = parsed
        try:
            with p.open(encoding='utf-8-sig') as f:
                lines = [ln.strip() for ln in f if ln.strip()]
            if len(lines) <= 1:
                continue
            rows = len(lines) - 1
            start_d = lines[1].split(',', 1)[0].replace(' ', 'T')
            end_d = lines[-1].split(',', 1)[0].replace(' ', 'T')
            items.append({
                'file_name': p.name,
                'file_path': str(p),
                'symbol_id': sym,
                'symbol_name': SYMBOLS[sym]['name'],
                'interval': iv,
                'label': INTERVALS[iv]['label'],
                'rows': rows,
                'size_kb': round(p.stat().st_size / 1024, 1),
                'start_date': start_d,
                'end_date': end_d,
            })
        except OSError:
            pass
    return items


class BackgroundCollector:
    """Periodically syncs closed Vest candles into local CSV archives."""

    def __init__(self):
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread = None
        self.enabled = True
        self.every_minutes = 15
        self.symbols = ['NAS100']
        self.intervals = ['1m', '5m', '15m', '1h']
        self.last_run = None
        self.last_results = []
        self.running_sync = False
        self._load_state()

    def _load_state(self):
        try:
            if COLLECTOR_STATE_FILE.is_file():
                d = json.loads(COLLECTOR_STATE_FILE.read_text(encoding='utf-8'))
                if isinstance(d.get('enabled'), bool):
                    self.enabled = d['enabled']
                if isinstance(d.get('every_minutes'), int) and 5 <= d['every_minutes'] <= 120:
                    self.every_minutes = d['every_minutes']
                if isinstance(d.get('symbols'), list):
                    valid_s = [s for s in d['symbols'] if s in SYMBOLS]
                    if valid_s:
                        self.symbols = valid_s
                if isinstance(d.get('intervals'), list):
                    valid_i = [i for i in d['intervals'] if i in INTERVALS]
                    if valid_i:
                        self.intervals = valid_i
        except (OSError, ValueError):
            pass

    def _save_state(self):
        try:
            DATA.mkdir(exist_ok=True)
            COLLECTOR_STATE_FILE.write_text(json.dumps({
                'enabled': self.enabled,
                'every_minutes': self.every_minutes,
                'symbols': self.symbols,
                'intervals': self.intervals,
            }, ensure_ascii=False, indent=2), encoding='utf-8')
        except OSError:
            pass

    def sync_once(self):
        with self._lock:
            if self.running_sync:
                return self.last_results
            self.running_sync = True
            syms = list(self.symbols)
            ivs = list(self.intervals)
        results = []
        try:
            for sym in syms:
                for iv in ivs:
                    try:
                        data = pull(iv, force=True, symbol=sym)
                        snap = snapshot(data)
                        results.append({
                            'symbol_id': sym,
                            'interval': iv,
                            'ok': True,
                            'count': snap['count'],
                            'added': snap['added'],
                            'end_date': snap['end_date'],
                        })
                    except Exception as e:
                        results.append({'symbol_id': sym, 'interval': iv, 'ok': False, 'error': str(e)})
                    time.sleep(0.25)
        finally:
            with self._lock:
                self.running_sync = False
                self.last_run = datetime.now().isoformat(timespec='seconds')
                self.last_results = results
        return results

    def _loop(self):
        # Gentle startup delay so boot stays instant
        if self._stop.wait(12):
            return
        while not self._stop.is_set():
            if self.enabled:
                self.sync_once()
            wait_sec = max(300, self.every_minutes * 60)
            self._wake.wait(wait_sec)
            self._wake.clear()

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._loop, name='vest-collector', daemon=True)
        self._thread.start()

    def configure(self, enabled=None, every_minutes=None, symbols=None, intervals=None):
        with self._lock:
            if enabled is not None:
                self.enabled = bool(enabled)
            if every_minutes is not None:
                self.every_minutes = max(5, min(120, int(every_minutes)))
            if symbols is not None:
                valid = [normalize_symbol(s) for s in symbols if s]
                if valid:
                    self.symbols = list(dict.fromkeys(valid))
            if intervals is not None:
                valid = [normalize_interval(i) for i in intervals if i]
                if valid:
                    self.intervals = list(dict.fromkeys(valid))
            self._save_state()
        self._wake.set()

    def status(self):
        with self._lock:
            return {
                'enabled': self.enabled,
                'every_minutes': self.every_minutes,
                'symbols': list(self.symbols),
                'intervals': list(self.intervals),
                'running_sync': self.running_sync,
                'last_run': self.last_run,
                'last_results': list(self.last_results),
                'inventory': describe_inventory(),
            }


collector = BackgroundCollector()


def _describe_interval(iv, sym=DEFAULT_SYMBOL):
    spec = INTERVALS[iv]
    name = filename_for(iv, sym)
    path = DATA / name
    info = dict(
        id=iv,
        label=spec['label'],
        step_ms=spec['step'],
        filename=name,
        cached=path.is_file(),
        rows=0,
    )
    if path.is_file():
        try:
            with path.open(encoding='utf-8-sig') as f:
                lines = [ln for ln in f if ln.strip()]
            if len(lines) > 1:
                info['rows'] = len(lines) - 1
                info['start_date'] = lines[1].split(',', 1)[0].replace(' ', 'T')
                info['end_date'] = lines[-1].split(',', 1)[0].replace(' ', 'T')
        except OSError:
            pass
    return info


def install(app):
    collector.start()

    @app.get('/nas100')
    def vest_page():
        return send_file(ROOT / 'kronos_ui' / 'index.html', max_age=0, conditional=False)

    @app.get('/api/vest-symbols')
    def vest_symbols():
        return jsonify(
            symbols=[{'id': k, **SYMBOLS[k]} for k in SYMBOL_ORDER],
            default=DEFAULT_SYMBOL,
        )

    @app.get('/api/vest-intervals')
    def vest_intervals():
        sym = request.args.get('symbol', DEFAULT_SYMBOL)
        try:
            sym = normalize_symbol(sym)
        except ValueError as e:
            return jsonify(error=str(e)), 400
        return jsonify(
            symbol=sym,
            intervals=[_describe_interval(iv, sym) for iv in INTERVAL_ORDER],
            default=DEFAULT_INTERVAL,
        )

    @app.get('/api/vest-bars')
    def vest_bars():
        sym = request.args.get('symbol', DEFAULT_SYMBOL)
        iv = request.args.get('interval', DEFAULT_INTERVAL)
        force = request.args.get('force') in ('1', 'true')
        try:
            result = jsonify(pull(iv, force=force, symbol=sym))
        except ValueError as e:
            if '不支援' in str(e):
                return jsonify(error=str(e)), 400
            return jsonify(error='暫時無法確認 Vest 行情，稍後會自動重試。'), 503
        except (requests.RequestException, KeyError, TypeError, IndexError):
            return jsonify(error='暫時無法確認 Vest 行情，稍後會自動重試。'), 503
        result.headers['Cache-Control'] = 'no-store'
        return result

    @app.post('/api/vest-snapshot')
    def vest_snapshot():
        body = request.get_json(silent=True) or {}
        sym = body.get('symbol', DEFAULT_SYMBOL)
        iv = body.get('interval', DEFAULT_INTERVAL)
        try:
            sym = normalize_symbol(sym)
            iv = normalize_interval(iv)
            step = INTERVALS[iv]['step']
            data = pull(iv, force=bool(body.get('force')), symbol=sym)
            if data['received'] - data['bars'][-1][0] > max(step * 2, 600_000):
                return jsonify(error='行情延遲，請稍後重試。'), 503
            return jsonify(snapshot(data))
        except ValueError as e:
            if '不支援' in str(e):
                return jsonify(error=str(e)), 400
            return jsonify(error='無法取得足夠的已收盤 K 線，請稍後再試。'), 503
        except (OSError, requests.RequestException, TypeError, KeyError, IndexError):
            return jsonify(error='無法取得足夠的已收盤 K 線，請稍後再試。'), 503

    @app.get('/api/collector')
    def get_collector():
        return jsonify(collector.status())

    @app.post('/api/collector')
    def update_collector():
        body = request.get_json(silent=True) or {}
        try:
            if any(k in body for k in ('enabled', 'every_minutes', 'symbols', 'intervals')):
                collector.configure(
                    enabled=body.get('enabled'),
                    every_minutes=body.get('every_minutes'),
                    symbols=body.get('symbols'),
                    intervals=body.get('intervals'),
                )
            if body.get('action') == 'sync_now':
                collector.sync_once()
        except ValueError as e:
            return jsonify(error=str(e)), 400
        return jsonify(collector.status())
