"""Quantitative Strategy System: 6 deterministic rule-based strategies, strict next-open
event-driven backtesting with intra-bar ATR SL/TP/trailing stops, 70/30 out-of-sample split,
multi-timeframe market regime radar, strategy arena, parameter grid optimizer, and live
paper-trading monitor with desktop notifications."""
from datetime import datetime, timezone, timedelta
import json
import math
import threading
import time
import uuid
from pathlib import Path

import numpy as np
import pandas as pd
from flask import jsonify, request, send_file

import vest_nas100
import buy_alert

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
PAPER_STATE = ROOT / 'webui' / 'strategy_paper.json'
TW = timezone(timedelta(hours=8))

# ==================== Strategy Catalog ====================
STRATEGIES = {
    'ema_pullback': {
        'id': 'ema_pullback',
        'name': '趨勢回踩確認',
        'en': 'EMA Trend Pullback',
        'regime': '趨勢盤',
        'desc': '順著 EMA 快慢線多空方向與 ADX 趨勢強度，等價格回踩均線並重新站回／跌破確認時進場。',
        'defaults': {'fast_ema': 20, 'slow_ema': 50, 'min_adx': 18, 'vol_mult': 1.0, 'sl_atr': 1.5, 'tp_atr': 2.8, 'trail_atr': 0.0, 'max_hold': 36},
    },
    'donchian_breakout': {
        'id': 'donchian_breakout',
        'name': '通道量能突破',
        'en': 'Donchian Breakout',
        'regime': '趨勢盤',
        'desc': '價格放量突破前 N 根高低點通道（海龜法則改良），搭配 ADX 濾網避開假突破。',
        'defaults': {'channel': 20, 'min_adx': 18, 'vol_mult': 1.2, 'sl_atr': 1.6, 'tp_atr': 3.2, 'trail_atr': 2.0, 'max_hold': 48},
    },
    'bb_mean_reversion': {
        'id': 'bb_mean_reversion',
        'name': '布林極端回歸',
        'en': 'Bollinger + RSI Reclaim',
        'regime': '震盪盤',
        'desc': '盤整體制下（ADX 未過熱），價格插針跌破布林下軌且 RSI 超賣後重新收回帶內做多；上軌對稱做空。',
        'defaults': {'bb_len': 20, 'bb_std': 2.0, 'rsi_low': 32, 'rsi_high': 68, 'max_adx': 30, 'sl_atr': 1.4, 'tp_atr': 2.0, 'trail_atr': 0.0, 'max_hold': 24},
    },
    'squeeze_breakout': {
        'id': 'squeeze_breakout',
        'name': '布林擠壓變盤',
        'en': 'TTM Squeeze Breakout',
        'regime': '壓縮變盤',
        'desc': '偵測布林帶收縮進 Keltner 通道的極度壓縮期，在波動率釋放且動能突破時順勢追擊大行情。',
        'defaults': {'bb_len': 20, 'kc_mult': 1.5, 'min_squeeze': 3, 'vol_mult': 1.1, 'sl_atr': 1.5, 'tp_atr': 3.0, 'trail_atr': 1.8, 'max_hold': 40},
    },
    'vwap_reclaim': {
        'id': 'vwap_reclaim',
        'name': '日內 VWAP 站回',
        'en': 'Intraday VWAP Reclaim',
        'regime': '日內結構',
        'desc': '以每日 UTC 00:00（台灣 08:00）重設的機構均價線 VWAP 為核心，抓掃破後強勢站回並順應均線方向。',
        'defaults': {'fast_ema': 20, 'slow_ema': 50, 'vol_mult': 1.0, 'sl_atr': 1.4, 'tp_atr': 2.4, 'trail_atr': 0.0, 'max_hold': 30},
    },
    'session_orb': {
        'id': 'session_orb',
        'name': '美盤開盤突破 (ORB)',
        'en': 'NY Opening Range Breakout',
        'regime': '美盤開盤',
        'desc': '記錄紐約 09:30–10:00 首 30 分鐘開盤高低區間，突破區間高／低點順勢進場（適合 1m / 5m / 15m）。',
        'defaults': {'orb_mins': 30, 'vol_mult': 1.0, 'sl_atr': 1.5, 'tp_atr': 2.8, 'trail_atr': 0.0, 'max_hold': 36},
    },
}
STRATEGY_ORDER = ('ema_pullback', 'donchian_breakout', 'bb_mean_reversion', 'squeeze_breakout', 'vwap_reclaim', 'session_orb')


# ==================== Indicators & Feature Computation ====================
def _load_df_from_vest_or_file(ui, symbol='NAS100', interval='5m', file_path=None, fresh=False):
    if file_path:
        valid = {f['path'] for f in ui.load_data_files()}
        if file_path not in valid:
            raise ValueError('找不到指定的本機行情檔。')
        df, err = ui.load_data_file(file_path)
        if err or df is None:
            raise ValueError(err or '無法讀取行情檔。')
        parsed = vest_nas100.parse_vest_filename(Path(file_path).name)
        sym = parsed[0] if parsed else 'LOCAL'
        iv = parsed[1] if parsed else 'custom'
        step_ms = vest_nas100.INTERVALS[iv]['step'] if iv in vest_nas100.INTERVALS else _infer_step_ms(df['timestamps'])
        return df.reset_index(drop=True), sym, iv, Path(file_path).name, step_ms

    sym = vest_nas100.normalize_symbol(symbol)
    iv = vest_nas100.normalize_interval(interval)
    target = DATA / vest_nas100.filename_for(iv, sym)
    if fresh or not target.is_file():
        live_data = vest_nas100.pull(iv, force=True, symbol=sym)
        snap = vest_nas100.snapshot(live_data)
        target = Path(snap['file_path'])
    df, err = ui.load_data_file(str(target))
    if err or df is None:
        raise ValueError(err or '無法讀取行情檔。')
    return df.reset_index(drop=True), sym, iv, target.name, vest_nas100.INTERVALS[iv]['step']


def _infer_step_ms(ts_series):
    if len(ts_series) < 2:
        return 300_000
    diffs = ts_series.diff().dropna()
    diffs = diffs[diffs > pd.Timedelta(0)]
    return int(round(diffs.median().total_seconds() * 1000)) if not diffs.empty else 300_000


def compute_indicators(df):
    """Vectorized technical indicator bundle (strictly causal — zero future leakage)."""
    out = df.copy()
    o, h, l, c = out['open'].astype(float), out['high'].astype(float), out['low'].astype(float), out['close'].astype(float)
    v = out['volume'].astype(float) if 'volume' in out.columns else pd.Series(0.0, index=out.index)

    out['ema10'] = c.ewm(span=10, adjust=False).mean()
    out['ema20'] = c.ewm(span=20, adjust=False).mean()
    out['ema50'] = c.ewm(span=50, adjust=False).mean()
    out['ema100'] = c.ewm(span=100, adjust=False).mean()

    # True Range & ATR(14)
    prev_c = c.shift(1)
    tr = pd.concat([(h - l).abs(), (h - prev_c).abs(), (l - prev_c).abs()], axis=1).max(axis=1)
    out['atr14'] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    out['atr_pct'] = (out['atr14'] / c.replace(0, np.nan)) * 100.0

    # RSI(14)
    diff = c.diff()
    gain = diff.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    loss = (-diff.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    out['rsi14'] = 100.0 - (100.0 / (1.0 + gain / loss.replace(0, np.nan)))
    out['rsi14'] = out['rsi14'].fillna(50.0)

    # ADX(14)
    up_move = h.diff()
    dn_move = -l.diff()
    plus_dm = np.where((up_move > dn_move) & (up_move > 0), up_move, 0.0)
    minus_dm = np.where((dn_move > up_move) & (dn_move > 0), dn_move, 0.0)
    atr_safe = out['atr14'].replace(0, np.nan)
    plus_di = 100.0 * pd.Series(plus_dm, index=out.index).ewm(alpha=1 / 14, adjust=False).mean() / atr_safe
    minus_di = 100.0 * pd.Series(minus_dm, index=out.index).ewm(alpha=1 / 14, adjust=False).mean() / atr_safe
    dx = 100.0 * (plus_di - minus_di).abs() / (plus_di + minus_di).replace(0, np.nan)
    out['adx14'] = dx.ewm(alpha=1 / 14, adjust=False).mean().fillna(0.0)
    out['plus_di'] = plus_di.fillna(0.0)
    out['minus_di'] = minus_di.fillna(0.0)

    # Bollinger Bands (20, 2) & Keltner Channel (20, 1.5) for TTM Squeeze
    bb_mid = c.rolling(20).mean()
    bb_sd = c.rolling(20).std(ddof=0)
    out['bb_mid'] = bb_mid
    out['bb_up'] = bb_mid + 2.0 * bb_sd
    out['bb_dn'] = bb_mid - 2.0 * bb_sd
    out['kc_up'] = out['ema20'] + 1.5 * out['atr14']
    out['kc_dn'] = out['ema20'] - 1.5 * out['atr14']
    out['squeeze'] = (out['bb_up'] < out['kc_up']) & (out['bb_dn'] > out['kc_dn'])
    out['vol_ma20'] = v.rolling(20).mean().replace(0, np.nan)
    out['vol_ratio'] = (v / out['vol_ma20']).fillna(1.0)

    # Daily VWAP reset at 08:00 TW (00:00 UTC)
    ts = pd.to_datetime(out['timestamps'])
    # Shift by -8 hours so 08:00 TW becomes 00:00 of the UTC trading day
    utc_day = (ts - pd.Timedelta(hours=8)).dt.date
    tp = (h + l + c) / 3.0
    cum_pv = (tp * v).groupby(utc_day).cumsum()
    cum_v = v.groupby(utc_day).cumsum().replace(0, np.nan)
    out['vwap'] = (cum_pv / cum_v).fillna(c)

    return out


def generate_signals(df, strategy_id, params=None):
    """Return integer numpy array of length len(df): +1=Long, -1=Short, 0=Flat on closed bar i."""
    if strategy_id not in STRATEGIES:
        raise ValueError(f'不支援的策略：{strategy_id}')
    p = {**STRATEGIES[strategy_id]['defaults'], **(params or {})}
    ind = compute_indicators(df)
    n = len(ind)
    sig = np.zeros(n, dtype=np.int8)
    if n < 60:
        return sig, ind

    o, h, l, c = ind['open'], ind['high'], ind['low'], ind['close']
    adx = ind['adx14']
    vol_r = ind['vol_ratio']
    vol_ok = (vol_r >= float(p.get('vol_mult', 1.0))) | (ind['vol_ma20'].isna())

    if strategy_id == 'ema_pullback':
        fast = c.ewm(span=max(5, int(p['fast_ema'])), adjust=False).mean()
        slow = c.ewm(span=max(10, int(p['slow_ema'])), adjust=False).mean()
        min_adx = float(p['min_adx'])
        long_cond = (fast > slow) & (adx >= min_adx) & (l.shift(1) <= fast.shift(1)) & (c > fast) & (c > o) & vol_ok
        short_cond = (fast < slow) & (adx >= min_adx) & (h.shift(1) >= fast.shift(1)) & (c < fast) & (c < o) & vol_ok
        sig[long_cond.to_numpy()] = 1
        sig[short_cond.to_numpy()] = -1

    elif strategy_id == 'donchian_breakout':
        ch = max(5, int(p['channel']))
        hi = h.rolling(ch).max().shift(1)
        lo = l.rolling(ch).min().shift(1)
        min_adx = float(p['min_adx'])
        long_cond = (c > hi) & (c.shift(1) <= hi.shift(1)) & (adx >= min_adx) & vol_ok
        short_cond = (c < lo) & (c.shift(1) >= lo.shift(1)) & (adx >= min_adx) & vol_ok
        sig[long_cond.to_numpy()] = 1
        sig[short_cond.to_numpy()] = -1

    elif strategy_id == 'bb_mean_reversion':
        blen = max(10, int(p['bb_len']))
        bstd = float(p['bb_std'])
        mid = c.rolling(blen).mean()
        sd = c.rolling(blen).std(ddof=0)
        up = mid + bstd * sd
        dn = mid - bstd * sd
        rsi = ind['rsi14']
        max_adx = float(p['max_adx'])
        long_cond = (adx <= max_adx) & ((l.shift(1) < dn.shift(1)) | (c.shift(1) < dn.shift(1))) & (rsi.shift(1) <= float(p['rsi_low'])) & (c > dn) & (c > o)
        short_cond = (adx <= max_adx) & ((h.shift(1) > up.shift(1)) | (c.shift(1) > up.shift(1))) & (rsi.shift(1) >= float(p['rsi_high'])) & (c < up) & (c < o)
        sig[long_cond.to_numpy()] = 1
        sig[short_cond.to_numpy()] = -1

    elif strategy_id == 'squeeze_breakout':
        blen = max(10, int(p['bb_len']))
        kc_m = float(p['kc_mult'])
        min_sq = max(1, int(p['min_squeeze']))
        mid = c.rolling(blen).mean()
        sd = c.rolling(blen).std(ddof=0)
        ema_k = c.ewm(span=blen, adjust=False).mean()
        sq = ((mid + 2.0 * sd) < (ema_k + kc_m * ind['atr14'])) & ((mid - 2.0 * sd) > (ema_k - kc_m * ind['atr14']))
        # Was in squeeze for at least min_sq consecutive bars ending on previous bar, now firing!
        sq_count = sq.rolling(min_sq).sum().shift(1) >= min_sq
        mom = c - ((h.rolling(blen).max() + l.rolling(blen).min()) / 2.0 + ema_k) / 2.0
        long_cond = sq_count & (~sq) & (mom > 0) & (c > mid) & (c > o) & vol_ok
        short_cond = sq_count & (~sq) & (mom < 0) & (c < mid) & (c < o) & vol_ok
        sig[long_cond.to_numpy()] = 1
        sig[short_cond.to_numpy()] = -1

    elif strategy_id == 'vwap_reclaim':
        fast = c.ewm(span=max(5, int(p['fast_ema'])), adjust=False).mean()
        slow = c.ewm(span=max(10, int(p['slow_ema'])), adjust=False).mean()
        vwap = ind['vwap']
        long_cond = (fast >= slow) & (c.shift(1) < vwap.shift(1)) & (c > vwap) & (c > o) & vol_ok
        short_cond = (fast <= slow) & (c.shift(1) > vwap.shift(1)) & (c < vwap) & (c < o) & vol_ok
        sig[long_cond.to_numpy()] = 1
        sig[short_cond.to_numpy()] = -1

    elif strategy_id == 'session_orb':
        # NY Opening Range: 09:30 -> 09:30 + orb_mins in America/New_York
        orb_mins = max(15, min(60, int(p.get('orb_mins', 30))))
        ts_tw = pd.to_datetime(ind['timestamps']).dt.tz_localize(TW)
        ts_ny = ts_tw.dt.tz_convert('America/New_York')
        ny_min = ts_ny.dt.hour * 60 + ts_ny.dt.minute
        ny_day = ts_ny.dt.date
        orb_hi = {}
        orb_lo = {}
        traded_day = set()
        for i in range(55, n):
            d_key = ny_day.iloc[i]
            m = int(ny_min.iloc[i])
            if 570 <= m < 570 + orb_mins:
                orb_hi[d_key] = max(orb_hi.get(d_key, -math.inf), float(h.iloc[i]))
                orb_lo[d_key] = min(orb_lo.get(d_key, math.inf), float(l.iloc[i]))
            elif 570 + orb_mins <= m < 900 and d_key in orb_hi and d_key not in traded_day:
                if float(c.iloc[i]) > orb_hi[d_key] and bool(vol_ok.iloc[i]):
                    sig[i] = 1
                    traded_day.add(d_key)
                elif float(c.iloc[i]) < orb_lo[d_key] and bool(vol_ok.iloc[i]):
                    sig[i] = -1
                    traded_day.add(d_key)

    sig[:55] = 0
    return sig, ind


# ==================== Strict Event-Driven Backtest Engine ====================
def _annual_factor(step_ms):
    bars_per_year = (365.25 * 86_400_000) / max(60_000, step_ms)
    return math.sqrt(bars_per_year)


def simulate_strategy(df, strategy_id, params=None, *, step_ms=300_000, allow_short=True,
                      fee_bps=4.0, slippage_bps=1.0, initial_capital=10000.0,
                      risk_pct=1.0, max_leverage=3.0, start_idx=55, end_idx=None):
    """Strict causal next-open execution with intra-bar ATR SL/TP/trailing stops and fixed-risk sizing."""
    p = {**STRATEGIES[strategy_id]['defaults'], **(params or {})}
    sig, ind = generate_signals(df, strategy_id, p)
    n = len(ind)
    end_idx = n if end_idx is None else min(n, end_idx)
    start_idx = max(55, min(start_idx, end_idx - 2))

    sl_mult = max(0.3, float(p.get('sl_atr', 1.5)))
    tp_mult = max(0.5, float(p.get('tp_atr', 2.5)))
    trail_mult = max(0.0, float(p.get('trail_atr', 0.0)))
    max_hold = max(2, int(p.get('max_hold', 36)))
    fee_rate = (fee_bps / 10000.0) / 2.0  # per side
    slip_rate = slippage_bps / 10000.0
    risk_frac = max(0.1, min(10.0, float(risk_pct))) / 100.0
    lev_cap = max(0.5, min(20.0, float(max_leverage)))

    o_arr = ind['open'].to_numpy(dtype=np.float64)
    h_arr = ind['high'].to_numpy(dtype=np.float64)
    l_arr = ind['low'].to_numpy(dtype=np.float64)
    c_arr = ind['close'].to_numpy(dtype=np.float64)
    atr_arr = ind['atr14'].to_numpy(dtype=np.float64)
    ts_arr = [t.isoformat() for t in pd.to_datetime(ind['timestamps'])]

    equity = float(initial_capital)
    peak_eq = equity
    max_dd = 0.0
    bh_start_price = o_arr[start_idx + 1] if start_idx + 1 < end_idx else c_arr[start_idx]
    bh_entry = bh_start_price * (1.0 + slip_rate)

    trades = []
    curve = []
    pos = None  # active position dict

    for i in range(start_idx, end_idx):
        # 1. Manage open position on bar i (intra-bar SL/TP/trailing/timeout)
        if pos is not None:
            bar_h, bar_l, bar_c, bar_o = h_arr[i], l_arr[i], c_arr[i], o_arr[i]
            held = i - pos['entry_i']
            exit_price = None
            exit_reason = None

            if pos['side'] == 1:
                # Gap open through SL or TP
                if bar_o <= pos['sl']:
                    exit_price, exit_reason = bar_o, '止損 (SL)'
                elif bar_o >= pos['tp']:
                    exit_price, exit_reason = bar_o, '止盈 (TP)'
                else:
                    # Conservative tie-breaker: check SL before TP if both hit in same bar
                    if bar_l <= pos['sl']:
                        exit_price, exit_reason = pos['sl'], ('移動止損' if pos['trailed'] else '止損 (SL)')
                    elif bar_h >= pos['tp']:
                        exit_price, exit_reason = pos['tp'], '止盈 (TP)'
                    else:
                        if trail_mult > 0 and atr_arr[i] > 0:
                            new_sl = bar_h - trail_mult * atr_arr[i]
                            if new_sl > pos['sl']:
                                pos['sl'] = new_sl
                                pos['trailed'] = True
                        if held >= max_hold or i == end_idx - 1:
                            exit_price, exit_reason = bar_c, ('收尾平倉' if i == end_idx - 1 else '超時平倉')
            else:
                if bar_o >= pos['sl']:
                    exit_price, exit_reason = bar_o, '止損 (SL)'
                elif bar_o <= pos['tp']:
                    exit_price, exit_reason = bar_o, '止盈 (TP)'
                else:
                    if bar_h >= pos['sl']:
                        exit_price, exit_reason = pos['sl'], ('移動止損' if pos['trailed'] else '止損 (SL)')
                    elif bar_l <= pos['tp']:
                        exit_price, exit_reason = pos['tp'], '止盈 (TP)'
                    else:
                        if trail_mult > 0 and atr_arr[i] > 0:
                            new_sl = bar_l + trail_mult * atr_arr[i]
                            if new_sl < pos['sl']:
                                pos['sl'] = new_sl
                                pos['trailed'] = True
                        if held >= max_hold or i == end_idx - 1:
                            exit_price, exit_reason = bar_c, ('收尾平倉' if i == end_idx - 1 else '超時平倉')

            if exit_price is not None:
                # Apply adverse exit slippage + exit fee
                fill_exit = exit_price * (1.0 - slip_rate) if pos['side'] == 1 else exit_price * (1.0 + slip_rate)
                raw_move = (fill_exit - pos['fill_entry']) / pos['fill_entry'] * pos['side']
                gross_pnl = pos['notional'] * raw_move
                fees = pos['notional'] * fee_rate + pos['notional'] * (1.0 + raw_move) * fee_rate
                net_pnl = max(-equity, gross_pnl - fees)
                equity = max(0.0, equity + net_pnl)
                peak_eq = max(peak_eq, equity)
                dd = (peak_eq - equity) / peak_eq * 100.0 if peak_eq > 0 else 0.0
                max_dd = max(max_dd, dd)
                r_mult = net_pnl / pos['risk_usd'] if pos['risk_usd'] > 0 else 0.0

                trades.append({
                    'id': len(trades) + 1,
                    'side': 'long' if pos['side'] == 1 else 'short',
                    'entry_time': ts_arr[pos['entry_i']],
                    'exit_time': ts_arr[i],
                    'bars_held': held,
                    'entry_price': round(pos['fill_entry'], 5),
                    'exit_price': round(fill_exit, 5),
                    'sl': round(pos['init_sl'], 5),
                    'tp': round(pos['tp'], 5),
                    'exit_reason': exit_reason,
                    'r_multiple': round(r_mult, 2),
                    'net_pct': round(net_pnl / max(1e-9, pos['eq_before']) * 100.0, 3),
                    'pnl': round(net_pnl, 2),
                    'equity': round(equity, 2),
                })
                pos = None

        # 2. Record equity curve point (sampled cleanly if > 400 bars)
        bh_eq = initial_capital * ((c_arr[i] * (1.0 - slip_rate)) / bh_entry) * (1.0 - 2.0 * fee_rate)
        dd_now = (peak_eq - equity) / peak_eq * 100.0 if peak_eq > 0 else 0.0
        curve.append({
            'timestamp': ts_arr[i],
            'equity': round(equity, 2),
            'bh_equity': round(bh_eq, 2),
            'drawdown_pct': round(dd_now, 2),
        })

        # 3. Check for new entry signal on CLOSED bar i -> fill at NEXT bar open (i + 1)
        if pos is None and equity > 1.0 and i + 1 < end_idx:
            s_val = int(sig[i])
            if s_val == -1 and not allow_short:
                s_val = 0
            if s_val != 0 and atr_arr[i] > 0:
                entry_open = o_arr[i + 1]
                fill_entry = entry_open * (1.0 + slip_rate) if s_val == 1 else entry_open * (1.0 - slip_rate)
                sl_dist = sl_mult * atr_arr[i]
                tp_dist = tp_mult * atr_arr[i]
                sl_price = fill_entry - sl_dist if s_val == 1 else fill_entry + sl_dist
                tp_price = fill_entry + tp_dist if s_val == 1 else fill_entry - tp_dist
                if sl_price > 0 and tp_price > 0:
                    risk_usd = equity * risk_frac
                    sl_pct = max(sl_dist / fill_entry, 0.0005)
                    notional = min(equity * lev_cap, risk_usd / sl_pct)
                    pos = {
                        'side': s_val,
                        'entry_i': i + 1,
                        'fill_entry': fill_entry,
                        'sl': sl_price,
                        'init_sl': sl_price,
                        'tp': tp_price,
                        'trailed': False,
                        'notional': notional,
                        'risk_usd': risk_usd,
                        'eq_before': equity,
                    }

    # Performance metrics
    wins = [t for t in trades if t['pnl'] > 0]
    losses = [t for t in trades if t['pnl'] <= 0]
    gross_profit = sum(t['pnl'] for t in wins)
    gross_loss = abs(sum(t['pnl'] for t in losses))
    pf = (gross_profit / gross_loss) if gross_loss > 0 else (99.9 if gross_profit > 0 else 0.0)
    total_ret = (equity - initial_capital) / initial_capital * 100.0
    bh_ret = ((curve[-1]['bh_equity'] - initial_capital) / initial_capital * 100.0) if curve else 0.0
    exp_r = float(np.mean([t['r_multiple'] for t in trades])) if trades else 0.0

    # Max consecutive losses
    max_consec_loss = cur_loss = 0
    for t in trades:
        if t['pnl'] <= 0:
            cur_loss += 1
            max_consec_loss = max(max_consec_loss, cur_loss)
        else:
            cur_loss = 0

    # Exit reason counts
    exits = {}
    for t in trades:
        exits[t['exit_reason']] = exits.get(t['exit_reason'], 0) + 1

    # Per-bar equity return Sharpe
    eq_series = np.array([pt['equity'] for pt in curve], dtype=np.float64)
    bar_rets = np.diff(eq_series) / np.maximum(eq_series[:-1], 1e-9) if len(eq_series) > 2 else np.array([])
    sharpe = float(np.mean(bar_rets) / np.std(bar_rets) * _annual_factor(step_ms)) if len(bar_rets) > 2 and np.std(bar_rets) > 1e-12 else 0.0

    # Downsample curve cleanly for UI rendering if > 320 points
    if len(curve) > 320:
        idx_pts = np.linspace(0, len(curve) - 1, 320, dtype=int)
        curve_out = [curve[k] for k in sorted(set(idx_pts.tolist()))]
    else:
        curve_out = curve

    summary = {
        'initial_capital': initial_capital,
        'final_equity': round(equity, 2),
        'total_return_pct': round(total_ret, 2),
        'buy_hold_return_pct': round(bh_ret, 2),
        'alpha_pct': round(total_ret - bh_ret, 2),
        'total_trades': len(trades),
        'win_trades': len(wins),
        'loss_trades': len(losses),
        'win_rate_pct': round(len(wins) / len(trades) * 100.0, 1) if trades else 0.0,
        'profit_factor': round(pf, 2),
        'expectancy_r': round(exp_r, 3),
        'avg_win_pct': round(float(np.mean([t['net_pct'] for t in wins])), 2) if wins else 0.0,
        'avg_loss_pct': round(float(np.mean([t['net_pct'] for t in losses])), 2) if losses else 0.0,
        'max_drawdown_pct': round(max_dd, 2),
        'sharpe': round(sharpe, 2),
        'max_consec_losses': max_consec_loss,
        'exits': exits,
        'from_time': ts_arr[start_idx],
        'to_time': ts_arr[end_idx - 1],
        'bars': end_idx - start_idx,
    }
    return {'summary': summary, 'curve': curve_out, 'trades': trades, 'params': p}


def run_backtest_with_oos(df, strategy_id, params=None, **kwargs):
    """Run full-sample backtest + strict 70/30 In-Sample / Out-of-Sample verification."""
    n = len(df)
    full = simulate_strategy(df, strategy_id, params, **kwargs)
    split = max(70, int(55 + (n - 55) * 0.70))
    if n - split >= 35:
        ins = simulate_strategy(df, strategy_id, params, start_idx=55, end_idx=split, **kwargs)
        oos = simulate_strategy(df, strategy_id, params, start_idx=split, end_idx=n, **kwargs)
        full['oos'] = {
            'in_sample': ins['summary'],
            'out_of_sample': oos['summary'],
            'split_time': pd.to_datetime(df['timestamps'].iloc[split]).isoformat(),
        }
    else:
        full['oos'] = None
    return full


# ==================== Market Radar, Regime & Institutional Levels ====================
def _volume_profile(df, bins=24):
    recent = df.tail(min(len(df), 288))
    lo, hi = float(recent['low'].min()), float(recent['high'].max())
    if hi <= lo:
        mid = float(recent['close'].iloc[-1])
        return {'poc': mid, 'vah': mid, 'val': mid}
    edges = np.linspace(lo, hi, bins + 1)
    vols = np.zeros(bins, dtype=np.float64)
    tp = ((recent['high'] + recent['low'] + recent['close']) / 3.0).to_numpy()
    vv = (recent['volume'].to_numpy(dtype=np.float64) if 'volume' in recent.columns else np.ones(len(recent)))
    idx = np.clip(np.digitize(tp, edges) - 1, 0, bins - 1)
    for b, vol in zip(idx, vv):
        vols[b] += max(0.0, vol)
    poc_i = int(np.argmax(vols))
    poc = float((edges[poc_i] + edges[poc_i + 1]) / 2.0)

    # 70% Value Area expanding outward from POC
    total_v = float(np.sum(vols))
    if total_v <= 0:
        return {'poc': poc, 'vah': hi, 'val': lo}
    target_v = total_v * 0.70
    acc = vols[poc_i]
    l_i = r_i = poc_i
    while acc < target_v and (l_i > 0 or r_i < bins - 1):
        lv = vols[l_i - 1] if l_i > 0 else -1
        rv = vols[r_i + 1] if r_i < bins - 1 else -1
        if rv >= lv and r_i < bins - 1:
            r_i += 1
            acc += vols[r_i]
        elif l_i > 0:
            l_i -= 1
            acc += vols[l_i]
        else:
            break
    return {
        'poc': round(poc, 5),
        'vah': round(float(edges[r_i + 1]), 5),
        'val': round(float(edges[l_i]), 5),
    }


def _compute_radar(ui, symbol='NAS100', primary_interval='5m'):
    sym = vest_nas100.normalize_symbol(symbol)
    primary_iv = vest_nas100.normalize_interval(primary_interval)
    sym_meta = vest_nas100.SYMBOLS[sym]

    # Multi-timeframe resonance across 5m / 15m / 1h / 4h
    mtf_list = []
    primary_df = None
    primary_ind = None
    for iv in ('5m', '15m', '1h', '4h'):
        try:
            data = vest_nas100.pull(iv, force=False, symbol=sym)
            step = vest_nas100.INTERVALS[iv]['step']
            closed = [b for b in data['bars'] if b[0] + step <= data['received']]
            df_iv = pd.DataFrame(closed, columns=['t', 'open', 'high', 'low', 'close', 'volume'])
            df_iv['timestamps'] = pd.to_datetime(df_iv['t'], unit='ms', utc=True).dt.tz_convert(TW).dt.tz_localize(None)
            ind = compute_indicators(df_iv)
            last = ind.iloc[-1]
            c = float(last['close'])
            e20, e50 = float(last['ema20']), float(last['ema50'])
            adx = float(last['adx14'])
            rsi = float(last['rsi14'])
            vwap = float(last['vwap'])
            sq = bool(last['squeeze'])

            if e20 > e50 and c > e20:
                trend = 'bullish'
                trend_label = '多頭趨勢'
            elif e20 < e50 and c < e20:
                trend = 'bearish'
                trend_label = '空頭趨勢'
            else:
                trend = 'neutral'
                trend_label = '震盪整理'

            mtf_list.append({
                'interval': iv,
                'label': vest_nas100.INTERVALS[iv]['label'],
                'close': c,
                'trend': trend,
                'trend_label': trend_label,
                'adx': round(adx, 1),
                'rsi': round(rsi, 1),
                'atr': round(float(last['atr14']), sym_meta['decimals'] + 1),
                'atr_pct': round(float(last['atr_pct']), 3),
                'above_vwap': bool(c >= vwap),
                'vwap_diff_pct': round((c - vwap) / vwap * 100.0, 3) if vwap else 0.0,
                'squeeze': sq,
            })
            if iv == primary_iv:
                primary_df = df_iv
                primary_ind = ind
        except Exception:
            mtf_list.append({'interval': iv, 'label': vest_nas100.INTERVALS[iv]['label'], 'error': True})

    if primary_df is None:
        primary_df, _, _, _, _ = _load_df_from_vest_or_file(ui, sym, primary_iv, fresh=False)
        primary_ind = compute_indicators(primary_df)

    # Market regime synthesis
    valid_mtf = [x for x in mtf_list if not x.get('error')]
    bull_n = sum(1 for x in valid_mtf if x['trend'] == 'bullish')
    bear_n = sum(1 for x in valid_mtf if x['trend'] == 'bearish')
    avg_adx = float(np.mean([x['adx'] for x in valid_mtf])) if valid_mtf else 0.0
    any_sq = any(x['squeeze'] for x in valid_mtf[:2])

    if any_sq:
        regime = {'code': 'squeeze', 'label': '波動壓縮（變盤前夕）', 'recommended': ['squeeze_breakout', 'donchian_breakout'], 'hint': '布林帶壓縮進 Keltner 通道，即將出現方向突破，建議改用突破型策略並控制止損。'}
    elif bull_n >= 3 and avg_adx >= 18:
        regime = {'code': 'bull_trend', 'label': '多週期共振多頭', 'recommended': ['ema_pullback', 'donchian_breakout', 'vwap_reclaim'], 'hint': '大週期與短週期同步偏多，優先順勢做多回踩或突破，避免逆勢摸頂。'}
    elif bear_n >= 3 and avg_adx >= 18:
        regime = {'code': 'bear_trend', 'label': '多週期共振空頭', 'recommended': ['ema_pullback', 'donchian_breakout', 'vwap_reclaim'], 'hint': '大週期與短週期同步偏空，優先順勢反彈放空或跌破追擊，避免逆勢接刀。'}
    else:
        regime = {'code': 'range', 'label': '區間震盪整理', 'recommended': ['bb_mean_reversion', 'vwap_reclaim'], 'hint': '各週期方向分歧或 ADX 偏低，適合布林極端回歸或 VWAP 高拋低吸，追突破容易被洗。'}

    # Institutional key levels (PDH/PDL, Today H/L, VWAP, Volume Profile POC/VAH/VAL)
    last_bar = primary_ind.iloc[-1]
    cur_price = float(last_bar['close'])
    cur_atr = float(last_bar['atr14'])
    ts_utc_day = (pd.to_datetime(primary_df['timestamps']) - pd.Timedelta(hours=8)).dt.date
    days = sorted(ts_utc_day.unique())
    today_df = primary_df[ts_utc_day == days[-1]]
    prev_df = primary_df[ts_utc_day == days[-2]] if len(days) >= 2 else today_df
    vp = _volume_profile(primary_df)
    levels = {
        'price': cur_price,
        'atr14': round(cur_atr, sym_meta['decimals'] + 1),
        'vwap': round(float(last_bar['vwap']), sym_meta['decimals'] + 1),
        'today_high': round(float(today_df['high'].max()), sym_meta['decimals'] + 1),
        'today_low': round(float(today_df['low'].min()), sym_meta['decimals'] + 1),
        'pdh': round(float(prev_df['high'].max()), sym_meta['decimals'] + 1),
        'pdl': round(float(prev_df['low'].min()), sym_meta['decimals'] + 1),
        **vp,
    }

    # Evaluate all 6 strategies on the latest closed bars to surface live setups
    live_signals = []
    for sid in STRATEGY_ORDER:
        spec = STRATEGIES[sid]
        sig_arr, _ = generate_signals(primary_df, sid, spec['defaults'])
        # Check latest 3 closed bars so user sees just-fired setups too
        recent_idx = None
        for idx in range(len(sig_arr) - 1, max(-1, len(sig_arr) - 4), -1):
            if sig_arr[idx] != 0:
                recent_idx = idx
                break
        if recent_idx is not None:
            side = int(sig_arr[recent_idx])
            bars_ago = len(sig_arr) - 1 - recent_idx
            sl_d = spec['defaults']['sl_atr'] * cur_atr
            tp_d = spec['defaults']['tp_atr'] * cur_atr
            sl_p = cur_price - sl_d if side == 1 else cur_price + sl_d
            tp_p = cur_price + tp_d if side == 1 else cur_price - tp_d
            live_signals.append({
                'strategy_id': sid,
                'strategy_name': spec['name'],
                'regime': spec['regime'],
                'status': 'active',
                'bars_ago': bars_ago,
                'signal_time': pd.to_datetime(primary_df['timestamps'].iloc[recent_idx]).isoformat(),
                'side': 'long' if side == 1 else 'short',
                'entry': round(cur_price, sym_meta['decimals'] + 1),
                'sl': round(sl_p, sym_meta['decimals'] + 1),
                'tp': round(tp_p, sym_meta['decimals'] + 1),
                'rr': round(tp_d / sl_d, 2) if sl_d > 0 else 0.0,
            })
        else:
            live_signals.append({
                'strategy_id': sid,
                'strategy_name': spec['name'],
                'regime': spec['regime'],
                'status': 'idle',
                'side': 'flat',
            })

    return {
        'symbol_id': sym,
        'symbol_name': sym_meta['name'],
        'decimals': sym_meta['decimals'],
        'interval': primary_iv,
        'updated': datetime.now().isoformat(timespec='seconds'),
        'mtf': mtf_list,
        'regime': regime,
        'levels': levels,
        'signals': live_signals,
    }


# ==================== Live Strategy Monitor & Paper Trading Engine ====================
class StrategyPaperMonitor:
    """Monitors user-activated strategies on live closed bars, manages simulated paper
    positions with SL/TP tracking, and dispatches Windows desktop alerts."""

    def __init__(self):
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self.rules = []       # active monitored strategy rules
        self.positions = []   # open simulated positions
        self.closed = []      # closed simulated trades
        self.equity = 10000.0
        self.last_check = None
        self._load()

    def _load(self):
        try:
            if PAPER_STATE.is_file():
                d = json.loads(PAPER_STATE.read_text(encoding='utf-8'))
                self.rules = d.get('rules', [])
                self.positions = d.get('positions', [])
                self.closed = d.get('closed', [])
                self.equity = float(d.get('equity', 10000.0))
        except (OSError, ValueError):
            pass

    def _save(self):
        try:
            PAPER_STATE.parent.mkdir(parents=True, exist_ok=True)
            PAPER_STATE.write_text(json.dumps({
                'rules': self.rules,
                'positions': self.positions,
                'closed': self.closed[-200:],
                'equity': round(self.equity, 2),
            }, ensure_ascii=False, indent=2), encoding='utf-8')
        except OSError:
            pass

    def add_rule(self, symbol, interval, strategy_id, allow_short=True, risk_pct=1.0, notify=True, params=None):
        sym = vest_nas100.normalize_symbol(symbol)
        iv = vest_nas100.normalize_interval(interval)
        if strategy_id not in STRATEGIES:
            raise ValueError('不支援的策略。')
        rule = {
            'id': uuid.uuid4().hex[:10],
            'symbol_id': sym,
            'symbol_name': vest_nas100.SYMBOLS[sym]['name'],
            'interval': iv,
            'strategy_id': strategy_id,
            'strategy_name': STRATEGIES[strategy_id]['name'],
            'allow_short': bool(allow_short),
            'risk_pct': max(0.2, min(5.0, float(risk_pct))),
            'notify': bool(notify),
            'params': {**STRATEGIES[strategy_id]['defaults'], **(params or {})},
            'enabled': True,
            'last_bar_ms': 0,
            'created': datetime.now().isoformat(timespec='seconds'),
        }
        with self._lock:
            self.rules = [r for r in self.rules if not (r['symbol_id'] == sym and r['interval'] == iv and r['strategy_id'] == strategy_id)]
            self.rules.insert(0, rule)
            self._save()
        return rule

    def remove_rule(self, rule_id):
        with self._lock:
            self.rules = [r for r in self.rules if r['id'] != rule_id]
            self._save()

    def reset_paper(self, initial_equity=10000.0):
        with self._lock:
            self.positions = []
            self.closed = []
            self.equity = max(100.0, float(initial_equity))
            self._save()

    def close_position_now(self, pos_id):
        with self._lock:
            pos = next((p for p in self.positions if p['id'] == pos_id), None)
            if not pos:
                return None
            sym = pos['symbol_id']
        data = vest_nas100.pull(pos['interval'], force=True, symbol=sym)
        price = float(data['bars'][-1][4])
        with self._lock:
            return self._settle_position(pos_id, price, '手動平倉')

    def _settle_position(self, pos_id, exit_price, reason):
        pos = next((p for p in self.positions if p['id'] == pos_id), None)
        if not pos:
            return None
        side = 1 if pos['side'] == 'long' else -1
        raw_ret = (exit_price - pos['entry_price']) / pos['entry_price'] * side
        pnl = pos['notional'] * (raw_ret - 0.0004)  # 4 bps round-trip fee
        self.equity = max(0.0, self.equity + pnl)
        r_mult = pnl / pos['risk_usd'] if pos['risk_usd'] > 0 else 0.0
        trade = {
            **pos,
            'exit_price': round(exit_price, 5),
            'exit_time': datetime.now().isoformat(timespec='seconds'),
            'exit_reason': reason,
            'pnl': round(pnl, 2),
            'r_multiple': round(r_mult, 2),
            'equity_after': round(self.equity, 2),
        }
        self.positions = [p for p in self.positions if p['id'] != pos_id]
        self.closed.insert(0, trade)
        self._save()
        return trade

    def check_once(self):
        with self._lock:
            active_rules = [dict(r) for r in self.rules if r.get('enabled')]
            open_pos = [dict(p) for p in self.positions]
        if not active_rules and not open_pos:
            return

        # Fetch unique (symbol, interval) feeds once
        pairs = {(r['symbol_id'], r['interval']) for r in active_rules} | {(p['symbol_id'], p['interval']) for p in open_pos}
        feeds = {}
        for sym, iv in pairs:
            try:
                feeds[(sym, iv)] = vest_nas100.pull(iv, force=False, symbol=sym)
            except Exception:
                continue

        # 1. Update open paper positions (check live high/low/close against SL/TP)
        for p in open_pos:
            fd = feeds.get((p['symbol_id'], p['interval']))
            if not fd or not fd['bars']:
                continue
            last_b = fd['bars'][-1]
            cur_c, cur_h, cur_l = float(last_b[4]), float(last_b[2]), float(last_b[3])
            hit_reason = None
            hit_price = None
            if p['side'] == 'long':
                if cur_l <= p['sl']:
                    hit_price, hit_reason = p['sl'], '止損 (SL)'
                elif cur_h >= p['tp']:
                    hit_price, hit_reason = p['tp'], '止盈 (TP)'
            else:
                if cur_h >= p['sl']:
                    hit_price, hit_reason = p['sl'], '止損 (SL)'
                elif cur_l <= p['tp']:
                    hit_price, hit_reason = p['tp'], '止盈 (TP)'
            with self._lock:
                if hit_reason:
                    settled = self._settle_position(p['id'], hit_price, hit_reason)
                    if settled and p.get('notify'):
                        try:
                            buy_alert.notify(
                                f"Kronos 策略平倉 · {p['symbol_name']}",
                                f"{p['strategy_name']} {hit_reason} @ {hit_price:.2f}（損益 {settled['pnl']:+.2f} USD）"
                            )
                        except Exception:
                            pass
                else:
                    for live_p in self.positions:
                        if live_p['id'] == p['id']:
                            side = 1 if live_p['side'] == 'long' else -1
                            live_p['mark_price'] = cur_c
                            live_p['unrealized_pnl'] = round(live_p['notional'] * ((cur_c - live_p['entry_price']) / live_p['entry_price'] * side), 2)

        # 2. Evaluate monitored rules on newly closed bars
        for r in active_rules:
            fd = feeds.get((r['symbol_id'], r['interval']))
            if not fd:
                continue
            step = vest_nas100.INTERVALS[r['interval']]['step']
            closed_bars = [b for b in fd['bars'] if b[0] + step <= fd['received']]
            if len(closed_bars) < 65:
                continue
            last_closed_ms = closed_bars[-1][0]
            if last_closed_ms <= r.get('last_bar_ms', 0):
                continue

            df = pd.DataFrame(closed_bars, columns=['t', 'open', 'high', 'low', 'close', 'volume'])
            df['timestamps'] = pd.to_datetime(df['t'], unit='ms', utc=True).dt.tz_convert(TW).dt.tz_localize(None)
            sig_arr, ind = generate_signals(df, r['strategy_id'], r['params'])
            s_val = int(sig_arr[-1])
            with self._lock:
                for orig in self.rules:
                    if orig['id'] == r['id']:
                        orig['last_bar_ms'] = last_closed_ms
                has_open = any(p['rule_id'] == r['id'] for p in self.positions)
                if s_val != 0 and (s_val == 1 or r['allow_short']) and not has_open:
                    cur_c = float(fd['bars'][-1][4])
                    atr = float(ind['atr14'].iloc[-1])
                    if atr > 0:
                        sl_d = float(r['params']['sl_atr']) * atr
                        tp_d = float(r['params']['tp_atr']) * atr
                        sl_p = cur_c - sl_d if s_val == 1 else cur_c + sl_d
                        tp_p = cur_c + tp_d if s_val == 1 else cur_c - tp_d
                        risk_usd = self.equity * (r['risk_pct'] / 100.0)
                        notional = min(self.equity * 3.0, risk_usd / max(sl_d / cur_c, 0.0005))
                        pos = {
                            'id': uuid.uuid4().hex[:10],
                            'rule_id': r['id'],
                            'symbol_id': r['symbol_id'],
                            'symbol_name': r['symbol_name'],
                            'interval': r['interval'],
                            'strategy_id': r['strategy_id'],
                            'strategy_name': r['strategy_name'],
                            'side': 'long' if s_val == 1 else 'short',
                            'entry_price': round(cur_c, 5),
                            'mark_price': round(cur_c, 5),
                            'sl': round(sl_p, 5),
                            'tp': round(tp_p, 5),
                            'risk_usd': round(risk_usd, 2),
                            'notional': round(notional, 2),
                            'unrealized_pnl': 0.0,
                            'notify': r['notify'],
                            'entry_time': datetime.now().isoformat(timespec='seconds'),
                        }
                        self.positions.insert(0, pos)
                        if r['notify']:
                            try:
                                side_zh = '做多 ▲' if s_val == 1 else '做空 ▼'
                                buy_alert.notify(
                                    f"Kronos 策略訊號 · {r['symbol_name']} ({r['interval']})",
                                    f"{r['strategy_name']} {side_zh} @ {cur_c:.2f} | 止損 {sl_p:.2f} / 止盈 {tp_p:.2f}"
                                )
                            except Exception:
                                pass
                self._save()

        with self._lock:
            self.last_check = datetime.now().isoformat(timespec='seconds')

    def _loop(self):
        if self._stop.wait(15):
            return
        while not self._stop.is_set():
            try:
                self.check_once()
            except Exception:
                pass
            if self._stop.wait(30):
                break

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._loop, name='strategy-paper-monitor', daemon=True)
        self._thread.start()

    def status(self):
        with self._lock:
            unreal = sum(p.get('unrealized_pnl', 0.0) for p in self.positions)
            wins = sum(1 for t in self.closed if t['pnl'] > 0)
            return {
                'equity': round(self.equity, 2),
                'unrealized_pnl': round(unreal, 2),
                'total_equity': round(self.equity + unreal, 2),
                'closed_count': len(self.closed),
                'win_rate_pct': round(wins / len(self.closed) * 100.0, 1) if self.closed else None,
                'rules': list(self.rules),
                'positions': list(self.positions),
                'closed': list(self.closed[:50]),
                'last_check': self.last_check,
            }


paper_monitor = StrategyPaperMonitor()


# ==================== Flask Blueprint / Routes ====================
def install(app, ui):
    paper_monitor.start()

    @app.get('/strategy')
    def strategy_page():
        return send_file(ROOT / 'kronos_ui' / 'index.html', max_age=0, conditional=False)

    @app.get('/api/strategy/catalog')
    def strategy_catalog():
        return jsonify(strategies=[STRATEGIES[k] for k in STRATEGY_ORDER])

    @app.get('/api/strategy/radar')
    def strategy_radar():
        sym = request.args.get('symbol', vest_nas100.DEFAULT_SYMBOL)
        iv = request.args.get('interval', vest_nas100.DEFAULT_INTERVAL)
        try:
            return jsonify(_compute_radar(ui, symbol=sym, primary_interval=iv))
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'無法取得市場雷達資料：{e}'), 503

    @app.post('/api/strategy/backtest')
    def strategy_run():
        body = request.get_json(silent=True) or {}
        try:
            sid = body.get('strategy_id', 'ema_pullback')
            if sid not in STRATEGIES:
                raise ValueError(f'不支援的策略：{sid}')
            df, sym, iv, src_name, step_ms = _load_df_from_vest_or_file(
                ui,
                symbol=body.get('symbol', 'NAS100'),
                interval=body.get('interval', '5m'),
                file_path=body.get('file_path'),
                fresh=bool(body.get('fresh', False)),
            )
            if len(df) < 80:
                raise ValueError(f'行情資料只有 {len(df)} 根，至少需要 80 根。')
            t0 = time.perf_counter()
            res = run_backtest_with_oos(
                df, sid, body.get('params'),
                step_ms=step_ms,
                allow_short=bool(body.get('allow_short', True)),
                fee_bps=float(body.get('fee_bps', 4.0)),
                slippage_bps=float(body.get('slippage_bps', 1.0)),
                initial_capital=float(body.get('initial_capital', 10000.0)),
                risk_pct=float(body.get('risk_pct', 1.0)),
                max_leverage=float(body.get('max_leverage', 3.0)),
            )
            res.update({
                'strategy_id': sid,
                'strategy_name': STRATEGIES[sid]['name'],
                'symbol_id': sym,
                'interval': iv,
                'source': src_name,
                'elapsed_ms': round((time.perf_counter() - t0) * 1000, 1),
            })
            return jsonify(res)
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'策略回測失敗：{e}'), 500

    @app.post('/api/strategy/arena')
    def strategy_arena():
        body = request.get_json(silent=True) or {}
        try:
            df, sym, iv, src_name, step_ms = _load_df_from_vest_or_file(
                ui,
                symbol=body.get('symbol', 'NAS100'),
                interval=body.get('interval', '5m'),
                file_path=body.get('file_path'),
                fresh=bool(body.get('fresh', False)),
            )
            if len(df) < 80:
                raise ValueError(f'行情資料只有 {len(df)} 根，至少需要 80 根。')
            t0 = time.perf_counter()
            rows = []
            for sid in STRATEGY_ORDER:
                res = run_backtest_with_oos(
                    df, sid, None,
                    step_ms=step_ms,
                    allow_short=bool(body.get('allow_short', True)),
                    fee_bps=float(body.get('fee_bps', 4.0)),
                    slippage_bps=float(body.get('slippage_bps', 1.0)),
                    initial_capital=float(body.get('initial_capital', 10000.0)),
                    risk_pct=float(body.get('risk_pct', 1.0)),
                    max_leverage=float(body.get('max_leverage', 3.0)),
                )
                s = res['summary']
                oos_s = res['oos']['out_of_sample'] if res['oos'] else None
                rows.append({
                    'strategy_id': sid,
                    'strategy_name': STRATEGIES[sid]['name'],
                    'regime': STRATEGIES[sid]['regime'],
                    'total_return_pct': s['total_return_pct'],
                    'buy_hold_return_pct': s['buy_hold_return_pct'],
                    'total_trades': s['total_trades'],
                    'win_rate_pct': s['win_rate_pct'],
                    'profit_factor': s['profit_factor'],
                    'expectancy_r': s['expectancy_r'],
                    'max_drawdown_pct': s['max_drawdown_pct'],
                    'sharpe': s['sharpe'],
                    'oos_return_pct': oos_s['total_return_pct'] if oos_s else None,
                    'oos_trades': oos_s['total_trades'] if oos_s else 0,
                    'oos_expectancy_r': oos_s['expectancy_r'] if oos_s else None,
                })
            # Rank by expectancy_r then total_return_pct (require at least 1 trade)
            rows.sort(key=lambda r: (r['total_trades'] > 0, r['expectancy_r'], r['total_return_pct']), reverse=True)
            return jsonify({
                'symbol_id': sym,
                'interval': iv,
                'source': src_name,
                'bars': len(df),
                'elapsed_ms': round((time.perf_counter() - t0) * 1000, 1),
                'ranking': rows,
                'best': rows[0] if rows else None,
            })
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'策略競技場執行失敗：{e}'), 500

    @app.post('/api/strategy/optimize')
    def strategy_optimize():
        """Walk-forward 70/30 grid search over SL/TP ATR multiples to prevent overfitting."""
        body = request.get_json(silent=True) or {}
        try:
            sid = body.get('strategy_id', 'ema_pullback')
            if sid not in STRATEGIES:
                raise ValueError(f'不支援的策略：{sid}')
            df, sym, iv, src_name, step_ms = _load_df_from_vest_or_file(
                ui,
                symbol=body.get('symbol', 'NAS100'),
                interval=body.get('interval', '5m'),
                file_path=body.get('file_path'),
                fresh=False,
            )
            n = len(df)
            if n < 120:
                raise ValueError(f'資料只有 {n} 根，參數優化至少需要 120 根。')
            split = max(70, int(55 + (n - 55) * 0.70))
            base_params = {**STRATEGIES[sid]['defaults'], **(body.get('params') or {})}
            common = dict(
                step_ms=step_ms,
                allow_short=bool(body.get('allow_short', True)),
                fee_bps=float(body.get('fee_bps', 4.0)),
                slippage_bps=float(body.get('slippage_bps', 1.0)),
                initial_capital=float(body.get('initial_capital', 10000.0)),
                risk_pct=float(body.get('risk_pct', 1.0)),
                max_leverage=float(body.get('max_leverage', 3.0)),
            )
            t0 = time.perf_counter()
            grid = []
            for sl_m in (1.0, 1.5, 2.0, 2.5):
                for tp_m in (1.8, 2.5, 3.2, 4.0):
                    if tp_m <= sl_m * 1.05:
                        continue
                    for trail_m in (0.0, 1.8):
                        cand = {**base_params, 'sl_atr': sl_m, 'tp_atr': tp_m, 'trail_atr': trail_m}
                        ins = simulate_strategy(df, sid, cand, start_idx=55, end_idx=split, **common)['summary']
                        oos = simulate_strategy(df, sid, cand, start_idx=split, end_idx=n, **common)['summary']
                        # Robustness score rewards positive expectancy on BOTH IS and OOS
                        score = ins['expectancy_r'] * 0.4 + oos['expectancy_r'] * 0.6 - max(0.0, ins['max_drawdown_pct'] - 10.0) * 0.05
                        grid.append({
                            'params': cand,
                            'sl_atr': sl_m,
                            'tp_atr': tp_m,
                            'trail_atr': trail_m,
                            'is_trades': ins['total_trades'],
                            'is_return_pct': ins['total_return_pct'],
                            'is_expectancy_r': ins['expectancy_r'],
                            'oos_trades': oos['total_trades'],
                            'oos_return_pct': oos['total_return_pct'],
                            'oos_expectancy_r': oos['expectancy_r'],
                            'oos_mdd': oos['max_drawdown_pct'],
                            'score': round(score, 3),
                        })
            grid.sort(key=lambda x: (x['is_trades'] >= 2, x['score']), reverse=True)
            return jsonify({
                'strategy_id': sid,
                'strategy_name': STRATEGIES[sid]['name'],
                'symbol_id': sym,
                'interval': iv,
                'source': src_name,
                'tested': len(grid),
                'elapsed_ms': round((time.perf_counter() - t0) * 1000, 1),
                'top': grid[:10],
                'best': grid[0] if grid else None,
            })
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'參數優化失敗：{e}'), 500

    @app.get('/api/strategy/monitor')
    def get_strategy_monitor():
        return jsonify(paper_monitor.status())

    @app.post('/api/strategy/monitor')
    def update_strategy_monitor():
        body = request.get_json(silent=True) or {}
        action = body.get('action', 'add')
        try:
            if action == 'add':
                paper_monitor.add_rule(
                    symbol=body.get('symbol', 'NAS100'),
                    interval=body.get('interval', '5m'),
                    strategy_id=body.get('strategy_id', 'ema_pullback'),
                    allow_short=body.get('allow_short', True),
                    risk_pct=body.get('risk_pct', 1.0),
                    notify=body.get('notify', True),
                    params=body.get('params'),
                )
            elif action == 'remove':
                paper_monitor.remove_rule(body.get('rule_id'))
            elif action == 'close_position':
                paper_monitor.close_position_now(body.get('position_id'))
            elif action == 'check_now':
                paper_monitor.check_once()
            elif action == 'reset':
                paper_monitor.reset_paper(body.get('initial_equity', 10000.0))
            else:
                return jsonify(error='未知的監控操作。'), 400
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'更新策略監控失敗：{e}'), 500
        return jsonify(paper_monitor.status())
