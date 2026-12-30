"""Unit tests for the manual paper trading engine (paper_trader.py)."""
import pytest

from paper_trader import ManualPaperAccount


def make_account(tmp_path):
    notes = []
    acc = ManualPaperAccount(
        state_file=tmp_path / 'paper.json',
        notify_fn=lambda title, body: notes.append((title, body)),
    )
    return acc, notes


def test_market_long_open_partial_close_and_full_close(tmp_path):
    acc, _ = make_account(tmp_path)
    res = acc.place_order(
        symbol='NAS100',
        side='long',
        order_type='market',
        margin=1000,
        leverage=5,
        sl=19800,
        tp=20500,
        live_price=20000,
    )
    assert res['kind'] == 'position'
    pos = res['position']
    # Slippage 1 bps on buy -> 20002.0; notional 5000; open fee 4 bps = 2.0
    assert pos['entry_price'] == pytest.approx(20002.0, rel=1e-4)
    assert pos['notional'] == 5000.0
    assert pos['margin'] == 1000.0
    assert acc.balance == pytest.approx(9998.0, abs=0.01)

    # Partial close 50% at 20200 (sell slippage 1 bps -> 20197.98)
    part = acc.close_position(pos['id'], ratio=0.5, live_price=20200.0)
    assert part['trade']['exit_reason'] == '部分平倉'
    assert part['trade']['pnl'] > 0
    assert len(acc.positions) == 1
    assert acc.positions[0]['margin'] == pytest.approx(500.0, abs=0.01)

    # Close remaining 50%
    full = acc.close_position(pos['id'], ratio=1.0, live_price=20400.0)
    assert full['trade']['exit_reason'] == '手動平倉'
    assert full['trade']['pnl'] > 0
    assert len(acc.positions) == 0
    assert len(acc.history) == 2
    assert acc.state()['stats']['win_rate_pct'] == 100.0


def test_reverse_position_flips_direction(tmp_path):
    acc, _ = make_account(tmp_path)
    res = acc.place_order(symbol='BTC', side='long', margin=500, leverage=10, live_price=100000)
    pos_id = res['position']['id']

    rev = acc.close_position(pos_id, reverse=True, live_price=101000)
    assert rev['trade']['exit_reason'] == '反手平倉'
    assert rev['reversed_position'] is not None
    assert rev['reversed_position']['side'] == 'short'
    assert rev['reversed_position']['symbol_id'] == 'BTC'
    assert len(acc.positions) == 1


def test_sl_tp_and_liquidation_conservative_order(tmp_path):
    acc, notes = make_account(tmp_path)
    res = acc.place_order(
        symbol='NAS100',
        side='long',
        margin=1000,
        leverage=5,
        sl=19900,
        tp=20200,
        live_price=20000,
    )
    open_ms = res['position']['open_ms']

    # Same bar hits both SL and TP -> conservative SL triggers first
    acc.process_tick('NAS100', close_price=20100, high_price=20250, low_price=19850, bar_ms=open_ms + 60_000)
    assert len(acc.positions) == 0
    assert acc.history[0]['exit_reason'] == '止損 (SL)'
    assert acc.history[0]['exit_price'] == 19900
    assert len(notes) == 1

    # High leverage short liquidation test
    res2 = acc.place_order(symbol='BTC', side='short', margin=500, leverage=20, live_price=100000)
    liq = res2['position']['liq_price']
    acc.process_tick('BTC', close_price=liq + 200, high_price=liq + 500, low_price=100000, bar_ms=res2['position']['open_ms'] + 60_000)
    assert len(acc.positions) == 0
    assert acc.history[0]['exit_reason'] == '強制平倉 (強平)'


def test_limit_and_stop_orders_fill_and_cancel(tmp_path):
    acc, notes = make_account(tmp_path)
    # Limit long below market
    o1 = acc.place_order(
        symbol='ETH', side='long', order_type='limit',
        margin=400, leverage=4, price=2950, sl=2900, tp=3100, live_price=3000,
    )
    assert o1['kind'] == 'order'
    assert len(acc.orders) == 1
    assert acc.state()['used_margin'] == 400.0

    # Stop short below market
    o2 = acc.place_order(
        symbol='ETH', side='short', order_type='stop',
        margin=300, leverage=3, price=2920, live_price=3000,
    )
    assert len(acc.orders) == 2

    # Cancel stop order
    acc.cancel_order(o2['order']['id'])
    assert len(acc.orders) == 1

    # Tick dips to 2940 -> triggers limit long at 2950 with maker fee
    acc.process_tick('ETH', close_price=2960, high_price=2980, low_price=2940, bar_ms=o1['order']['created_ms'] + 60_000)
    assert len(acc.orders) == 0
    assert len(acc.positions) == 1
    assert acc.positions[0]['entry_price'] == 2950
    assert acc.positions[0]['source'] == '限價單'
    assert len(notes) == 1


def test_breakeven_modify_deposit_reset_and_persistence(tmp_path):
    acc, _ = make_account(tmp_path)
    res = acc.place_order(symbol='SOL', side='long', margin=500, leverage=5, live_price=200.0)
    pos_id = res['position']['id']

    # Cannot move to breakeven before price moves into profit
    with pytest.raises(ValueError):
        acc.modify_position(pos_id, breakeven=True)

    # Price rallies -> breakeven succeeds
    acc.process_tick('SOL', close_price=205.0, bar_ms=res['position']['open_ms'] + 60_000)
    updated = acc.modify_position(pos_id, breakeven=True)
    assert updated['sl'] > updated['entry_price']

    # Deposit & reload from disk
    acc.deposit(2000)
    reloaded = ManualPaperAccount(state_file=tmp_path / 'paper.json')
    assert reloaded.initial_balance == pytest.approx(12000.0, abs=0.01)
    assert len(reloaded.positions) == 1

    # Reset clears everything cleanly
    reloaded.reset_account(initial_balance=50000, taker_fee_bps=3.0)
    st = reloaded.state()
    assert st['balance'] == 50000.0
    assert st['positions'] == []
    assert st['orders'] == []
    assert st['history'] == []
    assert st['taker_fee_bps'] == 3.0
