"""Read-only Vest public candles with multi-timeframe support and local history merging.
No account, cookies or trading endpoints."""
from datetime import datetime, timezone, timedelta
import csv
import math
import os
import threading
import time
from pathlib import Path
from flask import jsonify, request, send_file
import requests

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
SOURCE = 'https://api-gateway.hz.vestmarkets.com/v2/klines'
TW = timezone(timedelta(hours=8))
MAX_STORED_BARS = 10_000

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


def normalize_interval(value):
    iv = (value or DEFAULT_INTERVAL).strip().lower()
    if iv not in INTERVALS:
        raise ValueError(f'不支援的 K 線週期：{value}')
    return iv


def filename_for(interval):
    iv = normalize_interval(interval)
    return f'Vest_NAS100_{iv}.csv'


def interval_from_filename(name):
    if not isinstance(name, str) or not name.startswith('Vest_NAS100_') or not name.endswith('.csv'):
        return None
    iv = name[len('Vest_NAS100_'):-len('.csv')]
    return iv if iv in INTERVALS else None


def pull(interval=DEFAULT_INTERVAL, force=False):
    iv = normalize_interval(interval)
    spec = INTERVALS[iv]
    step = spec['step']
    ttl = spec['ttl']
    with gate:
        cached = caches.get(iv)
        if not force and cached and time.time() - cached['received'] / 1000 < ttl:
            return cached
        res = requests.get(
            SOURCE,
            params={'symbol': 'NDX-USD-PERP', 'interval': iv, 'limit': 500},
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
            symbol='NDX-USD-PERP',
            interval=iv,
            step_ms=step,
            label=spec['label'],
            filename=filename_for(iv),
        )
        caches[iv] = result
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
    iv = normalize_interval(data.get('interval'))
    step = INTERVALS[iv]['step']
    closed_bars = [b for b in data['bars'] if b[0] + step <= data['received']]
    if len(closed_bars) < 40:
        raise ValueError('incomplete')
    DATA.mkdir(exist_ok=True)
    target = DATA / filename_for(iv)
    with gate:
        merged = _read_existing_csv(target)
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
        fetched=len(closed_bars),
        interval=iv,
        label=INTERVALS[iv]['label'],
        step_ms=step,
        file_name=target.name,
        file_path=str(target),
        start_date=start_iso,
        end_date=end_iso,
    )


def _describe_interval(iv):
    spec = INTERVALS[iv]
    name = filename_for(iv)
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
    @app.get('/nas100')
    def vest_page():
        return send_file(ROOT / 'kronos_ui' / 'index.html', max_age=0, conditional=False)

    @app.get('/api/vest-intervals')
    def vest_intervals():
        return jsonify(intervals=[_describe_interval(iv) for iv in INTERVAL_ORDER], default=DEFAULT_INTERVAL)

    @app.get('/api/vest-bars')
    def vest_bars():
        iv = request.args.get('interval', DEFAULT_INTERVAL)
        force = request.args.get('force') in ('1', 'true')
        try:
            result = jsonify(pull(iv, force=force))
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
        iv = body.get('interval', DEFAULT_INTERVAL)
        try:
            iv = normalize_interval(iv)
            step = INTERVALS[iv]['step']
            data = pull(iv, force=bool(body.get('force')))
            if data['received'] - data['bars'][-1][0] > max(step * 2, 600_000):
                return jsonify(error='行情延遲，請稍後重試。'), 503
            return jsonify(snapshot(data))
        except ValueError as e:
            if '不支援' in str(e):
                return jsonify(error=str(e)), 400
            return jsonify(error='無法取得足夠的已收盤 K 線，請稍後再試。'), 503
        except (OSError, requests.RequestException, TypeError, KeyError, IndexError):
            return jsonify(error='無法取得足夠的已收盤 K 線，請稍後再試。'), 503
