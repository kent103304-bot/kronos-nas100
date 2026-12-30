"""Local-only entry point for the Kronos Web UI. Run from project root."""
import os
import sys
import json
import webbrowser
import urllib.request
from pathlib import Path

os.environ['HF_HUB_OFFLINE'] = '1'
ROOT = Path(__file__).resolve().parent
DASHBOARD_VERSION = 15
PORT = 7070
URL = f'http://127.0.0.1:{PORT}'

if __name__ == '__main__':
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(URL + '/api/model-status', timeout=2) as r:
            status = json.load(r)
            if status.get('local_kronos'):
                if status.get('dashboard') != DASHBOARD_VERSION:
                    sys.exit('舊版 Kronos 仍在執行，請關閉舊版服務視窗後重新啟動。')
                if '--no-browser' not in sys.argv:
                    webbrowser.open(URL + '/nas100')
                sys.exit(0)
    except (OSError, ValueError):
        pass

from webui import app as ui
from flask import request, abort, send_file, send_from_directory, g, jsonify, redirect
from threading import Lock
import torch
import vest_nas100
import run_history
import forecast
import analytics
import alerts
import buy_alert
import strategy_engine
import paper_trader

model_lock = Lock()
app = ui.app
active_key = None
default_device = 'cuda' if torch.cuda.is_available() else 'cpu'


def _get_active_key():
    return active_key


vest_nas100.install(app)
run_history.install(app)
forecast.install(app, ui, _get_active_key)
analytics.install(app, ui, _get_active_key)
alerts.install(app)
strategy_engine.install(app, ui)
paper_trader.install(app)
app.view_functions['forecast_page'] = lambda: redirect('/strategy')

UI = ROOT / 'kronos_ui'
SIM_UI = ROOT / 'kronos_sim'


def dashboard():
    return send_file(UI / 'index.html', max_age=0, conditional=False)


app.view_functions['index'] = dashboard


@app.get('/paper')
def paper_page():
    return dashboard()


@app.get('/sim')
def sim_page():
    return send_file(SIM_UI / 'sim.html', max_age=0, conditional=False)


@app.get('/sim-assets/<name>')
def sim_asset(name):
    if name not in ('sim.css', 'sim.js', 'sim_engine.js', 'lightweight-charts.standalone.production.js'):
        abort(404)
    return send_from_directory(SIM_UI, name, max_age=0)


@app.get('/desk/<name>')
def desk_asset(name):
    if name not in ('app.js', 'chart.js', 'live.js', 'draw.js', 'lab.js', 'alerts.js', 'strategy.js', 'paper.js', 'style.css'):
        abort(404)
    return send_from_directory(UI, name, max_age=0)


def version(path):
    st = Path(path).stat()
    return f'{st.st_mtime_ns}-{st.st_size}'


def _median_step_ms(timestamps):
    if len(timestamps) < 2:
        return 300_000
    diffs = timestamps.diff().dropna()
    diffs = diffs[diffs > diffs.iloc[0] * 0]
    if diffs.empty:
        return 300_000
    return int(round(diffs.median().total_seconds() * 1000))


LOCKED_PATHS = (
    '/api/load-model',
    '/api/predict',
    '/api/forecast',
    '/api/strategy-backtest',
    '/api/benchmark',
    '/api/model-status',
    '/api/vest-snapshot',
    '/api/load-data',
)


@app.before_request
def check_local():
    if request.host not in (f'127.0.0.1:{PORT}', f'localhost:{PORT}'):
        abort(403)
    if request.headers.get('Origin', request.host_url.rstrip('/')) != request.host_url.rstrip('/'):
        abort(403)
    body = None
    if request.method == 'POST':
        body = request.get_json(silent=True)
        if body is None:
            abort(400)
        if request.path in ('/api/load-data', '/api/predict'):
            if body.get('file_path') not in {f['path'] for f in ui.load_data_files()}:
                abort(400)
        if request.path == '/api/load-model' and body.get('device', 'cpu') not in ('cuda', 'cpu'):
            abort(400)

    if request.path in LOCKED_PATHS:
        model_lock.acquire()
        g.owns_model_lock = True
        if request.path in ('/api/forecast', '/api/strategy-backtest') and request.method == 'POST':
            if body.get('expected_model') and (
                body['expected_model'] != active_key
                or ui.predictor is None
                or str(next(ui.predictor.model.parameters()).device).split(':')[0] != body.get('expected_device')
            ):
                return jsonify(error='模型已在其他分頁切換，請再試一次。'), 409
        if request.path == '/api/predict' and request.method == 'POST':
            if body.get('version') and version(body['file_path']) != body['version']:
                return jsonify(error='行情檔案已更新，請重新執行回測。'), 409
            if body.get('expected_model') and (
                body['expected_model'] != active_key
                or ui.predictor is None
                or str(next(ui.predictor.model.parameters()).device).split(':')[0] != body.get('expected_device')
            ):
                return jsonify(error='模型已在其他分頁切換，請再試一次。'), 409
            try:
                lookback = int(body.get('lookback', 380))
                pred_len = int(body.get('pred_len', 120))
            except (TypeError, ValueError):
                return jsonify(error='輸入與預測根數必須為整數。'), 400
            max_ctx = ui.AVAILABLE_MODELS.get(active_key or 'kronos-small', {}).get('context_length', 512)
            if not (20 <= lookback <= max_ctx):
                return jsonify(error=f'目前模型輸入根數需介於 20 至 {max_ctx} 之間。'), 400
            if not (10 <= pred_len <= min(360, max_ctx)):
                return jsonify(error=f'預測根數需介於 10 至 {min(360, max_ctx)} 之間。'), 400


@app.teardown_request
def release_model_lock(error):
    if g.pop('owns_model_lock', False):
        model_lock.release()


# Preserve observed timestamps across market breaks in exported JSON, response and chart.
save = ui.save_prediction_results


def save_aligned(**kwargs):
    for p, a in zip(kwargs['prediction_results'], kwargs['actual_data']):
        p['timestamp'] = a['timestamp']
    kwargs['prediction_params']['model'] = active_key
    kwargs['prediction_params']['device'] = str(next(ui.predictor.model.parameters()).device)
    parsed = vest_nas100.parse_vest_filename(Path(kwargs['file_path']).name)
    if parsed:
        kwargs['prediction_params']['symbol_id'] = parsed[0]
        kwargs['prediction_params']['interval'] = parsed[1]
    g.saved_path = save(**kwargs)
    return g.saved_path


ui.save_prediction_results = save_aligned


@app.after_request
def local_response(response):
    global active_key
    if response.status_code != 200 or request.method == 'OPTIONS':
        return response
    if request.path == '/api/vest-bars':
        d = response.get_json(silent=True)
        if d and d.get('bars'):
            try:
                paper_trader.paper_account.on_live_bars(d)
            except Exception:
                pass
    elif request.path == '/api/load-model':
        active_key = (request.get_json(silent=True) or {}).get('model_key', 'kronos-small')
    elif request.path == '/api/model-status':
        d = response.get_json()
        models_meta = {
            k: {'name': v['name'], 'context_length': v['context_length'], 'params': v['params']}
            for k, v in ui.AVAILABLE_MODELS.items()
        }
        d.update(
            local_kronos=True,
            model_key=active_key,
            language='zh-TW',
            gpu=torch.cuda.is_available(),
            dashboard=DASHBOARD_VERSION,
            models=models_meta,
            symbols=[{'id': k, **vest_nas100.SYMBOLS[k]} for k in vest_nas100.SYMBOL_ORDER],
        )
        if d.get('loaded') and active_key in ui.AVAILABLE_MODELS:
            d['current_model']['name'] = ui.AVAILABLE_MODELS[active_key]['name']
            d['current_model']['context_length'] = ui.AVAILABLE_MODELS[active_key]['context_length']
        response.set_data(app.json.dumps(d))
    elif request.path == '/api/load-data':
        d = response.get_json()
        file_path = request.json['file_path']
        df, _ = ui.load_data_file(file_path)
        d['version'] = version(file_path)
        if not df.timestamps.is_monotonic_increasing or not df.timestamps.is_unique:
            return jsonify(error='時間欄位需由舊到新排列，且不能重複。'), 400
        d['data_info']['times'] = [t.isoformat() for t in df.timestamps]
        d['data_info']['step_ms'] = _median_step_ms(df.timestamps)
        parsed = vest_nas100.parse_vest_filename(Path(file_path).name)
        if parsed:
            d['data_info']['symbol_id'] = parsed[0]
            d['data_info']['interval'] = parsed[1]
        response.set_data(app.json.dumps(d))
    elif request.path == '/api/predict':
        d = response.get_json()
        d['run_id'] = Path(g.saved_path).name if g.get('saved_path') else None
        d['model_key'] = active_key
        if d.get('has_comparison'):
            chart = json.loads(d['chart'])
            try:
                run_history.archive_chart(d['run_id'], chart['data'][0], d['actual_data'])
            except (OSError, TypeError, ValueError, KeyError, IndexError) as e:
                app.logger.warning('Unable to save input bars: %s', e)
                d['archive_warning'] = True
            times = [a['timestamp'] for a in d['actual_data']]
            for trace in chart['data'][1:]:
                trace['x'] = times
            chart['layout']['xaxis'].update(type='category', range=[-1, len(chart['data'][0]['x']) + len(times)], nticks=10)
            d['chart'] = json.dumps(chart)
            response.set_data(app.json.dumps(d))
    return response


if __name__ == '__main__':
    from werkzeug.serving import make_server
    server = make_server('127.0.0.1', PORT, app, threaded=True)
    with app.test_client() as c:
        r = c.post('/api/load-model', base_url=URL, json={'model_key': 'kronos-small', 'device': default_device})
        if not r.json.get('success'):
            raise RuntimeError(r.json)
        print('模型已載入　Kronos-small / ' + default_device, flush=True)
    print(URL, '按 Ctrl+C 可停止服務。', flush=True)
    if '--no-browser' not in sys.argv:
        webbrowser.open(URL + '/nas100')
    if '--no-alerts' not in sys.argv:
        from threading import Thread
        Thread(target=buy_alert.monitor, args=(app, URL, default_device), daemon=True).start()
        Thread(target=alerts.watch, daemon=True).start()
        print('提醒監控已啟動，關閉此視窗就不會再通知。', flush=True)
    server.serve_forever()
