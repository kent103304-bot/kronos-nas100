"""Offline coverage for switching Vest markets and saving only closed candles."""
import csv
from pathlib import Path
from types import SimpleNamespace

import pytest
from flask import Flask

import vest_nas100 as vest


@pytest.fixture
def market(tmp_path, monkeypatch):
    # All series share an end time to expose accidental timestamp-only caching.
    now = 1_735_689_600_000  # 2025-01-01 00:00 UTC
    requests = []
    prices = {('NDX-USD-PERP', '5m'): 21000, ('BTC-PERP', '5m'): 93000,
              ('BTC-PERP', '1h'): 92000}

    def get(url, *, params, timeout):
        key = (params['symbol'], params['interval'])
        requests.append(key)
        price = prices[key]
        step = {'5m': 300_000, '1h': 3_600_000}[params['interval']]
        rows = [[now - i * step, price, price + 1, price - 1, price, 5]
                for i in range(40, -1, -1)]
        return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {'data': rows})

    monkeypatch.setattr(vest, 'DATA', tmp_path)
    monkeypatch.setattr(vest, 'caches', {})
    monkeypatch.setattr(vest, 'time', SimpleNamespace(time=lambda: now / 1000))
    monkeypatch.setattr(vest.requests, 'get', get)
    monkeypatch.setattr(vest.collector, 'start', lambda: None)
    app = Flask(__name__)
    app.testing = True
    vest.install(app)
    return app.test_client(), requests


def test_switching_markets_keeps_live_prices_and_intervals_separate(market):
    client, requests = market
    for symbol, interval, expected, price in [
        ('NAS100', '5m', 'NAS100', 21000),
        ('BTC', '5m', 'BTC', 93000),
        ('btc-perp', '1h', 'BTC', 92000),
        ('btc', '5m', 'BTC', 93000),
        ('NDX-USD-PERP', '5m', 'NAS100', 21000),
    ]:
        res = client.get('/api/vest-bars', query_string={'symbol': symbol, 'interval': interval})
        assert res.status_code == 200
        data = res.get_json()
        assert (data['symbol_id'], data['interval'], data['bars'][-1][4]) == (expected, interval, price)

    assert client.get('/api/vest-bars?symbol=unknown').status_code == 400
    assert requests == [('NDX-USD-PERP', '5m'), ('BTC-PERP', '5m'), ('BTC-PERP', '1h')]


def test_snapshots_keep_separate_closed_history_on_resync(market, tmp_path):
    client, _ = market
    series = [('NAS100', '5m', 21000), ('BTC', '5m', 93000), ('BTC', '1h', 92000)]
    for symbol, interval, _price in [*series, series[0]]:
        res = client.post('/api/vest-snapshot', json={'symbol': symbol, 'interval': interval})
        assert res.status_code == 200
        data = res.get_json()
        assert Path(data['file_path']) == tmp_path / f'Vest_{symbol}_{interval}.csv'
        assert data['count'] == 40
    assert data['added'] == 0

    for symbol, interval, price in series:
        with (tmp_path / f'Vest_{symbol}_{interval}.csv').open(encoding='utf-8', newline='') as f:
            rows = list(csv.DictReader(f))
        assert len(rows) == 40
        assert {float(row['close']) for row in rows} == {price}
        assert rows[-1]['timestamps'] == ('2025-01-01 07:55:00' if interval == '5m' else '2025-01-01 07:00:00')

    nas = client.get('/api/vest-intervals?symbol=NAS100').get_json()
    assert {iv['id'] for iv in nas['intervals'] if iv['cached']} == {'5m'}
