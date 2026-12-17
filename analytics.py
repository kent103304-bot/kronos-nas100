"""Analytics Lab: Strategy PnL walk-forward backtest, multi-model/timeframe benchmark,
and offline finetune_csv dataset & config generator."""
from datetime import datetime
import json
import math
import time
from pathlib import Path

import numpy as np
import pandas as pd
from flask import jsonify, request, send_file

import vest_nas100
import forecast as fc_mod

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
BENCHMARKS = ROOT / 'webui' / 'benchmarks'
FINETUNE_DIR = ROOT / 'finetune_csv'


def _hf_snapshot_path(repo_id):
    """Locate local HuggingFace Hub snapshot directory if cached offline."""
    hf_home = Path.home() / '.cache' / 'huggingface' / 'hub'
    folder = hf_home / ('models--' + repo_id.replace('/', '--')) / 'snapshots'
    if not folder.is_dir():
        return None
    snaps = sorted([p for p in folder.iterdir() if p.is_dir()], key=lambda p: p.stat().st_mtime, reverse=True)
    return str(snaps[0]) if snaps else None


def _resolve_file(body, ui):
    file_path = body.get('file_path')
    symbol = body.get('symbol')
    interval = body.get('interval')
    fresh = body.get('fresh', False)

    if interval and not file_path:
        sym = vest_nas100.normalize_symbol(symbol)
        iv = vest_nas100.normalize_interval(interval)
        target = DATA / vest_nas100.filename_for(iv, sym)
        if fresh or not target.is_file():
            live_data = vest_nas100.pull(iv, force=True, symbol=sym)
            snap = vest_nas100.snapshot(live_data)
            file_path = snap['file_path']
        else:
            file_path = str(target)
        return file_path, sym, iv

    valid_paths = {f['path'] for f in ui.load_data_files()}
    if file_path not in valid_paths:
        raise ValueError('找不到指定的行情檔案。')
    parsed = vest_nas100.parse_vest_filename(Path(file_path).name)
    return file_path, (parsed[0] if parsed else None), (parsed[1] if parsed else None)


def _eval_window(predictor, df, start_idx, lookback, pred_len, sample_count=3, temperature=1.0, top_p=0.9):
    req_cols = ['open', 'high', 'low', 'close'] + (['volume'] if 'volume' in df.columns else [])
    x_df = df.iloc[start_idx:start_idx + lookback][req_cols]
    x_ts = df.iloc[start_idx:start_idx + lookback]['timestamps'].reset_index(drop=True)
    y_df = df.iloc[start_idx + lookback:start_idx + lookback + pred_len]
    y_ts = y_df['timestamps'].reset_index(drop=True)

    t0 = time.perf_counter()
    samples = fc_mod._batched_forecast(
        predictor, x_df, x_ts, y_ts, pred_len=pred_len,
        temperature=temperature, top_p=top_p, sample_count=sample_count,
    )
    elapsed = time.perf_counter() - t0

    mean_close = np.mean(samples[:, :, 3], axis=0)
    actual_close = y_df['close'].values.astype(np.float64)
    anchor_close = float(x_df['close'].iloc[-1])

    errs = np.abs(mean_close - actual_close)
    mae = float(np.mean(errs))
    rmse = float(np.sqrt(np.mean(errs ** 2)))
    mape = float(np.mean(errs / np.maximum(np.abs(actual_close), 1e-9)) * 100.0)

    if sample_count >= 6:
        lo_band = np.percentile(samples[:, :, 3], 10, axis=0)
        hi_band = np.percentile(samples[:, :, 3], 90, axis=0)
    elif sample_count >= 2:
        lo_band = np.min(samples[:, :, 3], axis=0)
        hi_band = np.max(samples[:, :, 3], axis=0)
    else:
        lo_band = np.mean(samples[:, :, 2], axis=0)
        hi_band = np.mean(samples[:, :, 1], axis=0)
    in_band_pct = float(np.mean((actual_close >= lo_band) & (actual_close <= hi_band)) * 100.0)

    # Step directional accuracy (including anchor -> first bar)
    a_seq = np.concatenate([[anchor_close], actual_close])
    p_seq = np.concatenate([[anchor_close], mean_close])
    da = np.diff(a_seq)
    dp = np.diff(p_seq)
    dir_acc = float(np.mean((da * dp > 0) | ((da == 0) & (dp == 0))) * 100.0)

    trend_hit = bool(np.sign(actual_close[-1] - anchor_close) == np.sign(mean_close[-1] - anchor_close))
    return {
        'mae': mae,
        'mape': mape,
        'rmse': rmse,
        'dir_acc': dir_acc,
        'in_band_pct': in_band_pct,
        'trend_hit': trend_hit,
        'elapsed_sec': round(elapsed, 2),
        'from_time': y_ts.iloc[0].isoformat(),
        'to_time': y_ts.iloc[-1].isoformat(),
    }


def _eval_windows(predictor, df, lookback, pred_len, window_count, sample_count):
    """Score the same non-overlapping target bars for every model on this interval."""
    first = len(df) - lookback - window_count * pred_len
    if first < 0:
        raise ValueError(f'需要 {lookback + window_count * pred_len} 根 K 線，目前只有 {len(df)} 根。')
    windows = [
        _eval_window(predictor, df, first + i * pred_len, lookback, pred_len, sample_count)
        for i in range(window_count)
    ]
    if not all(math.isfinite(w[k]) for w in windows for k in ('mae', 'mape', 'rmse')):
        raise ValueError('評測產生無效數值，請確認行情與模型。')
    mapes = [w['mape'] for w in windows]
    # Each window contributes exactly pred_len bars. Pool squared errors before taking the root.
    return {
        **{k: float(np.mean([w[k] for w in windows])) for k in ('mae', 'mape', 'dir_acc', 'in_band_pct')},
        'rmse': math.sqrt(sum(w['rmse'] ** 2 for w in windows) / window_count),
        'mape_std': float(np.std(mapes)),
        'mape_min': min(mapes),
        'mape_max': max(mapes),
        'trend_hits': sum(w['trend_hit'] for w in windows),
        'elapsed_sec': round(sum(w['elapsed_sec'] for w in windows), 2),
        'from_time': windows[0]['from_time'],
        'to_time': windows[-1]['to_time'],
        'windows': windows,
    }


def install(app, ui, get_active_key):
    @app.get('/lab')
    def lab_page():
        return send_file(ROOT / 'kronos_ui' / 'index.html', max_age=0, conditional=False)

    @app.post('/api/strategy-backtest')
    def strategy_backtest():
        body = request.get_json(silent=True) or {}
        if not ui.MODEL_AVAILABLE or ui.predictor is None:
            return jsonify(error='模型尚未載入，請先載入模型。'), 400

        active_key = get_active_key() or 'kronos-small'
        max_ctx = ui.AVAILABLE_MODELS.get(active_key, {}).get('context_length', 512)

        try:
            file_path, sym, iv = _resolve_file(body, ui)
            lookback = max(40, min(max_ctx, int(body.get('lookback', 180))))
            horizon = max(4, min(60, int(body.get('horizon', 12))))
            steps = max(3, min(25, int(body.get('steps', 12))))
            sample_count = max(1, min(8, int(body.get('sample_count', 5))))
            min_consensus = max(0.5, min(1.0, float(body.get('min_consensus', 0.6))))
            min_expected_pct = max(0.0, min(5.0, float(body.get('min_expected_pct', 0.05))))
            fee_bps = float(body.get('fee_bps', 4.0))
            slippage_bps = float(body.get('slippage_bps', 1.0))
            if not (0 <= fee_bps <= 100 and 0 <= slippage_bps <= 100):
                return jsonify(error='來回手續費與單邊滑價各需介於 0 至 100 個基點。'), 400
            initial_capital = max(100.0, min(10_000_000.0, float(body.get('initial_capital', 10000.0))))
            leverage = max(1.0, min(10.0, float(body.get('leverage', 1.0))))
            allow_short = bool(body.get('allow_short', True))
            temperature = max(0.1, min(2.0, float(body.get('temperature', 1.0))))
            top_p = max(0.1, min(1.0, float(body.get('top_p', 0.9))))
        except (ValueError, TypeError) as e:
            return jsonify(error=str(e) if '不支援' in str(e) or '找不到' in str(e) else '策略回測參數格式錯誤。'), 400
        except Exception:
            return jsonify(error='無法取得行情資料，請稍後重試。'), 503

        df, err = ui.load_data_file(file_path)
        if err or df is None:
            return jsonify(error=err or '無法讀取行情資料。'), 400
        need_rows = lookback + horizon * steps
        if len(df) < lookback + horizon * 3:
            return jsonify(error=f'資料只有 {len(df)} 根，不足以進行模擬交易回測（至少需 {lookback + horizon * 3} 根）。'), 400
        if len(df) < need_rows:
            steps = max(3, (len(df) - lookback) // horizon)

        req_cols = ['open', 'high', 'low', 'close'] + (['volume'] if 'volume' in df.columns else [])
        start_anchor = len(df) - horizon * steps
        window = df.iloc[start_anchor - lookback:]
        if not window['timestamps'].is_monotonic_increasing or not window['timestamps'].is_unique:
            return jsonify(error='回測資料的時間必須依序遞增且不可重複。'), 400
        prices = window[['open', 'high', 'low', 'close']].to_numpy(dtype=float)
        if not np.isfinite(prices).all() or (prices <= 0).any():
            return jsonify(error='回測資料含有無效價格，請確認開高低收皆為正數。'), 400

        slip = slippage_bps / 10_000
        round_trip_fee = fee_bps / 10_000
        # Buy and hold enters once at the first tradable open, without leverage.
        bh_entry = float(df.iloc[start_anchor]['open']) * (1 + slip)

        equity = initial_capital
        peak_equity = initial_capital
        max_dd = 0.0
        trades = []
        skipped = 0
        curve = [{
            'timestamp': df.iloc[start_anchor]['timestamps'].isoformat(),
            'equity': round(equity, 2),
            'bh_equity': round(initial_capital, 2),
            'drawdown_pct': 0.0,
        }]

        t_start = time.perf_counter()
        try:
            for s_idx in range(steps):
                pred_start = start_anchor + s_idx * horizon
                x_start = pred_start - lookback
                x_df = df.iloc[x_start:pred_start][req_cols]
                x_ts = df.iloc[x_start:pred_start]['timestamps'].reset_index(drop=True)
                y_df = df.iloc[pred_start:pred_start + horizon]
                y_ts = y_df['timestamps'].reset_index(drop=True)

                samples = fc_mod._batched_forecast(
                    ui.predictor, x_df, x_ts, y_ts, pred_len=horizon,
                    temperature=temperature, top_p=top_p, sample_count=sample_count,
                )
                # An opening gap affects execution only, never the prior signal.
                signal_price = float(x_df['close'].iloc[-1])
                end_closes = samples[:, -1, 3]
                if not np.isfinite(end_closes).all():
                    return jsonify(error='模型預測含有無效價格，請重新執行回測。'), 500
                mean_target = float(np.mean(end_closes))
                expected_pct = (mean_target - signal_price) / signal_price * 100.0
                bull_ratio = float(np.mean(end_closes > signal_price))
                bear_ratio = float(np.mean(end_closes < signal_price))

                side = 'flat'
                consensus = max(bull_ratio, bear_ratio)
                if expected_pct >= min_expected_pct and bull_ratio >= min_consensus:
                    side = 'long'
                    consensus = bull_ratio
                elif allow_short and expected_pct <= -min_expected_pct and bear_ratio >= min_consensus:
                    side = 'short'
                    consensus = bear_ratio

                exit_time = y_ts.iloc[-1].isoformat()
                exit_close = float(y_df['close'].iloc[-1])
                # Value each point as a single liquidation of the original holding.
                bh_equity = initial_capital * max(0.0, exit_close * (1 - slip) / bh_entry - round_trip_fee)
                if side == 'flat' or equity == 0:
                    skipped += 1
                    curve.append({
                        'timestamp': exit_time,
                        'equity': round(equity, 2),
                        'bh_equity': round(bh_equity, 2),
                        'drawdown_pct': round((peak_equity - equity) / peak_equity * 100.0, 2) if peak_equity else 0.0,
                    })
                    continue

                direction = 1 if side == 'long' else -1
                entry_open = float(y_df['open'].iloc[0])
                entry_price = entry_open * (1 + direction * slip)
                exit_price = exit_close * (1 - direction * slip)
                gross_pct = direction * (exit_price - entry_price) / entry_price * 100.0 * leverage
                net_pct = max(-100.0, gross_pct - round_trip_fee * 100.0 * leverage)
                pnl = equity * (net_pct / 100.0)
                equity = max(0.0, equity + pnl)
                peak_equity = max(peak_equity, equity)
                dd = (peak_equity - equity) / peak_equity * 100.0 if peak_equity else 0.0
                max_dd = max(max_dd, dd)

                trades.append({
                    'step': s_idx + 1,
                    'signal_time': x_ts.iloc[-1].isoformat(),
                    'signal_price': signal_price,
                    'entry_time': y_ts.iloc[0].isoformat(),
                    'exit_time': exit_time,
                    'side': side,
                    'consensus_pct': round(consensus * 100.0, 1),
                    'expected_pct': round(expected_pct, 3),
                    'entry_open': entry_open,
                    'exit_close': exit_close,
                    'entry_price': entry_price,
                    'exit_price': exit_price,
                    'gross_pct': round(gross_pct, 3),
                    'net_pct': round(net_pct, 3),
                    'pnl': round(pnl, 2),
                    'equity': round(equity, 2),
                })
                curve.append({
                    'timestamp': exit_time,
                    'equity': round(equity, 2),
                    'bh_equity': round(bh_equity, 2),
                    'drawdown_pct': round(dd, 2),
                })
        except Exception as e:
            return jsonify(error=f'策略回測執行失敗：{e}'), 500

        elapsed = round(time.perf_counter() - t_start, 2)
        wins = [t for t in trades if t['pnl'] > 0]
        losses = [t for t in trades if t['pnl'] <= 0]
        gross_profit = sum(t['pnl'] for t in wins)
        gross_loss = abs(sum(t['pnl'] for t in losses))
        profit_factor = round(gross_profit / gross_loss, 2) if gross_loss > 0 else None
        total_ret_pct = (equity - initial_capital) / initial_capital * 100.0
        bh_ret_pct = (bh_equity - initial_capital) / initial_capital * 100.0
        rets = [t['net_pct'] for t in trades]
        sharpe_like = (float(np.mean(rets)) / float(np.std(rets)) * math.sqrt(len(rets))) if len(rets) >= 2 and np.std(rets) > 1e-9 else None

        return jsonify({
            'source': Path(file_path).name,
            'symbol_id': sym,
            'interval': iv,
            'model': active_key,
            'device': str(next(ui.predictor.model.parameters()).device),
            'elapsed_sec': elapsed,
            'params': {
                'lookback': lookback,
                'horizon': horizon,
                'steps': steps,
                'sample_count': sample_count,
                'min_consensus': min_consensus,
                'min_expected_pct': min_expected_pct,
                'fee_bps': fee_bps,
                'slippage_bps': slippage_bps,
                'initial_capital': initial_capital,
                'leverage': leverage,
                'allow_short': allow_short,
            },
            'summary': {
                'initial_capital': initial_capital,
                'final_equity': round(equity, 2),
                'total_return_pct': round(total_ret_pct, 2),
                'buy_hold_return_pct': round(bh_ret_pct, 2),
                'total_trades': len(trades),
                'win_trades': len(wins),
                'loss_trades': len(losses),
                'skipped_windows': skipped,
                'win_rate_pct': round(len(wins) / len(trades) * 100.0, 1) if trades else None,
                'profit_factor': profit_factor,
                'avg_win_pct': round(float(np.mean([t['net_pct'] for t in wins])), 3) if wins else None,
                'avg_loss_pct': round(float(np.mean([t['net_pct'] for t in losses])), 3) if losses else None,
                'max_drawdown_pct': round(max_dd, 2),
                'sharpe_like': round(sharpe_like, 2) if sharpe_like is not None else None,
            },
            'curve': curve,
            'trades': trades,
        })

    @app.post('/api/benchmark')
    def run_benchmark():
        body = request.get_json(silent=True) or {}
        if not ui.MODEL_AVAILABLE:
            return jsonify(error='模型模組不可用。'), 400

        try:
            sym = vest_nas100.normalize_symbol(body.get('symbol'))
            models = body.get('models', ['kronos-mini', 'kronos-small', 'kronos-base'])
            intervals = body.get('intervals', ['5m', '15m', '1h'])
            if not isinstance(models, list) or not isinstance(intervals, list) or not models or not intervals:
                raise ValueError('請至少選擇一個模型與一個週期。')
            if any(m not in ui.AVAILABLE_MODELS for m in models):
                raise ValueError('不支援的模型。')
            req_models = list(dict.fromkeys(models))
            req_intervals = list(dict.fromkeys(vest_nas100.normalize_interval(i) for i in intervals))
            pred_len = max(12, min(120, int(body.get('pred_len', 48))))
            lookback = max(60, min(512, int(body.get('lookback', 300))))
            sample_count = max(1, min(5, int(body.get('sample_count', 3))))
            window_count = int(body.get('window_count', 3))
            if not 2 <= window_count <= 10:
                raise ValueError('評測區間數需介於 2 至 10。')
            active_device = str(ui.predictor.device).split(':')[0] if ui.predictor is not None else 'cpu'
            device = body.get('device') or active_device
            if device not in ('cpu', 'cuda'):
                raise ValueError('不支援的運算裝置。')
        except (ValueError, TypeError, AttributeError) as e:
            return jsonify(error=str(e)), 400

        # Capture each series once. All models see identical windows for this interval.
        dfs = {}
        required = lookback + pred_len * window_count
        for iv in req_intervals:
            try:
                path, _, _ = _resolve_file({'symbol': sym, 'interval': iv, 'fresh': body.get('fresh', True)}, ui)
                df, err = ui.load_data_file(path)
                if err or df is None:
                    return jsonify(error=f'無法讀取 {sym} {iv} 行情。'), 400
                if len(df) < required:
                    return jsonify(error=f'{sym} {iv} 只有 {len(df)} 根，評測 {window_count} 段需 {required} 根。請縮短輸入或比對根數，或減少區間數。'), 400
                if not df.timestamps.is_monotonic_increasing or not df.timestamps.is_unique:
                    return jsonify(error=f'{sym} {iv} 時間需由舊到新排列，且不能重複。'), 400
                dfs[iv] = df
            except Exception as e:
                return jsonify(error=f'無法準備 {sym} {iv} 行情：{e}'), 503

        results = []
        for m_key in req_models:
            cfg = ui.AVAILABLE_MODELS[m_key]
            model_info = {'model': m_key, 'model_name': cfg['name'], 'params': cfg['params']}
            # A temporary predictor leaves the user's active model and device untouched,
            # including when another model is missing or inference fails.
            if ui.predictor is not None and get_active_key() == m_key and active_device == device:
                predictor = ui.predictor
            else:
                try:
                    predictor = ui.KronosPredictor(
                        ui.Kronos.from_pretrained(cfg['model_id']),
                        ui.KronosTokenizer.from_pretrained(cfg['tokenizer_id']),
                        device=device, max_context=cfg['context_length'],
                    )
                except Exception as e:
                    results.append({**model_info, 'interval': '-', 'error': f'本機未快取或無法載入模型：{e}'})
                    continue
            for iv, df in dfs.items():
                row = {**model_info, 'interval': iv, 'interval_label': vest_nas100.INTERVALS[iv]['label'],
                       'lookback': lookback, 'pred_len': pred_len}
                try:
                    row.update(_eval_windows(predictor, df, lookback, pred_len, window_count, sample_count))
                except Exception as e:
                    row['error'] = f'評測未完成：{e}'
                results.append(row)
            del predictor

        valid = [r for r in results if 'error' not in r]
        valid.sort(key=lambda r: (r['mape'], r['mape_std'], -r['dir_acc']))
        failed = [r for r in results if 'error' in r]
        ranked = valid + failed

        BENCHMARKS.mkdir(parents=True, exist_ok=True)
        now_dt = datetime.now()
        report = {
            'id': f"bench_{now_dt.strftime('%Y%m%d_%H%M%S_%f')}.json",
            'created': now_dt.isoformat(timespec='seconds'),
            'symbol_id': sym,
            'symbol_name': vest_nas100.SYMBOLS[sym]['name'],
            'device': device,
            'lookback': lookback,
            'pred_len': pred_len,
            'sample_count': sample_count,
            'window_count': window_count,
            'results': ranked,
            'best': valid[0] if valid else None,
        }
        (BENCHMARKS / report['id']).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        return jsonify(report)

    @app.get('/api/benchmarks')
    def list_benchmarks():
        items = []
        try:
            for f in sorted(BENCHMARKS.glob('bench_*.json'), reverse=True)[:15]:
                items.append(json.loads(f.read_text(encoding='utf-8')))
        except (OSError, ValueError):
            pass
        return jsonify(benchmarks=items)

    train_pct, val_pct, batch_size = 85, 15, 16
    default_lookback, default_pred_len = 256, 48

    def finetune_min_rows(lookback, pred_len):
        # CustomKlineDataset uses lookback + pred_len + 1 bars, and rejects
        # max_start == 0. Training drops the last partial batch, validation doesn't.
        window = lookback + pred_len + 1
        train_min = math.ceil((window + batch_size - 1) * 100 / train_pct)
        # Splitting at floor(n * train_ratio) leaves ceil(n * val_ratio) rows.
        val_min = window * 100 // val_pct + 1
        return max(train_min, val_min)

    recommended_min_rows = finetune_min_rows(default_lookback, default_pred_len)

    @app.get('/api/finetune-status')
    def finetune_status():
        cached_models = {}
        for k, cfg in ui.AVAILABLE_MODELS.items():
            cached_models[k] = {
                'name': cfg['name'],
                'params': cfg['params'],
                'model_cached': _hf_snapshot_path(cfg['model_id']) is not None,
                'tokenizer_cached': _hf_snapshot_path(cfg['tokenizer_id']) is not None,
            }
        configs = []
        cfg_dir = FINETUNE_DIR / 'configs'
        if cfg_dir.is_dir():
            for p in sorted(cfg_dir.glob('config_vest_*.yaml'), reverse=True):
                configs.append({'name': p.name, 'path': str(p), 'modified': datetime.fromtimestamp(p.stat().st_mtime).isoformat(timespec='seconds')})
        return jsonify({
            'inventory': vest_nas100.describe_inventory(),
            'models': cached_models,
            'configs': configs,
            'recommended_min_rows': recommended_min_rows,
        })

    @app.post('/api/finetune-prepare')
    def finetune_prepare():
        body = request.get_json(silent=True) or {}
        try:
            sym = vest_nas100.normalize_symbol(body.get('symbol'))
            iv = vest_nas100.normalize_interval(body.get('interval'))
            base_model = body.get('model_key', 'kronos-small')
            if base_model not in ui.AVAILABLE_MODELS:
                raise ValueError('不支援的模型。')
            epochs_tok = max(1, min(100, int(body.get('tokenizer_epochs', 15))))
            epochs_base = max(1, min(100, int(body.get('basemodel_epochs', 10))))
            lookback = max(60, min(512, int(body.get('lookback', default_lookback))))
            pred_len = max(12, min(120, int(body.get('pred_len', default_pred_len))))
        except (ValueError, TypeError) as e:
            return jsonify(error=str(e)), 400

        src_csv = DATA / vest_nas100.filename_for(iv, sym)
        if not src_csv.is_file():
            return jsonify(error=f'尚未有 {sym} {iv} 的本機歷史檔，請先同步行情。'), 400

        df, err = ui.load_data_file(str(src_csv))
        if err or df is None:
            return jsonify(error=err or '無法讀取行情檔。'), 400
        min_rows = finetune_min_rows(lookback, pred_len)
        if len(df) < min_rows:
            return jsonify(
                error=f'目前有 {len(df):,} 根，依回看 {lookback} 根、預測 {pred_len} 根，'
                      f'訓練與驗證至少需要 {min_rows:,} 根。請繼續收集行情或縮短視窗。',
                rows=len(df), min_rows=min_rows,
            ), 400

        # Ensure `amount` column exists as expected by finetune_csv
        if 'volume' not in df.columns:
            df['volume'] = 0.0
        if 'amount' not in df.columns:
            df['amount'] = df['volume'] * df[['open', 'high', 'low', 'close']].mean(axis=1)

        ft_data_dir = FINETUNE_DIR / 'data'
        ft_cfg_dir = FINETUNE_DIR / 'configs'
        ft_out_dir = FINETUNE_DIR / 'finetuned'
        ft_data_dir.mkdir(parents=True, exist_ok=True)
        ft_cfg_dir.mkdir(parents=True, exist_ok=True)
        ft_out_dir.mkdir(parents=True, exist_ok=True)

        exp_name = f'vest_{sym.lower()}_{iv}_{base_model}'
        out_csv = ft_data_dir / f'Vest_{sym}_{iv}_finetune.csv'
        df_out = df[['timestamps', 'open', 'high', 'low', 'close', 'volume', 'amount']].copy()
        df_out['timestamps'] = df_out['timestamps'].dt.strftime('%Y-%m-%d %H:%M:%S')
        df_out.to_csv(out_csv, index=False, encoding='utf-8')

        m_cfg = ui.AVAILABLE_MODELS[base_model]
        tok_path = _hf_snapshot_path(m_cfg['tokenizer_id']) or m_cfg['tokenizer_id']
        mod_path = _hf_snapshot_path(m_cfg['model_id']) or m_cfg['model_id']

        yaml_text = f"""# Auto-generated Kronos fine-tune config for {sym} ({iv})
data:
  data_path: "{str(out_csv).replace(chr(92), '/')}"
  lookback_window: {lookback}
  predict_window: {pred_len}
  max_context: {m_cfg['context_length']}
  clip: 5.0
  train_ratio: {train_pct / 100}
  val_ratio: {val_pct / 100}
  test_ratio: 0.0

training:
  tokenizer_epochs: {epochs_tok}
  basemodel_epochs: {epochs_base}
  batch_size: {batch_size}
  log_interval: 20
  num_workers: 0
  seed: 42
  tokenizer_learning_rate: 0.0002
  predictor_learning_rate: 0.00001
  adam_beta1: 0.9
  adam_beta2: 0.95
  adam_weight_decay: 0.1
  accumulation_steps: 1

model_paths:
  pretrained_tokenizer: "{str(tok_path).replace(chr(92), '/')}"
  pretrained_predictor: "{str(mod_path).replace(chr(92), '/')}"
  exp_name: "{exp_name}"
  base_path: "{str(ft_out_dir).replace(chr(92), '/')}"
  base_save_path: ""
  finetuned_tokenizer: ""
  tokenizer_save_name: "tokenizer"
  basemodel_save_name: "basemodel"

experiment:
  name: "{exp_name}"
  description: "Kronos fine-tune on Vest {sym} {iv} ({len(df_out)} bars)"
  use_comet: false
  train_tokenizer: true
  train_basemodel: true
  skip_existing: false

device:
  use_cuda: true
  device_id: 0
"""
        cfg_path = ft_cfg_dir / f'config_{exp_name}.yaml'
        cfg_path.write_text(yaml_text, encoding='utf-8')

        bat_path = FINETUNE_DIR / f'run_{exp_name}.bat'
        bat_text = f"""@echo off
chcp 65001 >nul
setlocal DisableDelayedExpansion
title Kronos 微調訓練 - {sym} {iv}
cd /d "%~dp0" || exit /b 1
set PYTHONUTF8=1
set HF_HUB_OFFLINE=1
set "PYTHONPATH=%~dp0.."
"..\\.venv\\Scripts\\python.exe" -s -u "%~dp0train_sequential.py" --config "%~dp0configs\\{cfg_path.name}" %*
set "result=%errorlevel%"
pause
exit /b %result%
"""
        bat_path.write_text(bat_text, encoding='utf-8')

        return jsonify({
            'ok': True,
            'symbol_id': sym,
            'interval': iv,
            'rows': len(df_out),
            'min_rows': min_rows,
            'model_key': base_model,
            'exp_name': exp_name,
            'dataset_path': str(out_csv),
            'config_path': str(cfg_path),
            'launcher_path': str(bat_path),
            'offline_ready': _hf_snapshot_path(m_cfg['model_id']) is not None and _hf_snapshot_path(m_cfg['tokenizer_id']) is not None,
            'warning': f'目前資料少於預設視窗需要的 {recommended_min_rows:,} 根，建議持續收集行情。' if len(df_out) < recommended_min_rows else None,
        })
