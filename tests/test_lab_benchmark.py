"""Exercise the benchmark API using deterministic forecasts on observed bars."""
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from flask import Flask

import analytics


@pytest.fixture
def bench(tmp_path, monkeypatch):
    monkeypatch.setattr(analytics, 'DATA', tmp_path)
    monkeypatch.setattr(analytics, 'BENCHMARKS', tmp_path / 'reports')
    (tmp_path / 'Vest_NAS100_5m.csv').touch()
    dates = pd.date_range('2026-01-02', periods=100, freq='5min').to_series().reset_index(drop=True)
    dates.iloc[76:] += pd.Timedelta(days=2)  # break between the first two targets
    bars = pd.DataFrame({'timestamps': dates, 'open': 100., 'high': 101., 'low': 99., 'close': 100.})
    active = SimpleNamespace(model='steady', device='cpu')
    factory = SimpleNamespace(from_pretrained=lambda key: key)
    ui = SimpleNamespace(
        MODEL_AVAILABLE=True, predictor=active,
        AVAILABLE_MODELS={k: dict(name=k, model_id=k, tokenizer_id='tok', params='1M', context_length=512)
                          for k in ('steady', 'volatile', 'broken')},
        load_data_file=lambda path: (bars, None),
        Kronos=factory, KronosTokenizer=factory,
        KronosPredictor=lambda model, tok, device, max_context: SimpleNamespace(model=model, device=device),
    )
    spans = []

    def forecast(predictor, x_df, x_ts, y_ts, pred_len, sample_count, **kwargs):
        spans.append((predictor.model, list(x_ts), list(y_ts)))
        start = dates[dates == y_ts.iloc[0]].index[0]
        if predictor.model == 'broken' and start == 76:
            raise ValueError('Invalid samples')
        # The volatile model wins on the last window only.
        err = {64: 9., 76: 3., 88: 0.}[start] if predictor.model == 'volatile' else 2.
        return np.full((sample_count, pred_len, 6), 100. + err)

    monkeypatch.setattr(analytics.fc_mod, '_batched_forecast', forecast)
    app = Flask(__name__)
    app.testing = True
    analytics.install(app, ui, lambda: 'steady')
    payload = dict(models=['volatile', 'steady'], intervals=['5m'], fresh=False, pred_len=12, lookback=60)
    return app.test_client(), payload, spans, bars, active, ui


def test_rank_pools_all_windows_and_preserves_market_breaks(bench):
    client, payload, spans, bars, active, ui = bench
    report = client.post('/api/benchmark', json=payload).get_json()
    assert report['window_count'] == 3
    assert report['best']['model'] == 'steady'
    assert ui.predictor is active
    assert len(spans) == 6
    for index, (_, history, targets) in enumerate(spans):
        start = 64 + index % 3 * 12
        assert history == list(bars.timestamps.iloc[start - 60:start])
        assert targets == list(bars.timestamps.iloc[start:start + 12])
    steady, volatile = report['results']
    assert steady['mape_std'] == 0
    assert steady['trend_hits'] == 0  # a flat market is not a correct upward call
    assert volatile['mape'] == pytest.approx(4)
    assert volatile['mape_std'] == pytest.approx(np.std([9, 3, 0]))
    assert volatile['mape_min'] == 0 and volatile['mape_max'] == pytest.approx(9)
    assert volatile['rmse'] == pytest.approx(np.sqrt(30))
    assert volatile['trend_hits'] == 1
    assert client.get('/api/benchmarks').get_json()['benchmarks'] == [report]


def test_partial_window_failure_is_not_ranked(bench):
    client, payload, _, _, active, ui = bench
    payload.update(models=['broken', 'steady'])
    report = client.post('/api/benchmark', json=payload).get_json()
    assert report['best']['model'] == 'steady'
    assert 'error' in report['results'][-1]
    assert ui.predictor is active


def test_reject_short_or_ambiguous_history_without_inference(bench):
    client, payload, spans, bars, _, _ = bench
    for count in (1, 4, 11):
        response = client.post('/api/benchmark', json={**payload, 'window_count': count})
        assert response.status_code == 400
        if count == 4:
            assert '108' in response.get_json()['error']
    bars.loc[10, 'timestamps'] = bars.loc[9, 'timestamps']
    assert client.post('/api/benchmark', json=payload).status_code == 400
    assert not spans
    assert not analytics.BENCHMARKS.exists()
