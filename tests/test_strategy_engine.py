import numpy as np
import pandas as pd
import pytest

import strategy_engine as se


def _make_ohlcv(n=240, seed=7):
    rng = np.random.default_rng(seed)
    ts = pd.date_range('2026-12-01 08:00:00', periods=n, freq='5min')
    # Alternating trend + range regimes so multiple strategies trigger
    drift = np.concatenate([
        np.linspace(0, 120, n // 3),
        np.sin(np.linspace(0, 8 * np.pi, n // 3)) * 40 + 120,
        np.linspace(120, 20, n - 2 * (n // 3)),
    ])
    noise = rng.normal(0, 8, n)
    close = 20000.0 + drift + noise
    open_ = np.roll(close, 1)
    open_[0] = close[0]
    spread = np.abs(rng.normal(12, 4, n))
    high = np.maximum(open_, close) + spread
    low = np.minimum(open_, close) - spread
    vol = rng.uniform(500, 3000, n)
    return pd.DataFrame({
        'timestamps': ts,
        'open': open_,
        'high': high,
        'low': low,
        'close': close,
        'volume': vol,
    })


@pytest.mark.parametrize('strategy_id', se.STRATEGY_ORDER)
def test_signals_are_strictly_causal(strategy_id):
    """Signal on bar k must not change when future bars after k are modified."""
    df_a = _make_ohlcv(180, seed=11)
    df_b = df_a.copy()
    cut = 130
    df_b.loc[cut + 1:, ['open', 'high', 'low', 'close']] *= 1.5
    sig_a, _ = se.generate_signals(df_a, strategy_id)
    sig_b, _ = se.generate_signals(df_b, strategy_id)
    assert np.array_equal(sig_a[:cut + 1], sig_b[:cut + 1])


def test_conservative_stop_first_when_both_sl_and_tp_hit_same_bar(monkeypatch):
    """If a single bar spans both SL and TP, engine must conservatively record SL."""
    df = _make_ohlcv(100, seed=3)
    # Force a single long signal on bar 60
    fake_sig = np.zeros(len(df), dtype=np.int8)
    fake_sig[60] = 1
    ind = se.compute_indicators(df)
    monkeypatch.setattr(se, 'generate_signals', lambda _df, _sid, _p=None: (fake_sig, ind))

    # Bar 61 opens at 20000 and swings wildly from 18000 to 22000 (hits both SL and TP!)
    df.loc[61, 'open'] = 20000.0
    df.loc[61, 'low'] = 18000.0
    df.loc[61, 'high'] = 22000.0
    df.loc[61, 'close'] = 21500.0
    ind = se.compute_indicators(df)
    monkeypatch.setattr(se, 'generate_signals', lambda _df, _sid, _p=None: (fake_sig, ind))

    res = se.simulate_strategy(df, 'ema_pullback', {'sl_atr': 1.5, 'tp_atr': 2.0, 'trail_atr': 0.0},
                               fee_bps=0.0, slippage_bps=0.0, initial_capital=10000.0, risk_pct=1.0)
    assert len(res['trades']) == 1
    tr = res['trades'][0]
    assert tr['exit_reason'] == '止損 (SL)'
    assert tr['pnl'] < 0


def test_oos_split_and_volume_profile():
    df = _make_ohlcv(260, seed=21)
    res = se.run_backtest_with_oos(df, 'ema_pullback', fee_bps=4.0, slippage_bps=1.0)
    assert res['oos'] is not None
    assert 'in_sample' in res['oos'] and 'out_of_sample' in res['oos']
    assert len(res['curve']) >= 10
    vp = se._volume_profile(df)
    assert vp['val'] <= vp['poc'] <= vp['vah']
