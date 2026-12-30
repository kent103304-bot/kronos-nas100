"""Alerts the user sets: price levels and common indicator conditions, checked while the desk is running."""
from datetime import datetime
import json
import math
from pathlib import Path
import threading
import time
import uuid

import numpy as np
import pandas as pd
from flask import jsonify, request

import buy_alert
import forecast
import vest_nas100

STATE = Path(__file__).resolve().parent / 'webui' / 'alerts.json'
PRICE_RULES = {'price_below': '跌到', 'price_above': '漲到'}
BAR_RULES = {
    'bb_reclaim': '布林下軌反彈',
    'rsi_reclaim': 'RSI 超賣反彈',
    'pullback': '均線回檔站回',
    'breakout': '突破前 20 根高點',
}
HOLD = 12  # bars after the signal used to judge a condition
WARMUP = 60  # bars before the indicators settle
MIN_SIGNALS = 20
RECENT_MS = 300_000
MAX_ALERTS = 30

lock = threading.Lock()


def frame(bars):
    return pd.DataFrame([row[:5] for row in bars], columns=['t', 'open', 'high', 'low', 'close'])


def signals(df):
    """Return {rule: boolean Series}; each is true on the closed bar where the condition appears."""
    close, low, high = df['close'], df['low'], df['high']
    lower = close.rolling(20).mean() - 2 * close.rolling(20).std(ddof=0)
    ema20 = close.ewm(span=20, adjust=False).mean()
    ema50 = close.ewm(span=50, adjust=False).mean()
    move = close.diff()
    gain = move.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    loss = (-move.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi = 100 * gain / (gain + loss)
    peak = high.rolling(20).max().shift()
    return {
        'bb_reclaim': (close.shift() < lower.shift()) & (close > lower),
        'rsi_reclaim': (rsi.shift() < 30) & (rsi >= 30),
        'pullback': (ema20 > ema50) & (close.shift() < ema20.shift()) & (close > ema20),
        'breakout': (close > peak) & (close.shift() <= peak.shift()),
    }


def rule_stats(bars, step):
    """Average move over the next HOLD bars after each condition, against entering on any bar."""
    df = frame(bars)
    ahead = (df['close'].shift(-HOLD) / df['open'].shift(-1) - 1) * 100
    ahead[df['t'].shift(-HOLD) - df['t'] != HOLD * step] = np.nan  # skip holes in the local history
    ahead.iloc[:WARMUP] = np.nan
    usable = ahead.notna()
    base = float(ahead.mean()) if usable.any() else None
    stats = {}
    for rule, hit in signals(df).items():
        picked, last = [], -HOLD
        for i in np.flatnonzero((hit & usable).to_numpy()):
            if i >= last + HOLD:  # signals inside the same holding period are one observation
                picked.append(i)
                last = i
        moves = ahead.iloc[picked].tolist()
        n = len(moves)
        if n < MIN_SIGNALS:
            verdict = 'insufficient'
        else:
            verdict = 'better' if forecast.clearly_positive([m - base for m in moves]) else 'unproven'
        stats[rule] = {'count': n, 'mean_pct': math.fsum(moves) / n if n else None, 'any_bar_pct': base,
                       'hold': HOLD, 'verdict': verdict}
    return stats


def closed_bars(data):
    return [b for b in data['bars'] if b[0] + data['step_ms'] <= data['received']]


def history(data):
    """Closed bars from the local archive plus the latest download."""
    with vest_nas100.gate:
        merged = vest_nas100._read_existing_csv(vest_nas100.DATA / data['filename'])
    merged.update({b[0]: b for b in closed_bars(data)})
    return [merged[t] for t in sorted(merged)]


def triggered(alert, data):
    """Return (bar time, price) when the alert's condition is met on fresh data, else None."""
    step, received = data['step_ms'], data['received']
    if alert['rule'] in PRICE_RULES:
        last = data['bars'][-1]
        if received - last[0] > max(2 * step, RECENT_MS):
            return None
        below = alert['rule'] == 'price_below'
        # Highs and lows only count from bars that opened after the alert was set.
        recent = [b for b in data['bars'] if b[0] >= max(alert['since_ms'], received - RECENT_MS)]
        seen = [b[3] if below else b[2] for b in recent] + [last[4]]
        price = min(seen) if below else max(seen)
        reached = price <= alert['price'] if below else price >= alert['price']
        return (last[0], price) if reached else None
    closed = closed_bars(data)
    if len(closed) < WARMUP:
        return None
    bar = closed[-1]
    close_ms = bar[0] + step
    if received - close_ms >= step or close_ms <= alert['since_ms'] or bar[0] <= (alert.get('last_bar') or 0):
        return None
    return (bar[0], bar[4]) if bool(signals(frame(closed))[alert['rule']].iloc[-1]) else None


def load():
    try:
        state = json.loads(STATE.read_text(encoding='utf-8'))
        return {'alerts': list(state['alerts']), 'log': list(state['log'])}
    except (OSError, ValueError, KeyError, TypeError):
        return {'alerts': [], 'log': []}


def describe(alert):
    spec = vest_nas100.SYMBOLS[alert['symbol']]
    if alert['rule'] in PRICE_RULES:
        return f"{spec['name']} {PRICE_RULES[alert['rule']]} {alert['price']:,.{spec['decimals']}f}"
    return f"{spec['name']} {vest_nas100.INTERVALS[alert['interval']]['label']} {BAR_RULES[alert['rule']]}"


def message_for(alert, price, data):
    spec = vest_nas100.SYMBOLS[alert['symbol']]
    text = f"價格 {price:,.{spec['decimals']}f}。"
    if alert['rule'] in BAR_RULES:
        s = rule_stats(history(data), data['step_ms'])[alert['rule']]
        if s['verdict'] == 'better':
            text += f"過去 {s['count']} 次的表現較隨便進場好，但不保證未來。"
        else:
            text += '這個條件過去沒有證明比隨便進場好。'
    return text + '僅供參考，不是投資建議。'


def check_once():
    active = [a for a in load()['alerts'] if a['enabled']]
    errors = []
    feeds = {}
    for alert in active:
        feed = (alert['symbol'], alert['interval'])
        try:
            if feed not in feeds:
                feeds[feed] = vest_nas100.pull(feed[1], symbol=feed[0])
            hit = triggered(alert, feeds[feed])
            if not hit:
                continue
            title, message = describe(alert), message_for(alert, hit[1], feeds[feed])
        except Exception as error:
            errors.append(f"{describe(alert)}：{error}")
            continue
        entry = {'time': datetime.now().isoformat(timespec='seconds'), 'title': title, 'message': message, 'error': None}
        with lock:  # saved before notifying, so a failed notification cannot repeat forever
            state = load()
            current = next((a for a in state['alerts'] if a['id'] == alert['id'] and a['enabled']), None)
            if current is None:
                continue
            current['last_bar'] = hit[0]
            if alert['rule'] in PRICE_RULES:
                current['enabled'] = False
            state['log'] = [entry, *state['log']][:50]
            buy_alert.write_json(STATE, state)
        try:
            buy_alert.notify('Kronos 提醒：' + title, message)
        except RuntimeError as error:
            errors.append(str(error))
            with lock:
                state = load()
                for item in state['log']:
                    if (item['time'], item['title']) == (entry['time'], entry['title']):
                        item['error'] = str(error)
                buy_alert.write_json(STATE, state)
    watcher.update(last_check=datetime.now().isoformat(timespec='seconds'), errors=errors)


watcher = {'running': False, 'last_check': None, 'errors': []}


def watch():
    watcher['running'] = True
    while True:
        try:
            check_once()
        except Exception as error:
            watcher['errors'] = [str(error)]
        time.sleep(15)


def install(app):
    def overview():
        state = load()
        return jsonify(alerts=[{**a, 'label': describe(a)} for a in state['alerts']], log=state['log'][:10],
                       watcher=watcher, kronos=buy_alert.status(), rules={**PRICE_RULES, **BAR_RULES})

    @app.get('/api/alerts')
    def list_alerts():
        return overview()

    @app.get('/api/alert-stats')
    def alert_stats():
        try:
            data = vest_nas100.pull(request.args.get('interval'), symbol=request.args.get('symbol'))
            bars = history(data)
            days = (bars[-1][0] - bars[0][0]) / 86_400_000
            return jsonify(stats=rule_stats(bars, data['step_ms']), days=days)
        except Exception:
            return jsonify(error='暫時無法取得這個週期的歷史成績。'), 503

    @app.post('/api/alerts')
    def add_alert():
        body = request.get_json(silent=True) or {}
        rule = body.get('rule')
        try:
            symbol = vest_nas100.normalize_symbol(body.get('symbol'))
            interval = '1m' if rule in PRICE_RULES else vest_nas100.normalize_interval(body.get('interval'))
        except (ValueError, AttributeError) as error:
            return jsonify(error=str(error)), 400
        if rule not in PRICE_RULES and rule not in BAR_RULES:
            return jsonify(error='不支援的提醒條件。'), 400
        alert = {'id': uuid.uuid4().hex[:12], 'symbol': symbol, 'interval': interval, 'rule': rule,
                 'price': None, 'enabled': True, 'since_ms': int(time.time() * 1000), 'last_bar': None}
        if rule in PRICE_RULES:
            try:
                alert['price'] = float(body.get('price'))
            except (TypeError, ValueError):
                return jsonify(error='請輸入提醒價格。'), 400
            if not math.isfinite(alert['price']) or alert['price'] <= 0:
                return jsonify(error='提醒價格必須大於 0。'), 400
            problem = already_reached(alert)
            if problem:
                return problem
        with lock:
            state = load()
            if len(state['alerts']) >= MAX_ALERTS:
                return jsonify(error=f'最多只能設定 {MAX_ALERTS} 個提醒。'), 400
            state['alerts'].append(alert)
            buy_alert.write_json(STATE, state)
        return overview()

    def already_reached(alert):
        """A level the market has already passed would fire at once, so ask for another one."""
        try:
            now = vest_nas100.pull('1m', symbol=alert['symbol'])['bars'][-1][4]
        except Exception:
            return jsonify(error='暫時無法確認目前價格，請稍後再試。'), 503
        if now <= alert['price'] if alert['rule'] == 'price_below' else now >= alert['price']:
            return jsonify(error=f"目前價格 {now:,.{vest_nas100.SYMBOLS[alert['symbol']]['decimals']}f} 已經符合這個條件，請改用其他價格。"), 400
        return None

    @app.post('/api/alerts/<alert_id>')
    def change_alert(alert_id):
        action = (request.get_json(silent=True) or {}).get('action')
        if action not in ('enable', 'disable', 'delete'):
            return jsonify(error='不支援的操作。'), 400
        target = next((a for a in load()['alerts'] if a['id'] == alert_id), None)
        if target is None:
            return jsonify(error='找不到這個提醒。'), 404
        if action == 'enable' and target['rule'] in PRICE_RULES:
            problem = already_reached(target)
            if problem:
                return problem
        with lock:
            state = load()
            if action == 'delete':
                state['alerts'] = [a for a in state['alerts'] if a['id'] != alert_id]
            for a in state['alerts']:
                if a['id'] == alert_id:
                    a['enabled'] = action == 'enable'
                    if a['enabled']:
                        a['since_ms'] = int(time.time() * 1000)
                        if a['rule'] in PRICE_RULES:
                            a['last_bar'] = None
            buy_alert.write_json(STATE, state)
        return overview()

    @app.post('/api/alerts-kronos')
    def change_kronos():
        enabled = (request.get_json(silent=True) or {}).get('enabled')
        if not isinstance(enabled, bool):
            return jsonify(error='不支援的操作。'), 400
        buy_alert.update_state(enabled=enabled, error=None)
        return overview()

    @app.post('/api/alerts-test')
    def test_alert():
        try:
            buy_alert.notify('Kronos 測試通知', '看到這則訊息，代表提醒可以正常顯示。')
        except RuntimeError as error:
            return jsonify(error=str(error)), 503
        return jsonify(ok=True)
