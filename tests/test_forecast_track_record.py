"""Check the no-change comparison that decides whether a direction signal is shown."""
import json
import os
from types import SimpleNamespace

import pandas as pd
import pytest
from flask import Flask

import forecast
from model.kronos import KronosPredictor

SOURCE = 'Vest_NAS100_5m.csv'
STEP = pd.Timedelta(minutes=5)
LEG = 10  # the test market climbs for 10 bars, then falls for 10 bars


@pytest.fixture
def desk(tmp_path, monkeypatch):
    """Zigzag market of 25 legs; `save(start, slope)` follows (or fights) the real move by `slope`."""
    monkeypatch.setattr(forecast, 'DATA', tmp_path)
    monkeypatch.setattr(forecast, 'FORECASTS', tmp_path / 'forecasts')
    (tmp_path / 'forecasts').mkdir()
    times = pd.date_range('2026-01-02', periods=25 * LEG + 1, freq=STEP)
    close = [100. + (i % LEG if i // LEG % 2 == 0 else LEG - i % LEG) for i in range(len(times))]
    pd.DataFrame({'timestamps': times, 'open': close, 'high': close, 'low': close, 'close': close}).to_csv(
        tmp_path / SOURCE, index=False)
    count = iter(range(1000))

    def save(start, slope, length=LEG, model='kronos-small', lookback=100):
        anchor = close[start]
        rows = []
        for i in range(1, length + 1):
            real = close[start + i] if start + i < len(close) else anchor
            c = anchor + slope * (real - anchor)
            rows.append(dict(timestamp=(times[0] + STEP * (start + i)).isoformat(), open=c, high=c, low=c, close=c,
                             band_low=c, band_high=c))
        name = f'forecast_20260102_{next(count):06d}.json'
        record = dict(id=name, created='2026-01-02T00:00:00', source=SOURCE, symbol_id='NAS100', interval='5m',
                      model=model, params=dict(lookback=lookback), anchor=dict(timestamp=times[start].isoformat(), close=anchor),
                      summary=dict(signal='bullish'), forecast_data=rows)
        (tmp_path / 'forecasts' / name).write_text(json.dumps(record), encoding='utf-8')
        return name

    app = Flask(__name__)
    app.testing = True
    forecast.install(app, SimpleNamespace(), lambda: 'kronos-small')
    return app.test_client(), save, tmp_path / SOURCE, times


def listed_reliability(client):
    """The history list and the lab table must agree on whether to show a signal."""
    history = {f['id']: f['signal_reliable'] for f in client.get('/api/forecasts').get_json()['forecasts']}
    lab = {r['id']: r['signal_reliable'] for r in client.get('/api/forecast-scorecard').get_json()['records']}
    assert history == lab
    return set(history.values())


def track(client, name):
    return client.get('/api/forecasts/' + name).get_json()['track_record']


def test_accurate_history_shows_signal(desk):
    client, save, *_ = desk
    for leg in range(20):
        name = save(leg * LEG, slope=.9)
    t = track(client, name)
    assert (t['count'], t['wins'], t['trend_hits'], t['verdict']) == (20, 20, 20, 'better')
    assert t['mape'] < t['naive_mape']
    assert listed_reliability(client) == {True}


@pytest.mark.parametrize('slope', [-1., 3.])  # wrong direction; right direction but larger error
def test_worse_than_no_change_hides_signal(desk, slope):
    client, save, *_ = desk
    for leg in range(20):
        name = save(leg * LEG, slope)
    t = track(client, name)
    assert t['verdict'] == 'worse' and not t['signal_reliable']
    assert t['wins'] == 0
    assert listed_reliability(client) == {False}


def test_overlapping_unfinished_and_other_model_runs_do_not_build_a_record(desk):
    client, save, *_ = desk
    for start in range(LEG):
        for _ in range(3):
            name = save(start, .9)  # 30 runs over the first two legs describe one window
    for leg in range(2, 22):
        save(leg * LEG, .9, model='kronos-base')
    save(24 * LEG, .9, length=20)  # half of its bars have not closed
    t = track(client, name)
    assert (t['count'], t['verdict'], t['signal_reliable']) == (1, 'insufficient', False)


def test_input_lengths_have_separate_records(desk):
    client, save, *_ = desk
    for leg in range(20):
        long_run = save(leg * LEG, slope=-1., lookback=380)
        short_run = save(leg * LEG, slope=.9)
    assert track(client, long_run)['verdict'] == 'worse'
    assert track(client, short_run)['verdict'] == 'better'
    assert listed_reliability(client) == {True, False}


def test_luck_is_not_enough():
    gains = [.4, -.1] * 10
    assert forecast._beats_luck(gains, hits=17, majority=11)
    assert not forecast._beats_luck(gains, hits=13, majority=11)  # 65% right happens by chance
    assert not forecast._beats_luck(gains, hits=17, majority=17)  # always "up" in a rising market
    assert not forecast._beats_luck([.3, -.29] * 10, hits=17, majority=11)  # error gain within noise


def test_no_change_error_and_updated_csv(desk):
    client, save, csv, times = desk
    name = save(24 * LEG + 6, .5)  # the last leg rises; four more bars exist and six are pending
    ver = client.get('/api/forecasts/' + name).get_json()['verification']
    assert ver['matched'] == 4
    assert ver['metrics']['naive_mae'] == pytest.approx(2.5)
    assert ver['metrics']['mae'] == pytest.approx(1.25)

    old = csv.stat().st_mtime_ns
    with csv.open('a') as f:
        f.write(f'{times[-1] + STEP},111,111,111,111\n')
    os.utime(csv, ns=(old, old))  # same timestamp, larger file
    assert client.get('/api/forecasts/' + name).get_json()['verification']['matched'] == 5


def test_predictor_leaves_training_mode():
    import torch
    parts = [torch.nn.Dropout(.5) for _ in range(2)]
    assert all(p.training for p in parts)
    predictor = KronosPredictor(*parts, device='cpu')
    assert not predictor.model.training and not predictor.tokenizer.training
