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

    trend_hit = bool((actual_close[-1] - anchor_close) * (mean_close[-1] - anchor_close) >= 0)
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


def install(app, ui, get_active_key, set_active_key):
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
            fee_bps = max(0.0, min(100.0, float(body.get('fee_bps', 4.0))))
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
        start_anchor = len(df) - horizon * steps  # index of first entry bar's next-step start
        first_price = float(df.iloc[start_anchor - 1]['close'])

        equity = initial_capital
        peak_equity = initial_capital
        max_dd = 0.0
        trades = []
        skipped = 0
        curve = [{
            'timestamp': df.iloc[start_anchor - 1]['timestamps'].isoformat(),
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
                entry_price = float(x_df['close'].iloc[-1])
                exit_price = float(y_df['close'].iloc[-1])
                entry_time = x_ts.iloc[-1].isoformat()
                exit_time = y_ts.iloc[-1].isoformat()

                end_closes = samples[:, -1, 3]
                mean_target = float(np.mean(end_closes))
                expected_pct = (mean_target - entry_price) / entry_price * 100.0
                bull_ratio = float(np.mean(end_closes > entry_price))
                bear_ratio = float(np.mean(end_closes < entry_price))

                side = 'flat'
                consensus = max(bull_ratio, bear_ratio)
                if expected_pct >= min_expected_pct and bull_ratio >= min_consensus:
                    side = 'long'
                    consensus = bull_ratio
                elif allow_short and expected_pct <= -min_expected_pct and bear_ratio >= min_consensus:
                    side = 'short'
                    consensus = bear_ratio

                bh_equity = initial_capital * (exit_price / first_price)
                if side == 'flat':
                    skipped += 1
                    curve.append({
                        'timestamp': exit_time,
                        'equity': round(equity, 2),
                        'bh_equity': round(bh_equity, 2),
                        'drawdown_pct': round((peak_equity - equity) / peak_equity * 100.0, 2) if peak_equity else 0.0,
                    })
                    continue

                raw_ret = (exit_price - entry_price) / entry_price
                gross_pct = (raw_ret if side == 'long' else -raw_ret) * 100.0 * leverage
                fee_pct = (fee_bps / 100.0) * leverage
                net_pct = gross_pct - fee_pct
                pnl = equity * (net_pct / 100.0)
                equity = max(0.0, equity + pnl)
                peak_equity = max(peak_equity, equity)
                dd = (peak_equity - equity) / peak_equity * 100.0 if peak_equity else 0.0
                max_dd = max(max_dd, dd)

                trades.append({
                    'step': s_idx + 1,
                    'entry_time': entry_time,
                    'exit_time': exit_time,
                    'side': side,
                    'consensus_pct': round(consensus * 100.0, 1),
                    'expected_pct': round(expected_pct, 3),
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
        profit_factor = (gross_profit / gross_loss) if gross_loss > 0 else (99.9 if gross_profit > 0 else 0.0)
        total_ret_pct = (equity - initial_capital) / initial_capital * 100.0
        last_price = float(df.iloc[-1]['close'])
        bh_ret_pct = (last_price - first_price) / first_price * 100.0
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
                'profit_factor': round(profit_factor, 2),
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
            req_models = [m for m in (body.get('models') or ['kronos-mini', 'kronos-small', 'kronos-base']) if m in ui.AVAILABLE_MODELS]
            req_intervals = [vest_nas100.normalize_interval(i) for i in (body.get('intervals') or ['5m', '15m', '1h'])]
            if not req_models or not req_intervals:
                raise ValueError('請至少選擇一個模型與一個週期。')
            pred_len = max(12, min(120, int(body.get('pred_len', 48))))
            lookback = max(60, min(512, int(body.get('lookback', 300))))
            sample_count = max(1, min(5, int(body.get('sample_count', 3))))
            device = body.get('device') or ('cuda' if ui.predictor is not None and 'cuda' in str(next(ui.predictor.model.parameters()).device) else 'cpu')
        except (ValueError, TypeError) as e:
            return jsonify(error=str(e)), 400

        # Ensure CSVs exist for every requested interval first
        dfs = {}
        for iv in req_intervals:
            target = DATA / vest_nas100.filename_for(iv, sym)
            try:
                if body.get('fresh', True) or not target.is_file():
                    live_data = vest_nas100.pull(iv, force=True, symbol=sym)
                    snap = vest_nas100.snapshot(live_data)
                    target = Path(snap['file_path'])
                df, err = ui.load_data_file(str(target))
                if err or df is None or len(df) < lookback + pred_len:
                    return jsonify(error=f'{sym} {iv} 資料不足（需要至少 {lookback + pred_len} 根）。'), 400
                dfs[iv] = df
            except Exception as e:
                return jsonify(error=f'無法準備 {sym} {iv} 行情：{e}'), 503

        prev_model = get_active_key() or 'kronos-small'
        prev_device = str(next(ui.predictor.model.parameters()).device).split(':')[0] if ui.predictor is not None else device
        results = []

        try:
            for m_key in req_models:
                m_cfg = ui.AVAILABLE_MODELS[m_key]
                eff_lb = min(lookback, m_cfg['context_length'])
                # Load model only if different from currently active
                cur_dev = str(next(ui.predictor.model.parameters()).device).split(':')[0] if ui.predictor is not None else None
                if get_active_key() != m_key or cur_dev != device or ui.predictor is None:
                    try:
                        ui.tokenizer = ui.KronosTokenizer.from_pretrained(m_cfg['tokenizer_id'])
                        ui.model = ui.Kronos.from_pretrained(m_cfg['model_id'])
                        ui.predictor = ui.KronosPredictor(ui.model, ui.tokenizer, device=device, max_context=m_cfg['context_length'])
                        set_active_key(m_key)
                    except Exception as e:
                        results.append({
                            'model': m_key, 'model_name': m_cfg['name'], 'params': m_cfg['params'],
                            'interval': '-', 'error': f'本機未快取或無法載入模型：{e}',
                        })
                        continue

                for iv in req_intervals:
                    df = dfs[iv]
                    start_idx = len(df) - eff_lb - pred_len
                    metrics = _eval_window(ui.predictor, df, start_idx, eff_lb, pred_len, sample_count=sample_count)
                    results.append({
                        'model': m_key,
                        'model_name': m_cfg['name'],
                        'params': m_cfg['params'],
                        'interval': iv,
                        'interval_label': vest_nas100.INTERVALS[iv]['label'],
                        'lookback': eff_lb,
                        'pred_len': pred_len,
                        **metrics,
                    })
        finally:
            # Restore original model if it changed during benchmark
            if prev_model in ui.AVAILABLE_MODELS and (get_active_key() != prev_model):
                try:
                    m_cfg = ui.AVAILABLE_MODELS[prev_model]
                    ui.tokenizer = ui.KronosTokenizer.from_pretrained(m_cfg['tokenizer_id'])
                    ui.model = ui.Kronos.from_pretrained(m_cfg['model_id'])
                    ui.predictor = ui.KronosPredictor(ui.model, ui.tokenizer, device=prev_device, max_context=m_cfg['context_length'])
                    set_active_key(prev_model)
                except Exception:
                    pass

        valid = [r for r in results if 'error' not in r]
        valid.sort(key=lambda r: (r['mape'], -r['dir_acc']))
        failed = [r for r in results if 'error' in r]
        ranked = valid + failed

        BENCHMARKS.mkdir(parents=True, exist_ok=True)
        now_dt = datetime.now()
        report = {
            'id': f"bench_{now_dt.strftime('%Y%m%d_%H%M%S')}.json",
            'created': now_dt.isoformat(timespec='seconds'),
            'symbol_id': sym,
            'symbol_name': vest_nas100.SYMBOLS[sym]['name'],
            'device': device,
            'lookback': lookback,
            'pred_len': pred_len,
            'sample_count': sample_count,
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
            'recommended_min_rows': 2000,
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
            lookback = max(60, min(512, int(body.get('lookback', 256))))
            pred_len = max(12, min(120, int(body.get('pred_len', 48))))
        except (ValueError, TypeError) as e:
            return jsonify(error=str(e)), 400

        src_csv = DATA / vest_nas100.filename_for(iv, sym)
        if not src_csv.is_file():
            return jsonify(error=f'尚未有 {sym} {iv} 的本機歷史檔，請先同步行情。'), 400

        df, err = ui.load_data_file(str(src_csv))
        if err or df is None:
            return jsonify(error=err or '無法讀取行情檔。'), 400
        if len(df) < lookback + pred_len + 20:
            return jsonify(error=f'目前僅有 {len(df)} 根，至少需要 {lookback + pred_len + 20} 根才可建立訓練集。'), 400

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
  train_ratio: 0.85
  val_ratio: 0.15
  test_ratio: 0.0

training:
  tokenizer_epochs: {epochs_tok}
  basemodel_epochs: {epochs_base}
  batch_size: 16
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
  base_path: "{str(ft_out_dir).replace(chr(92), '/')}/"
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
setlocal
title Kronos 微調訓練 - {sym} {iv}
cd /d "%~dp0.." || exit /b 1
set PYTHONUTF8=1
set HF_HUB_OFFLINE=1
for /f "tokens=1,* delims==" %%A in (.venv\\pyvenv.cfg) do if "%%A"=="home " set "base=%%B"
if defined base set "base=%base:~1%"
if exist "%base%\\python.exe" (
  set "PYTHONPATH=%CD%\\.venv\\Lib\\site-packages;%CD%"
  "%base%\\python.exe" -s -u finetune_csv\\train_sequential.py --config "{cfg_path.name}"
) else (
  ".venv\\Scripts\\python.exe" -u finetune_csv\\train_sequential.py --config "{cfg_path.name}"
)
pause
"""
        bat_path.write_text(bat_text, encoding='utf-8')

        return jsonify({
            'ok': True,
            'symbol_id': sym,
            'interval': iv,
            'rows': len(df_out),
            'model_key': base_model,
            'exp_name': exp_name,
            'dataset_path': str(out_csv),
            'config_path': str(cfg_path),
            'launcher_path': str(bat_path),
            'offline_ready': _hf_snapshot_path(m_cfg['model_id']) is not None and _hf_snapshot_path(m_cfg['tokenizer_id']) is not None,
            'warning': '目前資料量少於建議的 2,000 根，建議先讓背景自動收集器累積數天再開始微調，效果會更穩定。' if len(df_out) < 2000 else None,
        })
