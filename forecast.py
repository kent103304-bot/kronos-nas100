"""Future market forecast engine with multi-sample confidence bands, persistence, and live verification."""
from datetime import datetime, timezone, timedelta
import json
import math
import re
from pathlib import Path

import numpy as np
import pandas as pd
from flask import jsonify, request, send_file

import vest_nas100
from model.kronos import auto_regressive_inference, calc_time_stamps

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
FORECASTS = ROOT / 'webui' / 'forecasts'
TW = timezone(timedelta(hours=8))
FORECAST_ID = re.compile(r'forecast_[0-9]{8}_[0-9]{6}(?:_[0-9]{1,6})?\.json')
OHLC = ('open', 'high', 'low', 'close')


def _finite(x):
    v = float(x)
    if not math.isfinite(v):
        raise ValueError('non-finite value')
    return v


def _median_step_ms(timestamps):
    if len(timestamps) < 2:
        return 300_000
    diffs = timestamps.diff().dropna()
    diffs = diffs[diffs > pd.Timedelta(0)]
    if diffs.empty:
        return 300_000
    return int(round(diffs.median().total_seconds() * 1000))


def _batched_forecast(predictor, df, x_timestamp, y_timestamp, pred_len, temperature=1.0, top_p=0.9, sample_count=5):
    """Run N stochastic samples in a single GPU batch and return all individual trajectories."""
    df = df.copy()
    price_cols = ['open', 'high', 'low', 'close']
    if 'volume' not in df.columns:
        df['volume'] = 0.0
        df['amount'] = 0.0
    if 'amount' not in df.columns:
        df['amount'] = df['volume'] * df[price_cols].mean(axis=1)
    if df[price_cols + ['volume', 'amount']].isnull().values.any():
        raise ValueError('輸入資料包含無效值。')

    x_time_df = calc_time_stamps(x_timestamp)
    y_time_df = calc_time_stamps(y_timestamp)

    x_raw = df[price_cols + ['volume', 'amount']].values.astype(np.float32)
    x_mean = np.mean(x_raw, axis=0)
    x_std = np.std(x_raw, axis=0)
    x_norm = np.clip((x_raw - x_mean) / (x_std + 1e-5), -predictor.clip, predictor.clip)

    n_samples = max(1, min(12, int(sample_count)))
    # Stack along batch axis and call with sample_count=1 so auto_regressive_inference
    # runs all N paths in parallel on GPU and returns each path separately!
    x_batch = np.repeat(x_norm[np.newaxis, :, :], n_samples, axis=0)
    xs_batch = np.repeat(x_time_df.values.astype(np.float32)[np.newaxis, :, :], n_samples, axis=0)
    ys_batch = np.repeat(y_time_df.values.astype(np.float32)[np.newaxis, :, :], n_samples, axis=0)

    import torch
    x_tensor = torch.from_numpy(x_batch).to(predictor.device)
    xs_tensor = torch.from_numpy(xs_batch).to(predictor.device)
    ys_tensor = torch.from_numpy(ys_batch).to(predictor.device)

    preds = auto_regressive_inference(
        predictor.tokenizer,
        predictor.model,
        x_tensor,
        xs_tensor,
        ys_tensor,
        predictor.max_context,
        pred_len,
        clip=predictor.clip,
        T=temperature,
        top_k=0,
        top_p=top_p,
        sample_count=1,
        verbose=False,
    )
    preds = preds[:, -pred_len:, :]  # [n_samples, pred_len, 6]
    preds = preds * (x_std + 1e-5) + x_mean
    return preds


def _build_forecast_rows(samples, future_timestamps):
    """Aggregate [N, pred_len, 6] samples into mean OHLC + confidence bands."""
    # Column order: 0=open, 1=high, 2=low, 3=close, 4=volume, 5=amount
    mean_arr = np.mean(samples, axis=0)
    closes = samples[:, :, 3]
    highs = samples[:, :, 1]
    lows = samples[:, :, 2]

    n_samples = samples.shape[0]
    rows = []
    for i, ts in enumerate(future_timestamps):
        o = _finite(mean_arr[i, 0])
        h = _finite(mean_arr[i, 1])
        l = _finite(mean_arr[i, 2])
        c = _finite(mean_arr[i, 3])
        v = max(0.0, _finite(mean_arr[i, 4]))
        h = max(h, o, c)
        l = min(l, o, c)

        if n_samples >= 6:
            band_low = _finite(np.percentile(closes[:, i], 10))
            band_high = _finite(np.percentile(closes[:, i], 90))
            p25 = _finite(np.percentile(closes[:, i], 25))
            p75 = _finite(np.percentile(closes[:, i], 75))
        elif n_samples >= 2:
            band_low = _finite(np.min(closes[:, i]))
            band_high = _finite(np.max(closes[:, i]))
            p25 = _finite(np.percentile(closes[:, i], 25))
            p75 = _finite(np.percentile(closes[:, i], 75))
        else:
            band_low = l
            band_high = h
            p25 = min(o, c)
            p75 = max(o, c)

        rows.append({
            'timestamp': ts.isoformat(),
            'open': o,
            'high': h,
            'low': l,
            'close': c,
            'volume': v,
            'band_low': min(band_low, c),
            'band_high': max(band_high, c),
            'p25': min(p25, c),
            'p75': max(p75, c),
            'sample_low': _finite(np.min(lows[:, i])),
            'sample_high': _finite(np.max(highs[:, i])),
        })
    return rows


def _summarize(anchor_close, rows, samples):
    final = rows[-1]
    change = final['close'] - anchor_close
    change_pct = (change / anchor_close * 100.0) if anchor_close else 0.0

    peak_row = max(rows, key=lambda r: r['high'])
    trough_row = min(rows, key=lambda r: r['low'])

    end_closes = samples[:, -1, 3]
    total_samples = int(samples.shape[0])
    bull_samples = int(np.sum(end_closes > anchor_close))
    bear_samples = int(np.sum(end_closes < anchor_close))

    # Direction signal combines mean change and sample consensus
    if change_pct >= 0.08 and bull_samples >= total_samples / 2:
        signal = 'bullish'
    elif change_pct <= -0.08 and bear_samples >= total_samples / 2:
        signal = 'bearish'
    else:
        signal = 'neutral'

    band_width_pct = ((final['band_high'] - final['band_low']) / anchor_close * 100.0) if anchor_close else 0.0
    return {
        'anchor_close': anchor_close,
        'target_close': final['close'],
        'change': change,
        'change_pct': change_pct,
        'peak_high': peak_row['high'],
        'peak_time': peak_row['timestamp'],
        'trough_low': trough_row['low'],
        'trough_time': trough_row['timestamp'],
        'final_band_low': final['band_low'],
        'final_band_high': final['band_high'],
        'band_width_pct': band_width_pct,
        'bull_samples': bull_samples,
        'bear_samples': bear_samples,
        'total_samples': total_samples,
        'signal': signal,
    }


def _load_actual_lookup(source_name, interval, refresh_live=False):
    """Build {iso_timestamp: bar_dict} from local CSV + optionally fresh live Vest bars."""
    lookup = {}
    csv_path = DATA / source_name
    if csv_path.is_file():
        try:
            df = pd.read_csv(csv_path)
            tcol = next((c for c in ('timestamps', 'timestamp', 'date') if c in df.columns), None)
            if tcol:
                ts_series = pd.to_datetime(df[tcol])
                for idx, row in df.iterrows():
                    key = ts_series.iloc[idx].isoformat()
                    lookup[key] = {
                        'timestamp': key,
                        'open': float(row['open']),
                        'high': float(row['high']),
                        'low': float(row['low']),
                        'close': float(row['close']),
                    }
        except Exception:
            pass

    if refresh_live and interval and interval in vest_nas100.INTERVALS:
        try:
            live_data = vest_nas100.pull(interval, force=True)
            step = vest_nas100.INTERVALS[interval]['step']
            # Only match CLOSED bars so verification is apples-to-apples
            closed = [b for b in live_data['bars'] if b[0] + step <= live_data['received']]
            for t_ms, o, h, l, c, _v in closed:
                key = datetime.fromtimestamp(t_ms / 1000, TW).strftime('%Y-%m-%dT%H:%M:%S')
                lookup[key] = {
                    'timestamp': key,
                    'open': float(o),
                    'high': float(h),
                    'low': float(l),
                    'close': float(c),
                }
            # Also persist merged closed bars so future lookups stay fast!
            if len(closed) >= 40:
                try:
                    vest_nas100.snapshot(live_data)
                except Exception:
                    pass
        except Exception:
            pass
    return lookup


def _verify_record(record, refresh_live=False):
    forecast_rows = record.get('forecast_data') or []
    if not forecast_rows:
        return {'status': 'pending', 'matched': 0, 'total': 0, 'actual_data': [], 'metrics': None}

    lookup = _load_actual_lookup(record.get('source', ''), record.get('interval'), refresh_live=refresh_live)
    actual_aligned = []
    matched_pairs = []
    for i, fbar in enumerate(forecast_rows):
        abar = lookup.get(fbar['timestamp'])
        actual_aligned.append(abar)
        if abar is not None:
            matched_pairs.append((i, fbar, abar))

    total = len(forecast_rows)
    matched = len(matched_pairs)
    if matched == 0:
        return {
            'status': 'pending',
            'matched': 0,
            'total': total,
            'actual_data': actual_aligned,
            'metrics': None,
        }

    errs = [abs(f['close'] - a['close']) for _, f, a in matched_pairs]
    signed = [f['close'] - a['close'] for _, f, a in matched_pairs]
    pcts = [abs(f['close'] - a['close']) / abs(a['close']) * 100.0 for _, f, a in matched_pairs if a['close']]
    in_band = sum(1 for _, f, a in matched_pairs if f['band_low'] <= a['close'] <= f['band_high'])

    # Step-by-step directional accuracy on consecutive matched bars (including anchor -> bar 0)
    anchor_close = record.get('anchor', {}).get('close')
    hits = 0
    steps = 0
    for idx_in_list, (bar_idx, fbar, abar) in enumerate(matched_pairs):
        if bar_idx == 0 and anchor_close is not None:
            da = abar['close'] - anchor_close
            dp = fbar['close'] - anchor_close
            steps += 1
            if (da > 0 and dp > 0) or (da < 0 and dp < 0) or (da == 0 and dp == 0):
                hits += 1
        elif idx_in_list > 0:
            prev_idx, prev_f, prev_a = matched_pairs[idx_in_list - 1]
            if prev_idx == bar_idx - 1:
                da = abar['close'] - prev_a['close']
                dp = fbar['close'] - prev_f['close']
                steps += 1
                if (da > 0 and dp > 0) or (da < 0 and dp < 0) or (da == 0 and dp == 0):
                    hits += 1

    # Cumulative trend hit from anchor to latest verified bar
    last_idx, last_f, last_a = matched_pairs[-1]
    trend_hit = None
    realized_pct = None
    predicted_so_far_pct = None
    if anchor_close:
        act_move = last_a['close'] - anchor_close
        pred_move = last_f['close'] - anchor_close
        trend_hit = (act_move >= 0 and pred_move >= 0) or (act_move < 0 and pred_move < 0)
        realized_pct = act_move / anchor_close * 100.0
        predicted_so_far_pct = pred_move / anchor_close * 100.0

    metrics = {
        'mae': math.fsum(errs) / matched,
        'mape': (math.fsum(pcts) / len(pcts)) if pcts else None,
        'max_err': max(errs),
        'bias': math.fsum(signed) / matched,
        'in_band_pct': in_band / matched * 100.0,
        'in_band_count': in_band,
        'dir_acc': (hits / steps * 100.0) if steps else None,
        'dir_hits': hits,
        'dir_steps': steps,
        'trend_hit': trend_hit,
        'realized_pct': realized_pct,
        'predicted_so_far_pct': predicted_so_far_pct,
        'verified_until': last_a['timestamp'],
    }
    status = 'complete' if matched >= total else 'partial'
    return {
        'status': status,
        'matched': matched,
        'total': total,
        'actual_data': actual_aligned,
        'metrics': metrics,
    }


def _read_forecast_file(name):
    if not FORECAST_ID.fullmatch(name):
        return None
    path = FORECASTS / name
    try:
        if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_size > 6_000_000:
            return None
        return json.loads(path.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError, TypeError):
        return None


def install(app, ui, get_active_key):
    @app.get('/forecast')
    def forecast_page():
        return send_file(ROOT / 'kronos_ui' / 'index.html', max_age=0, conditional=False)

    @app.post('/api/forecast')
    def run_forecast():
        body = request.get_json(silent=True) or {}
        if not ui.MODEL_AVAILABLE or ui.predictor is None:
            return jsonify(error='模型尚未載入，請先載入模型。'), 400

        active_key = get_active_key() or 'kronos-small'
        max_ctx = ui.AVAILABLE_MODELS.get(active_key, {}).get('context_length', 512)

        try:
            lookback = int(body.get('lookback', 380))
            pred_len = int(body.get('pred_len', 60))
            temperature = float(body.get('temperature', 1.0))
            top_p = float(body.get('top_p', 0.9))
            sample_count = int(body.get('sample_count', 5))
        except (TypeError, ValueError):
            return jsonify(error='預測參數格式錯誤。'), 400

        if not (20 <= lookback <= max_ctx):
            return jsonify(error=f'目前模型輸入根數需介於 20 至 {max_ctx} 之間。'), 400
        if not (6 <= pred_len <= min(240, max_ctx)):
            return jsonify(error=f'未來預測根數需介於 6 至 {min(240, max_ctx)} 之間。'), 400
        if not (0.1 <= temperature <= 2.0) or not (0.1 <= top_p <= 1.0):
            return jsonify(error='取樣溫度與 Top-p 超出有效範圍。'), 400
        if not (1 <= sample_count <= 10):
            return jsonify(error='取樣路徑數需介於 1 至 10 之間。'), 400

        file_path = body.get('file_path')
        interval = body.get('interval')
        fresh = body.get('fresh', True)

        if interval:
            try:
                interval = vest_nas100.normalize_interval(interval)
            except ValueError as e:
                return jsonify(error=str(e)), 400
            if fresh:
                try:
                    live_data = vest_nas100.pull(interval, force=True)
                    snap = vest_nas100.snapshot(live_data)
                    file_path = snap['file_path']
                except Exception:
                    return jsonify(error='無法取得最新 Vest 已收盤行情，請稍後再試。'), 503
            else:
                file_path = str(DATA / vest_nas100.filename_for(interval))
        else:
            valid_paths = {f['path'] for f in ui.load_data_files()}
            if file_path not in valid_paths:
                return jsonify(error='找不到指定的行情檔案。'), 400
            interval = vest_nas100.interval_from_filename(Path(file_path).name)

        df, err = ui.load_data_file(file_path)
        if err or df is None:
            return jsonify(error=err or '無法讀取行情資料。'), 400
        if not df['timestamps'].is_monotonic_increasing or not df['timestamps'].is_unique:
            return jsonify(error='時間欄位需由舊到新排列且不能重複。'), 400
        if len(df) < lookback:
            return jsonify(error=f'有效行情只有 {len(df)} 根，不足所需的 {lookback} 根輸入。'), 400

        # Take the LATEST `lookback` closed bars as model input -> predict the FUTURE `pred_len` bars!
        input_df = df.iloc[-lookback:].copy()
        req_cols = ['open', 'high', 'low', 'close'] + (['volume'] if 'volume' in input_df.columns else [])
        x_df = input_df[req_cols]
        x_ts = input_df['timestamps'].reset_index(drop=True)

        step_ms = vest_nas100.INTERVALS[interval]['step'] if interval else _median_step_ms(df['timestamps'])
        step_td = pd.Timedelta(milliseconds=step_ms)
        last_ts = x_ts.iloc[-1]
        future_ts = pd.Series(pd.date_range(start=last_ts + step_td, periods=pred_len, freq=step_td), name='timestamps')

        try:
            samples = _batched_forecast(
                ui.predictor,
                x_df,
                x_ts,
                future_ts,
                pred_len=pred_len,
                temperature=temperature,
                top_p=top_p,
                sample_count=sample_count,
            )
        except Exception as e:
            return jsonify(error=f'未來預測推論失敗：{e}'), 500

        forecast_rows = _build_forecast_rows(samples, future_ts)
        history_rows = [
            {
                'timestamp': row['timestamps'].isoformat(),
                'open': float(row['open']),
                'high': float(row['high']),
                'low': float(row['low']),
                'close': float(row['close']),
            }
            for _, row in input_df.iterrows()
        ]
        anchor = history_rows[-1]
        summary = _summarize(anchor['close'], forecast_rows, samples)

        FORECASTS.mkdir(parents=True, exist_ok=True)
        now_dt = datetime.now()
        run_id = f"forecast_{now_dt.strftime('%Y%m%d_%H%M%S')}.json"
        save_path = FORECASTS / run_id
        idx_suffix = 1
        while save_path.exists():
            run_id = f"forecast_{now_dt.strftime('%Y%m%d_%H%M%S')}_{idx_suffix}.json"
            save_path = FORECASTS / run_id
            idx_suffix += 1

        device_str = str(next(ui.predictor.model.parameters()).device)
        record = {
            'id': run_id,
            'created': now_dt.isoformat(timespec='seconds'),
            'source': Path(file_path).name,
            'interval': interval,
            'step_ms': step_ms,
            'model': active_key,
            'device': device_str,
            'params': {
                'lookback': lookback,
                'pred_len': pred_len,
                'temperature': temperature,
                'top_p': top_p,
                'sample_count': sample_count,
            },
            'anchor': anchor,
            'summary': summary,
            'from_time': forecast_rows[0]['timestamp'],
            'to_time': forecast_rows[-1]['timestamp'],
            'history_data': history_rows,
            'forecast_data': forecast_rows,
        }
        save_path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding='utf-8')
        record['verification'] = _verify_record(record, refresh_live=False)
        return jsonify(record)

    @app.get('/api/forecasts')
    def list_forecasts():
        items = []
        try:
            files = sorted(FORECASTS.glob('forecast_*.json'), reverse=True)
        except OSError:
            files = []
        for f in files:
            rec = _read_forecast_file(f.name)
            if not rec:
                continue
            ver = _verify_record(rec, refresh_live=False)
            items.append({
                'id': rec['id'],
                'created': rec['created'],
                'source': rec['source'],
                'interval': rec.get('interval'),
                'model': rec.get('model'),
                'device': rec.get('device'),
                'lookback': rec.get('params', {}).get('lookback'),
                'pred_len': rec.get('params', {}).get('pred_len'),
                'sample_count': rec.get('params', {}).get('sample_count'),
                'from_time': rec.get('from_time'),
                'to_time': rec.get('to_time'),
                'summary': rec.get('summary'),
                'verified_matched': ver['matched'],
                'verified_total': ver['total'],
                'verified_status': ver['status'],
                'verified_mae': ver['metrics']['mae'] if ver['metrics'] else None,
                'verified_in_band': ver['metrics']['in_band_pct'] if ver['metrics'] else None,
            })
            if len(items) == 50:
                break
        items.sort(key=lambda r: r['created'], reverse=True)
        return jsonify(forecasts=items)

    @app.get('/api/forecasts/<forecast_id>')
    def get_forecast(forecast_id):
        rec = _read_forecast_file(forecast_id)
        if rec is None:
            return jsonify(error='找不到指定的行情預測紀錄。'), 404
        refresh_live = request.args.get('verify') in ('1', 'true')
        rec['verification'] = _verify_record(rec, refresh_live=refresh_live)
        return jsonify(rec)
