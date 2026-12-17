"""Read-only history of predictions saved by the local Kronos UI."""
import csv
import json
import math
import re
from datetime import datetime
from pathlib import Path

from flask import jsonify
import vest_nas100

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
RESULTS = ROOT / 'webui' / 'prediction_results'
RUN_ID = re.compile(r'prediction_[0-9]{8}_[0-9]{6}(?:_[0-9]{1,6})?\.json')
OHLC = ('open', 'high', 'low', 'close')
INVALID = (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError, RuntimeError)


def _number(x):
    if type(x) not in (int, float) or not math.isfinite(x):
        raise ValueError
    return float(x)


def _timestamp(value):
    if not isinstance(value, str) or not re.match(r'^\d{4}-\d\d-\d\d[T ]\d\d:\d\d', value):
        raise ValueError
    return datetime.fromisoformat(value)


def _bars(rows, length):
    if not isinstance(rows, list) or len(rows) != length:
        raise ValueError
    result = []
    prev = None
    for row in rows:
        t = _timestamp(row['timestamp'])
        if prev is not None and t <= prev:
            raise ValueError
        prev = t
        bar = {key: _number(row[key]) for key in OHLC}
        bar['timestamp'] = t.isoformat()
        if 'volume' in row:
            bar['volume'] = _number(row['volume'])
        result.append(bar)
    return result


def _matches(a, b):
    return all(math.isclose(a[k], b[k], rel_tol=1e-12) for k in OHLC)


def _history(source, raw, actual):
    """A rolling Vest CSV can be newer than the selected run. Never join by position alone."""
    if source.suffix.lower() != '.csv' or source.stat().st_size > 32_000_000:
        return None
    params = raw['prediction_params']
    start = _timestamp(params['start_date'])
    n = params['lookback']
    rows = []
    with source.open(encoding='utf-8-sig', newline='') as csv_file:
        reader = csv.DictReader(csv_file)
        for r in reader:
            t = _timestamp(r.get('timestamps') or r.get('timestamp') or r.get('date'))
            if t < start:
                continue
            row = {k: float(r[k]) for k in OHLC}
            row['timestamp'] = t.isoformat()
            if r.get('volume'):
                row['volume'] = float(r['volume'])
            rows.append(row)
            if len(rows) == n + len(actual):
                break
    if len(rows) != n + len(actual) or rows[0]['timestamp'] != start.isoformat():
        return None
    rows = _bars(rows, len(rows))
    for a, b in zip(rows[n:], actual):
        if a['timestamp'] != b['timestamp'] or not _matches(a, b):
            return None
    summary = raw['input_data_summary']
    if not _matches(rows[n-1], summary['last_values']):
        return None
    for k in OHLC:
        values = [row[k] for row in rows[:n]]
        limits = summary['price_range'][k]
        if not (math.isclose(min(values), limits['min']) and math.isclose(max(values), limits['max'])):
            return None
    return rows[:n]


def archive(name, rows):
    """Store the exact OHLC input of the chart with its own run, not a mutable data path."""
    if not RUN_ID.fullmatch(name):
        raise ValueError('Invalid run id')
    folder = RESULTS / 'inputs'
    folder.mkdir(exist_ok=True)
    target = folder / (name[:-5]+'.csv')
    if folder.resolve()!=folder or target.is_symlink():
        raise ValueError('Unexpected archive path')
    try:
        with target.open('x', newline='', encoding='utf-8') as f:
            w=csv.writer(f)
            w.writerow(['timestamp',*OHLC])
            for row in rows:
                w.writerow([_timestamp(row['timestamp']).isoformat(),*[_number(row[k]) for k in OHLC]])
    except FileExistsError:
        pass

def archive_chart(name, trace, actual):
    if name and trace.get('x'):
        inputs = [dict(timestamp=stamp, **{k:trace[k][i] for k in OHLC}) for i,stamp in enumerate(trace['x'])]
        archive(name, inputs+actual)

def _load(name, detail=False):
    if not RUN_ID.fullmatch(name):
        return None
    path = RESULTS / name
    try:
        if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > 4_000_000:
            return None
        raw = json.loads(path.read_text(encoding='utf-8-sig'))
        source = Path(raw['file_path'])
        if (source.parent != DATA or source.suffix.lower() not in ('.csv', '.feather')
                or ':' in source.name or source.resolve(strict=True) != source
                or not source.is_file() or not source.stat().st_size):
            return None
        created = _timestamp(raw['timestamp'])
        params = raw['prediction_params']
        model, device = params['model'], params.get('device')
        if model not in ('kronos-mini', 'kronos-small', 'kronos-base'):
            return None
        if device is not None and not re.fullmatch(r'cpu|cuda(?::[0-9]+)?|mps', device):
            return None
        n, size, count = (params[k] for k in ('lookback', 'pred_len', 'sample_count'))
        if any(type(k) is not int or not 1 <= k <= 4096 for k in (n, size, count)):
            return None
        temp, top_p = _number(params['temperature']), _number(params['top_p'])
        if temp <= 0 or not 0 < top_p <= 1:
            return None
        actual = _bars(raw['actual_data'], size)
        predicted = _bars(raw['prediction_results'], size)
        if any(a['timestamp'] != p['timestamp'] for a, p in zip(actual, predicted)):
            return None
        mae = math.fsum(abs(a['close'] - p['close']) for a, p in zip(actual, predicted)) / size
        hits = 0
        steps = max(0, size - 1)
        for i in range(1, size):
            da = actual[i]['close'] - actual[i - 1]['close']
            dp = predicted[i]['close'] - predicted[i - 1]['close']
            if (da > 0 and dp > 0) or (da < 0 and dp < 0) or (da == 0 and dp == 0):
                hits += 1
        dir_acc = (hits / steps * 100.0) if steps else None
        interval = params.get('interval')
        parsed = vest_nas100.parse_vest_filename(source.name)
        symbol_id = params.get('symbol_id') or (parsed[0] if parsed else None)
        if not interval and parsed:
            interval = parsed[1]
        meta = dict(id=name, source=source.name, symbol_id=symbol_id, interval=interval, created=created.isoformat(), model=model,
                    device=device, temperature=temp, top_p=top_p, sample_count=count,
                    lookback=n, pred_len=size, from_time=actual[0]['timestamp'],
                    to_time=actual[-1]['timestamp'], mae=_number(mae),
                    dir_acc=_number(dir_acc) if dir_acc is not None else None)
    except INVALID:
        return None
    if not detail:
        return meta
    result = dict(meta=meta, actual_data=actual, prediction_results=predicted)
    try:
        archive_path=RESULTS/'inputs'/(name[:-5]+'.csv')
        before=None
        if archive_path.is_file() and archive_path.resolve()==archive_path:
            before=_history(archive_path,raw,actual)
        if before is None:
            before=_history(source, raw, actual)
        if before:
            result['history_data'] = before
    except (*INVALID, csv.Error):
        pass  # The verified prediction pairs are independent of the current CSV.
    return result


def install(app):
    @app.get('/api/run-history')
    def run_history():
        runs = []
        try:
            files = sorted(RESULTS.glob('prediction_*.json'), reverse=True)
        except OSError:
            files = []
        for f in files:
            row = _load(f.name)
            if row:
                runs.append(row)
                if len(runs) == 50:
                    break
        return jsonify(runs=sorted(runs, key=lambda row: row['created'], reverse=True))

    @app.get('/api/run-history/<run_id>')
    def run_details(run_id):
        record = _load(run_id, detail=True)
        if record is None:
            return jsonify(error='找不到可用的回測紀錄。'), 404
        return jsonify(record)

