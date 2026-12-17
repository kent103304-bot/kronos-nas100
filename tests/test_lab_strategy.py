"""Deterministic strategy tests without model downloads or market requests."""
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest
from flask import Flask

import analytics


@pytest.fixture
def bars():
    df = pd.DataFrame({
        'timestamps': pd.date_range('2026-01-05', periods=52, freq='5min'),
        'open': 100.0, 'high': 110.0, 'low': 90.0, 'close': 100.0,
    })
    # The first two windows gap past their targets before the order can fill.
    df.loc[40, 'open'] = 110.0
    df.loc[43, 'close'] = 99.0
    df.loc[44, 'open'] = 91.0
    return df


@pytest.fixture
def simulate(monkeypatch, bars):
    app = Flask(__name__)
    model = SimpleNamespace(parameters=lambda: iter([SimpleNamespace(device='cpu')]))
    ui = SimpleNamespace(
        MODEL_AVAILABLE=True, AVAILABLE_MODELS={}, predictor=SimpleNamespace(model=model),
        load_data_files=lambda: [{'path': 'sample.csv'}],
        load_data_file=lambda path: (bars, None),
    )
    analytics.install(app, ui, lambda: 'kronos-small')

    def run(targets=(105, 95, 100), **params):
        predictions = iter(targets)

        def forecast(predictor, x_df, x_ts, y_ts, **kwargs):
            assert len(x_df) == len(x_ts) == 40
            assert x_ts.iloc[-1] < y_ts.iloc[0]
            assert x_df.index[-1] + 1 == bars.index[bars.timestamps == y_ts.iloc[0]][0]
            return np.full((kwargs['sample_count'], kwargs['pred_len'], 6), next(predictions))

        monkeypatch.setattr(analytics.fc_mod, '_batched_forecast', forecast)
        return app.test_client().post('/api/strategy-backtest', json={
            'file_path': 'sample.csv', 'lookback': 40, 'steps': 3, 'horizon': 4, **params,
        })

    return run


def test_gap_changes_fill_but_not_signal(simulate, bars):
    result = simulate(slippage_bps=0, fee_bps=0).get_json()
    long, short = result['trades']
    assert (long['side'], long['signal_price'], long['expected_pct']) == ('long', 100, 5)
    assert (long['entry_price'], long['exit_price'], long['pnl']) == (110, 99, -1000)
    assert (short['side'], short['signal_price'], short['entry_price']) == ('short', 99, 91)
    assert short['pnl'] == round(-9000 * 9 / 91, 2)
    for trade, idx in [(long, 40), (short, 44)]:
        assert trade['signal_time'] == bars.timestamps[idx - 1].isoformat()
        assert trade['entry_time'] == bars.timestamps[idx].isoformat()
        assert trade['exit_time'] == bars.timestamps[idx + 3].isoformat()
    assert result['summary']['skipped_windows'] == 1
    assert result['curve'][0]['timestamp'] == long['entry_time']
    assert result['curve'][-1]['bh_equity'] == round(10000 * 100 / 110, 2)


def test_fills_include_adverse_slippage_on_both_sides(simulate):
    result = simulate(slippage_bps=10, fee_bps=4, leverage=2).get_json()
    long, short = result['trades']
    assert long['entry_price'] == pytest.approx(110.11)
    assert long['exit_price'] == pytest.approx(98.901)
    assert short['entry_price'] == pytest.approx(90.909)
    assert short['exit_price'] == pytest.approx(100.1)
    after_long = 10000 * (1 + 2 * ((98.901 - 110.11) / 110.11 - 0.0004))
    after_short = after_long * (1 + 2 * ((90.909 - 100.1) / 90.909 - 0.0004))
    assert long['equity'] == round(after_long, 2)
    assert result['summary']['final_equity'] == round(after_short, 2)
    # The passive reference pays one round trip even though the strategy traded twice.
    hold = 99.9 / 110.11 - 0.0004
    assert result['curve'][-1]['bh_equity'] == round(10000 * hold, 2)
    assert result['summary']['buy_hold_return_pct'] == round((hold - 1) * 100, 2)


def test_no_fees_on_skipped_windows(simulate):
    result = simulate(targets=(99, 98, 100), allow_short=False).get_json()
    assert result['params']['slippage_bps'] == 1
    assert result['trades'] == []
    assert result['summary']['final_equity'] == 10000
    assert result['summary']['profit_factor'] is None
    assert result['summary']['skipped_windows'] == 3


def test_loss_is_limited_to_account_balance(simulate):
    result = simulate(leverage=10).get_json()
    assert len(result['trades']) == 1
    assert result['trades'][0]['pnl'] == -10000
    assert result['summary']['final_equity'] == 0
    assert result['summary']['max_drawdown_pct'] == 100


@pytest.mark.parametrize('slip', [-1, 101, 'nan'])
def test_invalid_slippage_rejected(simulate, slip):
    assert simulate(slippage_bps=slip).status_code == 400


def test_invalid_market_data_rejected(simulate, bars):
    bars.loc[40, 'open'] = 0
    assert simulate().status_code == 400
    bars.loc[40, 'open'] = 110
    bars.loc[40, 'timestamps'] = bars.timestamps[39]
    assert simulate().status_code == 400
