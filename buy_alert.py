"""Windows notifications, and the NAS100 monitor that runs Kronos on closed 5-minute bars."""
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import subprocess
import threading
import time
from xml.sax.saxutils import escape

import forecast
import vest_nas100


STATE = Path(__file__).resolve().parent / 'webui' / 'buy_alert.json'
RECORDS = Path(__file__).resolve().parent / 'webui' / 'buy_alert_forecasts.jsonl'
STEP = timedelta(minutes=5)
PRED_LEN = 60
KEY = ('kronos-small', 'NAS100', '5m', forecast.DEFAULT_LOOKBACK)

lock = threading.Lock()

# Reuses the app id Windows already has for PowerShell, so nothing needs to be registered.
TOAST = r"""
$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($env:KRONOS_TOAST)
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app)
$null = [Windows.UI.Notifications.NotificationSetting, Windows.UI.Notifications, ContentType = WindowsRuntime]
# Windows has no setting for an app until its first notification, and reading it then fails.
try { $setting = [Windows.UI.Notifications.ToastNotifier].GetProperty('Setting').GetValue($notifier) } catch { $setting = '' }
if ("$setting" -like 'Disabled*') { exit 3 }
$notifier.Show((New-Object Windows.UI.Notifications.ToastNotification $xml))
Start-Sleep -Milliseconds 300
"""


def notify(title, message):
    """Show a Windows notification. Raises RuntimeError when it could not be shown."""
    lines = ''.join(f'<text>{escape(line)}</text>' for line in (title, message))
    xml = f'<toast duration="long"><visual><binding template="ToastGeneric">{lines}</binding></visual></toast>'
    try:
        done = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', TOAST],
                              env=dict(os.environ, KRONOS_TOAST=xml), creationflags=subprocess.CREATE_NO_WINDOW,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError('無法啟動 Windows 通知。') from error
    if done.returncode == 3:
        raise RuntimeError('Windows 已關閉通知，請到「設定 → 系統 → 通知」開啟，並允許 Windows PowerShell。')
    if done.returncode:
        raise RuntimeError('Windows 通知傳送失敗。')


def write_json(path, value):
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(path)


def load_state():
    try:
        return json.loads(STATE.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {}


def update_state(**changes):
    with lock:
        state = {**load_state(), **changes}
        write_json(STATE, state)
    return state


def load_records():
    """Records made with the current model and input length; older settings stay in the file unused."""
    try:
        records = [json.loads(line) for line in RECORDS.read_text(encoding='utf-8').splitlines() if line.strip()]
    except OSError:
        return []
    return [rec for rec in records if forecast._track_key(rec) == KEY]


def track_record(records):
    return forecast._track_record(KEY, [(rec, forecast._verify_record(rec)) for rec in records])


def compact(record):
    """Keep only what later verification needs."""
    rows = [{k: row[k] for k in ('timestamp', 'close', 'band_low', 'band_high')} for row in record['forecast_data']]
    kept = {k: record[k] for k in ('created', 'source', 'symbol_id', 'interval', 'model')}
    return {**kept, 'params': {'lookback': record['params']['lookback']}, 'anchor': {k: record['anchor'][k] for k in ('timestamp', 'close')}, 'forecast_data': rows}


def current_bar():
    now = datetime.now(vest_nas100.TW).replace(tzinfo=None)
    return now.replace(minute=now.minute // 5 * 5, second=0, microsecond=0) - STEP


def alert_message(record, track):
    summary = record['summary']
    if not (track['signal_reliable'] and summary['signal'] == 'bullish'
            and summary['total_samples'] == 5 and summary['bull_samples'] >= 4):
        return None
    close_time = datetime.fromisoformat(record['anchor']['timestamp']) + STEP
    return (f"{close_time:%m/%d %H:%M} 收盤 {summary['anchor_close']:,.2f}，"
            f"5 小時預估 {summary['target_close']:,.2f}（{summary['change_pct']:+.2f}%）。"
            f"看漲 {summary['bull_samples']}/5，過去方向命中 {track['trend_hits']}/{track['count']}。僅供參考，不是投資建議。")


def check(client, url, device):
    state = load_state()
    bar = current_bar()
    if not state.get('enabled', True) or state.get('bar') == bar.isoformat():
        return
    records = load_records()
    # Until the model has proved itself only the next non-overlapping window is worth forecasting.
    due = not records or bar.isoformat() >= records[-1]['forecast_data'][-1]['timestamp']
    data = vest_nas100.pull('5m', force=True, symbol='NAS100')
    closed = [row for row in data['bars'] if row[0] + data['step_ms'] <= data['received']]
    if not closed or closed[-1][0] != int(bar.replace(tzinfo=vest_nas100.TW).timestamp() * 1000):
        return
    vest_nas100.snapshot(data)
    track = track_record(records)
    message = None
    if due or track['signal_reliable']:
        response = client.post('/api/forecast', base_url=url, json={
            'symbol': 'NAS100', 'interval': '5m', 'fresh': False, 'save': False,
            'expected_model': KEY[0], 'expected_device': device,
            'lookback': KEY[3], 'pred_len': PRED_LEN, 'sample_count': 5,
        })
        record = response.get_json()
        if response.status_code != 200:
            raise RuntimeError(record['error'])
        if record['anchor']['timestamp'] != bar.isoformat() or current_bar() != bar:
            return
        if due:
            with RECORDS.open('a', encoding='utf-8') as f:
                f.write(json.dumps(compact(record), ensure_ascii=False) + '\n')
        message = alert_message(record, track)
    changes = dict(bar=bar.isoformat(), track=track, message=message, error=None)
    if message:
        changes['last_alert'] = message
    update_state(**changes)
    if message and not state.get('message'):
        notify('Kronos NAS100 偏多訊號', message)


def status():
    state = load_state()
    return {'enabled': state.get('enabled', True), 'track': track_record(load_records()),
            'last_bar': state.get('bar'), 'last_alert': state.get('last_alert'), 'error': state.get('error')}


def monitor(app, url, device):
    while True:
        try:
            check(app.test_client(), url, device)
        except Exception as error:
            print(f'NAS100 監控稍後重試：{error}', flush=True)
            try:
                update_state(error=str(error))
            except OSError:
                pass
        time.sleep(20)
