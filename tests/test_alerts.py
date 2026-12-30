"""Exercise user alerts and the Kronos monitor with simulated quotes; no real notification is sent."""
from datetime import timedelta
from types import SimpleNamespace
import time

import pytest
from flask import Flask

import alerts
import buy_alert
import forecast
import vest_nas100

MIN = 60_000


class Market:
    """Latest bars per interval; the last bar is still open, as in the real feed."""

    def __init__(self):
        self.now = int(time.time() * 1000) // 300_000 * 300_000 + 30_000
        self.closes = [100.] * 80

    def pull(self, interval='5m', force=False, symbol='NAS100'):
        step = vest_nas100.INTERVALS[interval]['step']
        first = self.now // step * step - step * (len(self.closes) - 1)
        bars = [[first + i * step, c, c, c, c, 1.] for i, c in enumerate(self.closes)]
        return dict(bars=bars, received=self.now, symbol_id=symbol, interval=interval, step_ms=step,
                    filename=vest_nas100.filename_for(interval, symbol))


@pytest.fixture
def desk(tmp_path, monkeypatch):
    market, sent = Market(), []
    monkeypatch.setattr(alerts, 'STATE', tmp_path / 'alerts.json')
    monkeypatch.setattr(buy_alert, 'STATE', tmp_path / 'buy_alert.json')
    monkeypatch.setattr(buy_alert, 'RECORDS', tmp_path / 'records.jsonl')
    monkeypatch.setattr(vest_nas100, 'DATA', tmp_path)
    monkeypatch.setattr(forecast, 'DATA', tmp_path)
    monkeypatch.setattr(vest_nas100, 'pull', market.pull)
    monkeypatch.setattr(alerts.time, 'time', lambda: market.now / 1000)
    monkeypatch.setattr(buy_alert, 'notify', lambda title, message: sent.append((title, message)))
    app = Flask(__name__)
    app.testing = True
    alerts.install(app)
    return SimpleNamespace(client=app.test_client(), market=market, sent=sent)


def add(desk, **body):
    return desk.client.post('/api/alerts', json={'symbol': 'NAS100', 'interval': '5m', **body})


def test_price_alert_fires_once_and_can_be_rearmed(desk):
    alert = add(desk, rule='price_below', price=95).get_json()['alerts'][0]
    alerts.check_once()
    assert not desk.sent
    desk.market.closes[-1] = 94.5
    alerts.check_once()
    alerts.check_once()
    assert len(desk.sent) == 1 and 'NAS100 跌到 95.00' in desk.sent[0][0] and '94.50' in desk.sent[0][1]
    state = desk.client.get('/api/alerts').get_json()
    assert not state['alerts'][0]['enabled'] and len(state['log']) == 1

    url = '/api/alerts/' + alert['id']
    assert desk.client.post(url, json={'action': 'enable'}).status_code == 400  # still below the level
    desk.market.closes[-1] = 100.
    assert desk.client.post(url, json={'action': 'enable'}).status_code == 200
    desk.market.closes[-1] = 90.
    alerts.check_once()
    assert len(desk.sent) == 2


def test_low_from_before_the_alert_is_ignored(desk):
    add(desk, rule='price_below', price=95)
    original = desk.market.pull

    def dipped(*args, **kwargs):
        data = original(*args, **kwargs)
        data['bars'][-1][3] = 90.  # the open bar dipped before the alert existed
        return data
    vest_nas100.pull = dipped  # restored by monkeypatch at teardown
    alerts.check_once()
    assert not desk.sent


def test_bar_condition_fires_once_per_new_closed_bar(desk):
    add(desk, rule='breakout')
    desk.market.closes += [105., 105.]  # the first is closed, the second still open
    alerts.check_once()
    assert not desk.sent  # that bar had already closed when the alert was set
    desk.market.now += 5 * MIN
    desk.market.closes = [100.] * 80 + [105., 105.]
    alerts.check_once()
    alerts.check_once()
    assert len(desk.sent) == 1
    assert '突破前 20 根高點' in desk.sent[0][0] and '沒有證明' in desk.sent[0][1]
    assert desk.client.get('/api/alerts').get_json()['alerts'][0]['enabled']


def test_failed_notification_is_reported_and_not_repeated(desk, monkeypatch):
    calls = []

    def fail(title, message):
        calls.append(title)
        raise RuntimeError('Windows 已關閉通知')
    monkeypatch.setattr(buy_alert, 'notify', fail)
    add(desk, rule='price_above', price=101)
    desk.market.closes[-1] = 102.
    alerts.check_once()
    alerts.check_once()
    assert len(calls) == 1
    assert desk.client.get('/api/alerts').get_json()['log'][0]['error'] == 'Windows 已關閉通知'
    assert desk.client.post('/api/alerts-test', json={}).status_code == 503


@pytest.mark.parametrize('body', [
    dict(rule='price_below', price=101), dict(rule='price_below', price='x'), dict(rule='price_above', price=-1),
    dict(rule='price_above', price=float('inf')), dict(rule='magic'), dict(rule='breakout', interval='7m'),
    dict(rule='breakout', symbol='DOGE')])
def test_invalid_alerts_are_rejected(desk, body):
    assert add(desk, **body).status_code == 400
    assert not alerts.load()['alerts']


def test_disabled_and_deleted_alerts_stay_quiet(desk):
    for _ in range(2):
        items = add(desk, rule='price_above', price=101).get_json()['alerts']
    desk.client.post('/api/alerts/' + items[0]['id'], json={'action': 'disable'})
    left = desk.client.post('/api/alerts/' + items[1]['id'], json={'action': 'delete'}).get_json()['alerts']
    assert [a['id'] for a in left] == [items[0]['id']]
    desk.market.closes[-1] = 102.
    alerts.check_once()
    assert not desk.sent


def breakouts(after):
    closes = [100.] * 70 + ([101.] + after + [100.] * 26) * 25
    return [[i * MIN, c, c, c, c, 1.] for i, c in enumerate(closes)]


def test_condition_stats_use_next_open_and_skip_holes():
    # The jump to 103 happens before the next open, so it cannot be earned.
    stats = alerts.rule_stats(breakouts([103.] * 13), MIN)['breakout']
    assert (stats['count'], stats['verdict']) == (25, 'unproven')
    assert stats['mean_pct'] == pytest.approx(0)

    bars = breakouts([102. + i for i in range(13)])  # a climb after entry does count
    stats = alerts.rule_stats(bars, MIN)['breakout']
    assert (stats['count'], stats['verdict']) == (25, 'better')
    assert stats['mean_pct'] == pytest.approx((113 / 102 - 1) * 100)
    holed = [b for b in bars if b[0] // MIN % 40 != 35]  # one missing bar inside the holding period
    assert alerts.rule_stats(holed, MIN)['breakout']['count'] < 25


@pytest.fixture
def monitor(desk, monkeypatch):
    """Kronos monitor whose forecasts always point up."""
    calls = []

    def bar():
        t = desk.market.now // 300_000 * 300_000 - 300_000
        return alerts.datetime.fromtimestamp(t / 1000, vest_nas100.TW).replace(tzinfo=None)

    def post(path, base_url, json):
        calls.append(json)
        rows = [dict(timestamp=(bar() + timedelta(minutes=5 * i)).isoformat(), open=101., high=101., low=101.,
                     close=101., band_low=100., band_high=102.) for i in range(1, 61)]
        record = dict(created=bar().isoformat(), source='Vest_NAS100_5m.csv', symbol_id='NAS100', interval='5m',
                      model='kronos-small', params=dict(lookback=json['lookback']), anchor=dict(timestamp=bar().isoformat(), close=100.), forecast_data=rows,
                      summary=dict(signal='bullish', total_samples=5, bull_samples=5, anchor_close=100.,
                                   target_close=101., change_pct=1.))
        return SimpleNamespace(status_code=200, get_json=lambda: record)
    monkeypatch.setattr(buy_alert, 'current_bar', bar)
    client = SimpleNamespace(post=post)
    return SimpleNamespace(run=lambda: buy_alert.check(client, '', 'cpu'), calls=calls)


def test_monitor_collects_one_window_and_stays_quiet_until_proven(desk, monitor):
    for _ in range(3):
        monitor.run()
        desk.market.now += 5 * MIN
    assert len(monitor.calls) == 1 and monitor.calls[0]['save'] is False
    assert len(buy_alert.load_records()) == 1
    desk.market.now += 300 * MIN
    monitor.run()
    assert len(buy_alert.load_records()) == 2
    assert not desk.sent
    assert buy_alert.status()['track']['verdict'] == 'insufficient'


def test_monitor_ignores_records_made_with_another_input_length(desk, monitor, monkeypatch):
    monkeypatch.setattr(buy_alert, 'KEY', (*buy_alert.KEY[:3], 380))
    monitor.run()
    monkeypatch.setattr(buy_alert, 'KEY', (*buy_alert.KEY[:3], 100))
    assert not buy_alert.load_records()
    desk.market.now += 5 * MIN
    monitor.run()  # does not wait for the old window to finish
    assert [c['lookback'] for c in monitor.calls] == [380, 100]
    assert len(buy_alert.load_records()) == 1
    assert len(buy_alert.RECORDS.read_text(encoding='utf-8').splitlines()) == 2  # the old one is kept


def test_monitor_notifies_once_when_proven_and_respects_switch(desk, monitor, monkeypatch):
    proven = dict(signal_reliable=True, trend_hits=19, count=22, verdict='better')
    monkeypatch.setattr(buy_alert, 'track_record', lambda records: proven)
    for _ in range(3):
        monitor.run()
        desk.market.now += 5 * MIN
    assert len(monitor.calls) == 3 and len(buy_alert.load_records()) == 1
    assert len(desk.sent) == 1 and '19/22' in desk.sent[0][1]
    assert desk.client.post('/api/alerts-kronos', json={'enabled': False}).get_json()['kronos']['enabled'] is False
    monitor.run()
    assert len(monitor.calls) == 3
