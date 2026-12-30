import {compare, forecastPlot} from './chart.js'
import {makeLive} from './live.js'
import {createLab} from './lab.js'
import {createAlerts} from './alerts.js'
import {createStrategy} from './strategy.js'

const $ = id => document.getElementById(id)
const q = sel => Array.from(document.querySelectorAll(sel))

const icons = {
    candle: 'M5 3v5m0 7v6M3 8h4v7H3zM12 2v3m0 8v5M10 5h4v8h-4zM19 7v4m0 7v4m-2-11h4v7h-4z',
    chart: 'M3 3v17h18 M6 15l4-5 4 2 6-8 M16 4h4v4',
    spark: 'M12 3l2.2 5.8L20 11l-5.8 2.2L12 19l-2.2-5.8L4 11l5.8-2.2zM19 3v4M17 5h4M5 17v3M3.5 18.5h3',
    lab: 'M9 3h6M10 3v5.2L4.6 18.4A1.8 1.8 0 0 0 6.2 21h11.6a1.8 1.8 0 0 0 1.6-2.6L14 8.2V3M7.5 15h9',
    shield: 'M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6l8-3zM9 12l2 2 4-4',
    line: 'M2 17l6-7 5 4 9-10',
    down: 'm6 9 6 6 6-6', right: 'm9 6 6 6-6 6', left: 'm15 6-6 6 6 6',
    bell: 'M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4',
    clock: 'M3 4v6h6M3 10a9 9 0 1 1 2.2 8 M12 7v5l3 2',
    calendar: 'M7 3v3M17 3v3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
    help: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0M9 9a3 3 0 1 1 5 2.4Q12 12.5 12 14m0 3v.1',
    sliders: 'M3 6h4m4 0h10M3 18h10m4 0h4M3 12h12m4 0h2 M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0m8 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0m-2 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
    play: 'M6 4 20 12 6 20Z',
    expand: 'M4 9V4h5M15 4h5v5m0 6v5h-5M9 20H4v-5',
    close: 'm5 5 14 14M5 19 19 5',
    download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
    info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 11v6m0-10v.3',
    focus: 'M3 10V5a2 2 0 0 1 2-2h5m4 0h5a2 2 0 0 1 2 2v5M3 14v5a2 2 0 0 0 2 2h5m4 0h5a2 2 0 0 0 2-2v-5M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
    sort: 'M7 20V4L3 8M17 4v16l4-4',
    refresh: 'M3 11a9 9 0 0 1 16-5l2 3m0-6v6h-6M21 13a9 9 0 0 1-16 5l-2-3m0 6v-6h6',
    bars: 'M4 20V10m5 10V4m6 16V9m5 11v-6',
    latest: 'M19 5v14M5 12h10M10 7l5 5-5 5',
    arrow: 'M6 18 18 6M7 6h11v11',
    file: 'M4 3h10l6 6v12H4zM14 3v6h6M8 13h8m-8 4h6',
    check: 'm4 12 5 5L20 6'
}
const svg = name => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + icons[name] + '" ' + (name === 'play' ? 'style="fill:currentColor"' : '') + '/></svg>'
q('[data-i]').forEach(el => { el.innerHTML = svg(el.dataset.i) })

const DEFAULT_SYMBOLS = [
    {id: 'NAS100', api: 'NDX-USD-PERP',  name: 'NAS100',  cat: '指數永續', decimals: 2, unit: '點'},
    {id: 'SPX500', api: 'SPX-USD-PERP',  name: 'SPX500',  cat: '指數永續', decimals: 2, unit: '點'},
    {id: 'BTC',    api: 'BTC-PERP',      name: 'BTC',     cat: '加密永續', decimals: 2, unit: 'USD'},
    {id: 'ETH',    api: 'ETH-PERP',      name: 'ETH',     cat: '加密永續', decimals: 2, unit: 'USD'},
    {id: 'SOL',    api: 'SOL-PERP',      name: 'SOL',     cat: '加密永續', decimals: 3, unit: 'USD'},
    {id: 'NVDA',   api: 'NVDA-USD-PERP', name: 'NVDA',    cat: '美股永續', decimals: 2, unit: 'USD'},
    {id: 'TSLA',   api: 'TSLA-USD-PERP', name: 'TSLA',    cat: '美股永續', decimals: 2, unit: 'USD'},
    {id: 'AAPL',   api: 'AAPL-USD-PERP', name: 'AAPL',    cat: '美股永續', decimals: 2, unit: 'USD'},
    {id: 'EURUSD', api: 'EUR-USD-PERP',  name: 'EUR/USD', cat: '外匯永續', decimals: 5, unit: ''},
]
let SYMBOLS = DEFAULT_SYMBOLS
let SYM_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]))

const INTERVALS = [
    {id: '1m',  label: '1 分鐘',  step: 60_000,     spans: [[60, '1 小時'], [120, '2 小時'], [240, '4 小時'], [501, '全部']], refresh: 10000},
    {id: '5m',  label: '5 分鐘',  step: 300_000,    spans: [[72, '6 小時'], [144, '12 小時'], [288, '24 小時'], [501, '全部']], refresh: 15000},
    {id: '15m', label: '15 分鐘', step: 900_000,    spans: [[48, '12 小時'], [96, '24 小時'], [288, '3 天'], [501, '全部']], refresh: 15000},
    {id: '30m', label: '30 分鐘', step: 1_800_000,  spans: [[48, '1 天'], [144, '3 天'], [336, '7 天'], [501, '全部']], refresh: 20000},
    {id: '1h',  label: '1 小時',  step: 3_600_000,  spans: [[48, '2 天'], [120, '5 天'], [240, '10 天'], [501, '全部']], refresh: 30000},
    {id: '4h',  label: '4 小時',  step: 14_400_000, spans: [[42, '7 天'], [90, '15 天'], [180, '30 天'], [501, '全部']], refresh: 30000},
    {id: '1d',  label: '1 天',    step: 86_400_000, spans: [[30, '30 天'], [90, '90 天'], [180, '180 天'], [501, '全部']], refresh: 60000},
]
const IV_MAP = Object.fromEntries(INTERVALS.map(v => [v.id, v]))
const DEMO = 'Kronos_sample.csv'
const TW_OFFSET = 8 * 3_600_000

const vestFile = (tf, sym = 'NAS100') => 'Vest_' + sym + '_' + tf + '.csv'
function parseVestSource(name) {
    if (typeof name !== 'string' || !name.startsWith('Vest_') || !name.endsWith('.csv')) return null
    const core = name.slice(5, -4), idx = core.lastIndexOf('_')
    if (idx <= 0) return null
    const sym = core.slice(0, idx), tf = core.slice(idx + 1)
    if (SYM_MAP[sym] && IV_MAP[tf]) return {sym, tf}
    return null
}
const isVestSource = name => Boolean(parseVestSource(name))
const tfFromSource = name => parseVestSource(name)?.tf || null
const symFromSource = name => parseVestSource(name)?.sym || null
const symSpec = id => SYM_MAP[id] || SYM_MAP.NAS100
const decForSource = name => {
    const p = parseVestSource(name)
    return p ? symSpec(p.sym).decimals : 4
}
const unitForSource = name => {
    const p = parseVestSource(name)
    return p ? symSpec(p.sym).unit : '價格單位'
}
const modelName = key => ({'kronos-small': 'Kronos-small', 'kronos-base': 'Kronos-base', 'kronos-mini': 'Kronos-mini'})[key] || 'Kronos'
const sourceName = f => {
    const p = parseVestSource(f)
    if (p) return symSpec(p.sym).name
    return f === DEMO ? '範例資料' : f
}
const fmt = (v, n = 2) => v == null || !Number.isFinite(v) ? '—' : v.toLocaleString('en-US', {minimumFractionDigits: n, maximumFractionDigits: n})
const dt = t => t ? t.slice(5, 16).replace('T', ' ').replace('-', '/') : '—'
const dtFull = t => t ? t.slice(0, 16).replace('T', ' ') : '—'
const local = t => new Date(t + TW_OFFSET).toISOString().slice(5, 19).replace('T', ' ').replace('-', '/')
const toLocalInput = t => typeof t === 'number' ? new Date(t + TW_OFFSET).toISOString().slice(0, 16) : String(t).replace(' ', 'T').slice(0, 16)
const parseTwInput = str => { if (!str) return NaN; const ms = Date.parse(str + ':00Z'); return Number.isFinite(ms) ? ms - TW_OFFSET : NaN }
const parseFileInput = str => str ? Date.parse(str.length === 16 ? str + ':00' : str) : NaN
const text = (k, v) => { $(k).textContent = v }
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';')
const on = (id, f) => $(id).addEventListener('click', f)
const show = (id, ok) => { $(id).hidden = !ok }
const device = d => d?.startsWith('cuda') ? 'NVIDIA 顯示卡' : d === 'cpu' ? '處理器' : '未記錄'
const getText = (id, s) => { $(id).querySelector('span').textContent = s }

const modal = $('dialog')
function open(title, body) {
    text('dt', title)
    $('content').innerHTML = body
    if (!modal.open) modal.showModal()
    modal.scrollTop = 0
}
on('close', () => modal.close())
modal.onclick = e => {
    if (e.target === modal) {
        const b = modal.getBoundingClientRect()
        if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) modal.close()
    }
}

function note(message = '', error = false) {
    const el = $('note')
    el.replaceChildren()
    el.className = error ? 'error' : ''
    delete el.dataset.feed
    show('note', Boolean(message))
    if (!message) return
    const i = document.createElement('i')
    i.innerHTML = svg(error ? 'info' : 'refresh')
    if (!error) i.className = 'busy'
    el.append(i, document.createTextNode(message))
    if (error) {
        const b = document.createElement('button')
        b.setAttribute('aria-label', '關閉訊息')
        b.innerHTML = svg('close')
        b.onclick = () => note()
        el.append(b)
    }
}

async function api(path, data) {
    let res
    try {
        res = await fetch('/api/' + path, {
            cache: 'no-store',
            ...(data !== undefined ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)} : {})
        })
    } catch {
        throw Error('無法連線，請確認 Kronos 啟動視窗仍在執行。')
    }
    const body = await res.json().catch(() => null)
    if (res.ok && body && !body.error) return body
    const msg = body?.error || ''
    if (/[\u4e00-\u9fff]/.test(msg) && !msg.includes('\\')) throw Error(msg)
    if (msg.includes('out of memory')) throw Error('記憶體不足。請減少取樣次數或改用較小的模型。')
    if (msg.includes('Missing required columns')) throw Error('檔案需包含 open、high、low、close 四個價格欄位。')
    if (path === 'load-model') throw Error('無法載入模型。請改用處理器或切換模型後重試。')
    if (path === 'load-data') throw Error('無法讀取資料，請確認時間與價格欄位格式。')
    if (['predict', 'forecast', 'strategy-backtest', 'benchmark'].includes(path)) throw Error('模型推論失敗。請檢查資料長度、取樣次數與裝置後重試。')
    throw Error('無法取得資料。請重新整理或稍後再試。')
}

// Route & view state: view in {'live', 'forecast', 'backtest', 'lab'}
const route = new URL(location.href)
const initTf = IV_MAP[route.searchParams.get('tf')] ? route.searchParams.get('tf') : '5m'
const initSymParam = (route.searchParams.get('sym') || 'NAS100').toUpperCase()
let symbolId = SYM_MAP[initSymParam] ? initSymParam : 'NAS100'
let view = route.pathname === '/nas100' ? 'live'
    : route.pathname === '/forecast' ? 'forecast'
    : route.pathname === '/lab' ? 'lab'
    : route.pathname === '/strategy' ? 'strategy'
    : 'backtest'
let interval = initTf
let source = view !== 'backtest' || route.searchParams.get('market') === 'nas100' || route.searchParams.get('sym')
    ? vestFile(interval, symbolId)
    : (route.searchParams.get('file') || DEMO)
let current = null, currentFc = null, runs = [], forecasts = []
let busy = false, modelStatus = null, choice = null, ready = false
let feed = null, feedOK = false, pendingFeed = null, liveTimer = null
let settings = {
    model: 'kronos-small', device: 'cuda', temperature: 1, top_p: .9,
    sample_count: 3, lookback: 380, pred_len: 120,
    fc_lookback: 100, fc_pred_len: 60, fc_samples: 5, fc_rev: 2
}
const prefs = 'kronos.settings.tw.4'

function maxContextFor(modelKey = settings.model) {
    return modelStatus?.models?.[modelKey]?.context_length || (modelKey === 'kronos-mini' ? 2048 : 512)
}

function buildUrl(v = view, src = source, tf = interval, sym = symbolId) {
    const qp = new URLSearchParams()
    if (sym !== 'NAS100') qp.set('sym', sym)
    if (tf !== '5m') qp.set('tf', tf)
    const qs = qp.toString()
    if (v === 'live') return '/nas100' + (qs ? '?' + qs : '')
    if (v === 'lab') return '/lab' + (qs ? '?' + qs : '')
    if (v === 'strategy') return '/strategy' + (qs ? '?' + qs : '')
    if (v === 'forecast') {
        if (isVestSource(src)) return '/forecast' + (qs ? '?' + qs : '')
        return '/forecast?file=' + encodeURIComponent(src)
    }
    if (isVestSource(src)) {
        qp.set('market', 'nas100')
        return '/?' + qp.toString()
    }
    return '/'
}

function formatDurationLabel(barsCount, stepMs) {
    const mins = Math.round(barsCount * stepMs / 60_000)
    if (mins < 60) return mins + ' 分'
    if (mins < 1440 && mins % 60 === 0) return (mins / 60) + ' 小時'
    if (mins % 1440 === 0) return (mins / 1440) + ' 天'
    if (mins > 1440) return (mins / 1440).toFixed(1) + ' 天'
    return barsCount + ' 根'
}

const lab = createLab({
    root: $('labSection'),
    api, note, esc, fmt, dt, ensureModel,
    getContext: () => ({
        symbolId, symbolName: symSpec(symbolId).name, interval, source,
        isVest: isVestSource(source), settings, symbols: SYMBOLS
    }),
    openForecastById: async id => {
        note(); view = 'forecast'; currentFc = null
        const hit = forecasts.find(x => x.id === id)
        if (hit) {
            source = hit.source
            const parsed = parseVestSource(hit.source)
            if (parsed) { symbolId = parsed.sym; interval = parsed.tf }
        }
        history.pushState(null, '', buildUrl('forecast', source, interval, symbolId))
        refreshTitle()
        try {
            const data = await api('forecasts/' + encodeURIComponent(id) + '?verify=1')
            renderForecast(data)
            window.scrollTo(0, 0)
        } catch (e) { note(e.message, true) }
    },
    onBusyChange: b => { busy = b; refreshTitle() }
})

const strategy = createStrategy({
    root: $('strategySection'),
    api, note, esc, fmt, dt,
    getContext: () => ({
        symbolId, symbolName: symSpec(symbolId).name, interval, source,
        isVest: isVestSource(source), settings, symbols: SYMBOLS
    }),
    onBusyChange: b => { busy = b; refreshTitle() }
})

function renderTfBar() {
    $('tfBar').innerHTML = INTERVALS.map(v =>
        '<button data-tf="' + v.id + '" class="' + (v.id === interval ? 'on' : '') + '" title="切換至 ' + v.label + ' K 線">' + v.id + '</button>'
    ).join('')
    q('#tfBar button').forEach(b => { b.onclick = () => switchInterval(b.dataset.tf) })
}

function renderFcLenBar() {
    const step = (IV_MAP[interval] || IV_MAP['5m']).step
    const presets = [12, 24, 60, 120]
    const isCustom = !presets.includes(settings.fc_pred_len)
    $('fcLenBar').innerHTML = presets.map(n =>
        '<button data-fclen="' + n + '" class="' + (settings.fc_pred_len === n ? 'on' : '') + '" title="預測未來 ' + n + ' 根（約 ' + formatDurationLabel(n, step) + '）">' + n + ' 根</button>'
    ).join('') + '<button id="fcLenCustomBtn" class="' + (isCustom ? 'on' : '') + '">' + (isCustom ? settings.fc_pred_len + ' 根' : '自訂') + '</button>'
    q('#fcLenBar [data-fclen]').forEach(b => {
        b.onclick = () => {
            if (busy) return
            settings.fc_pred_len = +b.dataset.fclen
            try { localStorage.setItem(prefs, JSON.stringify(settings)) } catch {}
            renderFcLenBar(); refreshTitle()
        }
    })
    on('fcLenCustomBtn', forecastConfigDialog)
}

function renderLiveSpans() {
    const spec = IV_MAP[interval] || IV_MAP['5m']
    $('liveSpans').innerHTML = spec.spans.map(([cnt, lbl]) => '<button data-n="' + cnt + '">' + lbl + '</button>').join('')
    q('#liveSpans button').forEach(b => {
        b.onclick = () => { $('liveCustomSpan').classList.remove('on'); feedPlot.reset(+b.dataset.n) }
    })
}

function renderBacktestSpans(predLen, stepMs) {
    const fractions = [
        Math.max(6, Math.round(predLen / 6)),
        Math.max(12, Math.round(predLen / 3)),
        Math.max(18, Math.round(predLen * 2 / 3)),
        predLen
    ]
    const unique = [...new Set(fractions)].filter(v => v <= predLen)
    if (unique.at(-1) !== predLen) unique.push(predLen)
    $('spans').innerHTML = unique.map(v =>
        '<button data-n="' + v + '">' + (v === predLen ? '全部' : formatDurationLabel(v, stepMs)) + '</button>'
    ).join('')
    q('#spans button').forEach(b => {
        b.onclick = () => { $('btCustomSpan').classList.remove('on'); plot.range(+b.dataset.n) }
    })
}

function refreshTitle() {
    const isLive = view === 'live', isFc = view === 'forecast', isBt = view === 'backtest', isLab = view === 'lab', isStrat = view === 'strategy'
    const isVest = isVestSource(source)
    const curSym = symSpec(symFromSource(source) || symbolId)
    const tfSpec = IV_MAP[interval] || IV_MAP['5m']

    text('name', isVest ? curSym.name : sourceName(source))
    text('category', isVest ? curSym.cat : '')
    show('tfBadge', isVest)
    if (isVest) text('tfBadge', interval)
    text('source', isVest ? 'Vest Markets · ' + curSym.api + ' · ' + tfSpec.label + ' K 線' : source === DEMO ? 'Kronos 範例資料' : '本機行情檔')
    const pageTitle = isLive ? '即時行情' : isFc ? '行情預測' : isLab ? '分析實驗室' : isStrat ? '策略系統' : '歷史回測'
    document.title = (isVest ? curSym.name + ' ' + interval : sourceName(source)) + ' · ' + pageTitle + ' | Kronos'

    $('toLive').classList.toggle('on', isLive)
    $('toStrat').classList.toggle('on', isStrat)
    $('toFc').classList.toggle('on', isFc)
    $('toBt').classList.toggle('on', isBt)
    $('toLab').classList.toggle('on', isLab)
    $('toLive').setAttribute('aria-current', isLive ? 'page' : 'false')
    $('toStrat').setAttribute('aria-current', isStrat ? 'page' : 'false')
    $('toFc').setAttribute('aria-current', isFc ? 'page' : 'false')
    $('toBt').setAttribute('aria-current', isBt ? 'page' : 'false')
    $('toLab').setAttribute('aria-current', isLab ? 'page' : 'false')

    show('quote', isLive)
    show('market', isLive)
    show('back', isBt && Boolean(current))
    show('empty', isBt && !current)
    show('fcSection', isFc && Boolean(currentFc))
    show('fcEmpty', isFc && !currentFc)
    show('labSection', isLab)
    show('strategySection', isStrat)

    show('goForecastBtn', isLive)
    show('timeRangeBtn', !isFc && !isLab && !isStrat)
    show('settings', !isStrat)
    show('fcLenGroup', isFc)
    $('run').parentElement.hidden = isLab || isStrat
    $('tfBar').parentElement.hidden = !isVest

    const hasCustom = !isFc && !isLab && !isStrat && Boolean(choice && choice.source === source)
    const customLen = !isFc && !isLab && !isStrat && (settings.lookback !== 380 || settings.pred_len !== 120)
    show('customPill', hasCustom || customLen)
    show('tfStrip', isVest || isFc || hasCustom || customLen)
    if (hasCustom) {
        text('customPillText', '自選區間：' + dt(choice.startTime) + ' – ' + dt(choice.endTime) + '（輸入 ' + choice.lookback + ' → 比對 ' + choice.pred_len + '）')
    } else if (customLen) {
        text('customPillText', '自訂長度：輸入 ' + settings.lookback + ' 根 → 比對 ' + settings.pred_len + ' 根（最新區間）')
    }
    $('timeRangeBtn').classList.toggle('active', hasCustom || customLen)
    text('timeRangeText', hasCustom ? '已選區間' : '自選時間')

    $('options').hidden = !isVest && !isFc
    text('settingsText', modelName(settings.model) + ' · ' + (isLab ? device(settings.device) : (isFc ? settings.fc_samples : settings.sample_count) + '路徑'))
    $('settings').title = modelName(settings.model) + ' · ' + device(settings.device)

    let label = '開始回測', iconName = 'play'
    if (busy) { label = isFc ? '預測推論中…' : '處理中…'; iconName = 'refresh' }
    else if (isFc) { label = '開始預測未來'; iconName = 'spark' }
    else if (isLive) { label = '一鍵回測' }
    else if (hasCustom) { label = '依自選時間回測' }
    else if (isVest) { label = '更新並回測' }
    getText('run', label)
    text('emptyRun', label)
    text('fcEmptyRun', busy ? '預測推論中…' : '開始預測未來（' + settings.fc_pred_len + ' 根 · ' + formatDurationLabel(settings.fc_pred_len, tfSpec.step) + '）')
    $('run').querySelector('i').innerHTML = svg(iconName)
    $('run').querySelector('i').classList.toggle('busy', busy)

    for (const id of ['run', 'options', 'settings', 'openHistory', 'emptyRun', 'fcEmptyRun', 'fcEmptyHistory', 'pick', 'timeRangeBtn', 'emptyTimeBtn', 'goForecastBtn', 'fcVerifyBtn', 'fcRefreshVerify']) {
        if ($(id)) $(id).disabled = busy || !ready
    }
    q('#tfBar button, #fcLenBar button').forEach(b => {
        if (b.dataset.tf) b.classList.toggle('on', b.dataset.tf === interval)
        b.disabled = busy
    })
    if (isLive && !feedOK && !hasCustom) $('run').disabled = true

    if (isBt && !current) {
        text('emptyTitle', ready ? (isVest ? curSym.name + ' (' + interval + ') 尚未回測' : '準備回測') : '正在讀取回測紀錄…')
        text('emptyText', isVest
            ? '目前標的為 ' + curSym.name + '（' + tfSpec.label + ' K 線），模型讀取 ' + settings.lookback + ' 根輸入並比對 ' + settings.pred_len + ' 根。可直接回測最新行情，或點「自選時間」指定歷史區間。'
            : '模型讀取 ' + settings.lookback + ' 根 K 線並與後續 ' + settings.pred_len + ' 根實際行情比對。點「自選時間」可精確挑選歷史日期區間。')
    }
    if (isFc && !currentFc) {
        text('fcEmptyTitle', ready ? (isVest ? curSym.name + ' (' + interval + ') 未來走勢預測' : '本機行情未來走勢預測') : '正在讀取預測紀錄…')
        text('fcEmptyText', '以最新已收盤的 ' + settings.fc_lookback + ' 根 ' + (isVest ? tfSpec.label + ' ' : '') + 'K 線為輸入，平行推論 ' + settings.fc_samples + ' 條路徑，預測未來 ' + settings.fc_pred_len + ' 根（約 ' + formatDurationLabel(settings.fc_pred_len, tfSpec.step) + '）走勢與信賴區間。完成後自動保存並支援事後自動驗證。')
    }

    const daily = interval === '1d', noSession = interval === '4h' || interval === '1d'
    const wapBtn = document.querySelector('[data-line="wap"]'), sesBtn = document.querySelector('[data-line="sessions"]')
    if (wapBtn) wapBtn.hidden = daily
    if (sesBtn) sesBtn.hidden = noSession
}

function scheduleLivePolling() {
    if (liveTimer) clearInterval(liveTimer)
    const spec = IV_MAP[interval] || IV_MAP['5m']
    liveTimer = setInterval(() => { if (!document.hidden && view === 'live') refreshFeed() }, spec.refresh)
}

function switchSymbol(nextSym) {
    if (busy || !SYM_MAP[nextSym]) return
    symbolId = nextSym
    source = vestFile(interval, symbolId)
    choice = null
    current = null
    currentFc = null
    history.pushState(null, '', buildUrl(view, source, interval, symbolId))
    note()
    if (view === 'live') {
        refreshTitle(); refreshFeed(true)
    } else if (view === 'forecast') {
        refreshTitle(); restoreForecast(source, null, true)
    } else if (view === 'lab') {
        refreshTitle(); lab.render()
    } else if (view === 'strategy') {
        refreshTitle(); strategy.onContextChange()
    } else {
        refreshTitle(); restore(source)
    }
}

function switchInterval(nextTf) {
    if (busy || !IV_MAP[nextTf] || nextTf === interval) return
    interval = nextTf
    if (isVestSource(source) || view === 'live' || view === 'lab' || view === 'strategy') source = vestFile(interval, symbolId)
    if (choice && choice.source !== source) choice = null
    history.pushState(null, '', buildUrl(view, source, interval, symbolId))
    renderLiveSpans(); renderFcLenBar(); scheduleLivePolling(); note()
    if (view === 'live') {
        refreshTitle(); refreshFeed(true)
    } else if (view === 'forecast') {
        currentFc = null; refreshTitle(); restoreForecast(source)
    } else if (view === 'lab') {
        refreshTitle(); lab.render()
    } else if (view === 'strategy') {
        refreshTitle(); strategy.onContextChange()
    } else {
        current = null; refreshTitle(); restore(source)
    }
}

function switchView(nextView, fromPop = false) {
    if (busy) return
    expandOff(); note(); view = nextView; window.scrollTo(0, 0)
    if (view === 'live' && !isVestSource(source)) {
        source = vestFile(interval, symbolId); current = null; choice = null
    }
    if (!fromPop) history.pushState(null, '', buildUrl(view, source, interval, symbolId))
    renderFcLenBar(); refreshTitle()
    if (view === 'live') { refreshFeed(); feedPlot.resize() }
    else if (view === 'forecast') {
        if (currentFc && currentFc.source === source) fcPlot.draw()
        else { currentFc = null; refreshTitle(); restoreForecast(source, null, true) }
    } else if (view === 'lab') {
        lab.activate()
    } else if (view === 'strategy') {
        strategy.activate()
    } else {
        if (current && current.meta.source === source) plot.draw()
        else { current = null; refreshTitle(); restore(source) }
    }
}

on('toLive', e => { e.preventDefault(); if (view !== 'live') switchView('live') })
on('toStrat', e => { e.preventDefault(); if (view !== 'strategy') switchView('strategy') })
on('toFc', e => { e.preventDefault(); if (view !== 'forecast') switchView('forecast') })
on('toBt', e => { e.preventDefault(); if (view !== 'backtest') switchView('backtest') })
on('toLab', e => { e.preventDefault(); if (view !== 'lab') switchView('lab') })
on('goForecastBtn', () => { switchView('forecast'); runForecast(true) })
on('clearCustom', () => {
    choice = null; settings.lookback = 380; settings.pred_len = 120
    try { localStorage.setItem(prefs, JSON.stringify(settings)) } catch {}
    refreshTitle()
})

window.onpopstate = () => {
    if (busy) return
    const u = new URL(location.href)
    const tf = IV_MAP[u.searchParams.get('tf')] ? u.searchParams.get('tf') : '5m'
    const sParam = (u.searchParams.get('sym') || 'NAS100').toUpperCase()
    if (SYM_MAP[sParam]) symbolId = sParam
    interval = tf
    const v = u.pathname === '/nas100' ? 'live' : u.pathname === '/strategy' ? 'strategy' : u.pathname === '/forecast' ? 'forecast' : u.pathname === '/lab' ? 'lab' : 'backtest'
    const f = v === 'live' || v === 'lab' || v === 'strategy' || (v === 'forecast' && !u.searchParams.get('file')) || u.searchParams.get('market') === 'nas100' || u.searchParams.get('sym')
        ? vestFile(interval, symbolId)
        : (u.searchParams.get('file') || DEMO)
    if (f !== source) { current = null; currentFc = null; source = f; choice = null }
    renderLiveSpans(); renderFcLenBar(); scheduleLivePolling(); switchView(v, true)
}

function expandOff() {
    for (const [id, btn] of [['plot', 'expand'], ['livePanel', 'liveExpand'], ['fcPlot', 'fcExpand']]) {
        $(id).classList.remove('large')
        $(btn).innerHTML = '<i>' + svg('expand') + '</i>'
        $(btn).title = '放大圖表（快捷鍵 F）'
        $(btn).setAttribute('aria-label', '放大圖表')
    }
}
function toggleExpand(panelId, btnId) {
    if ($(panelId).classList.contains('large')) return expandOff()
    $(panelId).classList.add('large')
    $(btnId).innerHTML = '<i>' + svg('close') + '</i>'
    $(btnId).title = '結束放大（Esc）'
    $(btnId).setAttribute('aria-label', '結束放大')
}
on('expand', () => toggleExpand('plot', 'expand'))
on('liveExpand', () => toggleExpand('livePanel', 'liveExpand'))
on('fcExpand', () => toggleExpand('fcPlot', 'fcExpand'))

document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !modal.open) { expandOff(); return }
    if (modal.open || e.ctrlKey || e.metaKey || e.altKey) return
    const tag = document.activeElement?.tagName
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
    if (e.key >= '1' && e.key <= '7' && (view === 'live' || view === 'lab' || isVestSource(source))) {
        const iv = INTERVALS[Number(e.key) - 1]
        if (iv) { e.preventDefault(); switchInterval(iv.id) }
    } else if ((e.key === 'r' || e.key === 'R') && view === 'live') {
        e.preventDefault(); refreshFeed(true)
    } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault()
        if (view === 'live') toggleExpand('livePanel', 'liveExpand')
        else if (view === 'forecast' && currentFc) toggleExpand('fcPlot', 'fcExpand')
        else if (view === 'backtest' && current) toggleExpand('plot', 'expand')
    } else if ((e.key === 't' || e.key === 'T') && ready && !busy && view !== 'lab') {
        e.preventDefault()
        if (view === 'forecast') forecastConfigDialog()
        else timeRangeDialog(false)
    }
})

// ==================== Backtest Chart & Table ====================
function report({bar, k, n, all, from, to, hover, end, A, P, mode}) {
    const a = bar.a.close, p = bar.p?.close, d = decForSource(source), u = unitForSource(source)
    $('actual').querySelector('b').textContent = fmt(a, d)
    $('forecast').querySelector('b').textContent = fmt(p, d)
    $('actual').setAttribute('aria-pressed', A)
    $('forecast').setAttribute('aria-pressed', P)
    text('gap', p == null ? '歷史輸入' : '相差 ' + fmt(Math.abs(a - p), d) + (u ? ' ' + u : ''))
    text('pointAt', (hover ? '' : '末筆 ') + dt(bar.a.timestamp))
    text('period', dt(from) + ' – ' + dt(to))
    $('context').setAttribute('aria-pressed', all)
    show('context', k > 0)
    $('context').title = k ? '在圖表左側顯示模型讀取的 ' + k + ' 根歷史 K 線' : ''
    q('#spans button').forEach(b => b.classList.toggle('on', end && !all && +b.dataset.n === n))
    q('#styleSelect button').forEach(b => b.classList.toggle('on', b.dataset.view === mode))
    text('plotInfo', !k ? '此紀錄僅保留比對區間' : mode === 'line' ? current.meta.lookback + ' 根輸入 → ' + current.meta.pred_len + ' 根比對' : '空心上漲 · 實心下跌')
}

const plot = compare($('comparison'), $('tooltip'), report)
on('actual', () => plot.toggle('a'))
on('forecast', () => plot.toggle('p'))
on('context', () => {
    $('btCustomSpan').classList.remove('on')
    plot.range(current?.actual_data?.length || 120, $('context').getAttribute('aria-pressed') !== 'true')
})
q('#styleSelect button').forEach(b => { b.onclick = () => plot.mode(b.dataset.view) })

function focusPoint(i) { plot.focus(i); $('plot').scrollIntoView({block: 'nearest'}) }
function summaryTab(v) {
    show('summary', v); show('tableArea', !v)
    $('overview').classList.toggle('on', v); $('details').classList.toggle('on', !v)
    if (!v) drawRows()
}
on('overview', () => summaryTab(true)); on('details', () => summaryTab(false))

let sort = false, page = 0, field = 'close'
function stepDirectionHit(a, p, i) {
    if (i <= 0) return null
    const da = a[i].close - a[i - 1].close, dp = p[i].close - p[i - 1].close
    return (da > 0 && dp > 0) || (da < 0 && dp < 0) || (da === 0 && dp === 0)
}

function render(result) {
    current = result; source = result.meta.source
    const parsed = parseVestSource(source)
    if (parsed) { symbolId = parsed.sym; interval = parsed.tf }
    view = 'backtest'

    const {actual_data: a, prediction_results: p, meta: m} = result, n = a.length
    const signed = a.map((v, i) => p[i].close - v.close), errs = signed.map(Math.abs)
    const max = Math.max(...errs), worst = errs.indexOf(max)
    const avg = arr => arr.reduce((x, y) => x + y, 0) / arr.length
    const pct = a.flatMap((v, i) => v.close ? [100 * errs[i] / Math.abs(v.close)] : [])
    const isVest = isVestSource(source), d = decForSource(source), unit = unitForSource(source)

    const mae = avg(errs), bias = avg(signed)
    let hits = 0
    const steps = Math.max(0, n - 1)
    for (let i = 1; i < n; i++) if (stepDirectionHit(a, p, i)) hits++
    const dirAcc = steps ? (hits / steps) * 100 : null

    const actTrend = a.at(-1).close - a[0].close, predTrend = p.at(-1).close - p[0].close
    const trendHit = (actTrend >= 0 && predTrend >= 0) || (actTrend < 0 && predTrend < 0)
    const actPct = a[0].close ? (actTrend / a[0].close) * 100 : 0
    const predPct = p[0].close ? (predTrend / p[0].close) * 100 : 0

    text('rowCount', n); text('mae', fmt(mae, d)); text('max', fmt(max, d))
    text('rmse', fmt(Math.sqrt(avg(errs.map(e => e * e))), d)); text('mape', pct.length ? fmt(avg(pct)) : '—')
    for (const id of ['mae', 'max', 'rmse']) $(id).nextElementSibling.textContent = unit

    text('dirAcc', dirAcc != null ? fmt(dirAcc, 1) : '—')
    text('dirAccSub', dirAcc != null ? '%（' + hits + '/' + steps + '）' : '%')
    text('bias', (bias > 0 ? '+' : '') + fmt(bias, d))
    text('biasSub', (unit ? unit + ' ' : '') + '（' + (Math.abs(bias) < 1e-6 ? '無偏移' : bias > 0 ? '偏高估' : '偏低估') + '）')

    const tb = $('trendBadge')
    show('trendBadge', n >= 2)
    tb.className = 'trendbadge' + (trendHit ? '' : ' miss')
    tb.textContent = (trendHit ? '區間趨勢命中 ✓' : '區間趨勢相反 ✕') +
        '（實際 ' + (actPct >= 0 ? '+' : '') + fmt(actPct, 2) + '% / 預測 ' + (predPct >= 0 ? '+' : '') + fmt(predPct, 2) + '%）'

    const tfLabel = parsed ? ' · ' + IV_MAP[parsed.tf].label + ' K 線' : ''
    text('runInfo', m.created.slice(0, 4) + '/' + dt(m.created) + ' 執行 · ' + modelName(m.model) + tfLabel + ' · 取樣 ' + m.sample_count + ' 次 · ' + (isVest ? '台灣時間' : '檔案時間'))
    text('sentence', n + ' 根 K 線中，' + dt(a[worst].timestamp) + ' 的收盤價誤差最大，模型' + (max ? (p[worst].close > a[worst].close ? '高估 ' : '低估 ') + fmt(max, d) + (unit ? ' ' + unit : '') : '與實際一致') + '。')
    $('worst').onclick = () => focusPoint(worst)

    page = 0; sort = false; field = 'close'; $('btCustomSpan').classList.remove('on')
    refreshTitle(); summaryTab(true); plot.set(result)
    const bounds = plot.getBounds()
    renderBacktestSpans(n, bounds?.stepMs || (parsed ? IV_MAP[parsed.tf].step : 300_000))
    plot.draw()
}

function drawRows() {
    const a = current.actual_data, p = current.prediction_results, d = Math.max(decForSource(source), 3)
    const ids = a.map((_, i) => i), gap = i => p[i][field] - a[i][field]
    if (sort) ids.sort((i, j) => Math.abs(gap(j)) - Math.abs(gap(i)))
    getText('sort', sort ? '誤差由大到小' : '依時間排序')
    q('#fields button').forEach(b => b.classList.toggle('on', b.dataset.field === field))
    $('rows').replaceChildren()
    for (const i of ids.slice(page * 10, page * 10 + 10)) {
        const tr = $('rows').insertRow(), b = document.createElement('button')
        b.textContent = dt(a[i].timestamp); b.onclick = () => focusPoint(i); b.title = '在圖表定位這一根 K 線'
        tr.insertCell().append(b)
        for (const str of [fmt(a[i][field], d), fmt(p[i][field], d), (gap(i) > 0 ? '+' : '') + fmt(gap(i), d), fmt(Math.abs(gap(i)), d)]) {
            tr.insertCell().textContent = str
        }
        const dirCell = tr.insertCell(), hit = stepDirectionHit(a, p, i)
        if (hit === null) dirCell.textContent = '—'
        else { dirCell.textContent = hit ? '✓' : '✕'; dirCell.className = hit ? 'hit' : 'miss' }
    }
    text('page', (page + 1) + ' / ' + Math.ceil(ids.length / 10))
    $('prev').disabled = page === 0; $('next').disabled = (page + 1) * 10 >= ids.length
}
on('sort', () => { sort = !sort; page = 0; drawRows() })
q('#fields button').forEach(b => { b.onclick = () => { field = b.dataset.field; page = 0; drawRows() } })
on('prev', () => { page--; drawRows() }); on('next', () => { page++; drawRows() })

on('save', () => {
    const keys = ['open', 'high', 'low', 'close'], p = current.prediction_results, a = current.actual_data
    const lines = ['時間,實際開盤,預測開盤,實際最高,預測最高,實際最低,預測最低,實際收盤,預測收盤,收盤差值,收盤絕對誤差,單步方向命中']
    a.forEach((bar, i) => {
        const delta = p[i].close - bar.close, hit = stepDirectionHit(a, p, i)
        lines.push([bar.timestamp.replace('T', ' '), ...keys.flatMap(k => [bar[k], p[i][k]]), delta, Math.abs(delta), hit === null ? '' : hit ? 'Y' : 'N'].join(','))
    })
    const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], {type: 'text/csv;charset=utf-8'}))
    const link = document.createElement('a')
    link.href = url; link.download = sourceName(source) + (tfFromSource(source) ? '_' + tfFromSource(source) : '') + '_回測_' + current.meta.created.slice(0, 19).replaceAll(':', '-') + '.csv'
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
})

// ==================== Future Forecast Chart, Summary & Verification ====================
let fcPage = 0
function fcReport({row, k, m, fullHist, showBand, showActual, mode, from, to, hover}) {
    if (!currentFc || !row) return
    const d = decForSource(currentFc.source), anchor = currentFc.anchor.close
    text('fcAnchorVal', fmt(anchor, d))
    text('fcPredVal', row.pred ? fmt(row.pred.close, d) : fmt(row.hist?.close, d))
    text('fcBandVal', row.pred ? fmt(row.pred.band_low, d) + '–' + fmt(row.pred.band_high, d) : '—')
    $('fcBandKey').setAttribute('aria-pressed', showBand)
    const hasVerified = (currentFc.verification?.matched || 0) > 0
    show('fcActualKey', hasVerified)
    if (hasVerified) {
        $('fcActualKey').setAttribute('aria-pressed', showActual)
        text('fcActualVal', row.actual ? fmt(row.actual.close, d) : '尚未收盤')
    }
    if (row.pred) {
        const ch = row.pred.close - anchor, pct = anchor ? ch / anchor * 100 : 0
        text('fcDelta', '相對基準 ' + (ch >= 0 ? '+' : '') + fmt(ch, d) + '（' + (pct >= 0 ? '+' : '') + fmt(pct, 2) + '%）')
    } else text('fcDelta', '歷史輸入')
    text('fcPointAt', (hover ? '' : '末筆 ') + dt(row.t))
    text('fcPeriod', dt(from) + ' – ' + dt(to))
    $('fcFullHist').setAttribute('aria-pressed', fullHist)
    q('#fcStyleSelect button').forEach(b => b.classList.toggle('on', b.dataset.view === mode))
    text('fcPlotInfo', '讀取 ' + k + ' 根輸入 → 預測未來 ' + m + ' 根 · ' + (currentFc.params?.sample_count || 1) + ' 條路徑')
}

const fcPlot = forecastPlot($('forecastCanvas'), $('fcTooltip'), fcReport)
on('fcBandKey', () => fcPlot.toggle('band'))
on('fcActualKey', () => fcPlot.toggle('actual'))
on('fcFullHist', () => {
    $('fcCustomSpan').classList.remove('on')
    fcPlot.setFullHist($('fcFullHist').getAttribute('aria-pressed') !== 'true')
})
q('#fcStyleSelect button').forEach(b => { b.onclick = () => fcPlot.mode(b.dataset.view) })

function fcSummaryTab(v) {
    show('fcSummary', v); show('fcTableArea', !v)
    $('fcOverview').classList.toggle('on', v); $('fcDetails').classList.toggle('on', !v)
    if (!v) drawFcRows()
}
on('fcOverview', () => fcSummaryTab(true)); on('fcDetails', () => fcSummaryTab(false))

// The direction call is shown only when past forecasts beat "price stays the same".
function updateFcTrackUI(rec) {
    const s = rec.summary, t = rec.track_record || {count: 0, min_count: 20, verdict: 'insufficient'}, n = t.count
    const sigEl = $('fcSignal')
    if (!t.signal_reliable) { sigEl.textContent = '無可靠訊號'; sigEl.className = 'sig-flat' }
    else if (s.signal === 'bullish') { sigEl.textContent = '偏多 ▲'; sigEl.className = 'sig-bull' }
    else if (s.signal === 'bearish') { sigEl.textContent = '偏空 ▼'; sigEl.className = 'sig-bear' }
    else { sigEl.textContent = '震盪盤整 ▬'; sigEl.className = 'sig-flat' }
    text('fcPaths', t.signal_reliable ? s.bull_samples + '/' + s.total_samples + ' 條路徑收漲' : t.verdict === 'insufficient' ? '過去紀錄不足' : '過去表現未達標')

    text('fcTrackErr', n ? fmt(t.mape, 2) + '%' : '—'); text('fcTrackCount', n + ' 段不重疊')
    text('fcTrackNaive', n ? fmt(t.naive_mape, 2) + '%' : '—'); text('fcTrackWins', n ? '模型較準 ' + t.wins + '/' + n + ' 次' : '')
    text('fcTrackDir', n ? fmt(t.trend_hits / n * 100, 0) + '%' : '—'); text('fcTrackDirSub', n ? t.trend_hits + '/' + n + ' 次' : '')
    const noteEl = $('fcTrackNote')
    noteEl.className = t.signal_reliable ? 'good' : ''
    if (t.verdict === 'insufficient') noteEl.textContent = '相同模型、週期與輸入根數只有 ' + n + ' 段不重疊且已走完的預測，累積到 ' + t.min_count + ' 段才會評估並顯示多空訊號。'
    else if (t.signal_reliable) noteEl.textContent = '過去誤差與方向命中都明顯優於簡單猜測，不太像是運氣。過去表現不代表未來結果。'
    else if (t.mape >= t.naive_mape) noteEl.textContent = '過去誤差沒有低於「價格不變」，因此不顯示多空訊號，請勿以此預測作為交易依據。'
    else noteEl.textContent = '過去誤差低於「價格不變」，但差距或方向命中還無法排除是運氣，因此不顯示多空訊號。'
}

function updateFcVerificationUI(rec) {
    updateFcTrackUI(rec)
    const ver = rec.verification || {status: 'pending', matched: 0, total: rec.forecast_data.length, metrics: null}
    const d = decForSource(rec.source), unit = unitForSource(rec.source), badge = $('fcVerifyBadge')
    if (!ver.matched || !ver.metrics) {
        text('fcVerifyVal', '待驗證'); text('fcVerifySub', '0/' + ver.total + ' 根已收盤'); show('fcVerifyBadge', false)
    } else {
        const vm = ver.metrics
        text('fcVerifyVal', 'MAE ' + fmt(vm.mae, d))
        text('fcVerifySub', (unit ? unit + ' · ' : '') + (vm.naive_mae != null ? '價格不變為 ' + fmt(vm.naive_mae, d) + ' · ' : '') + '已驗證 ' + ver.matched + '/' + ver.total + ' 根 · 帶內 ' + fmt(vm.in_band_pct, 0) + '%')
        show('fcVerifyBadge', true)
        badge.className = 'trendbadge' + (vm.trend_hit === false ? ' miss' : '')
        badge.textContent = (ver.status === 'complete' ? '驗證完成' : '即時驗證中 ' + ver.matched + '/' + ver.total) +
            (vm.trend_hit != null ? (vm.trend_hit ? ' · 方向命中 ✓' : ' · 方向相反 ✕') : '') +
            ' · 帶內命中 ' + fmt(vm.in_band_pct, 1) + '%'
    }
}

function renderForecast(rec) {
    currentFc = rec; source = rec.source
    const parsed = parseVestSource(rec.source)
    if (parsed) { symbolId = parsed.sym; interval = parsed.tf }
    view = 'forecast'

    const s = rec.summary, f = rec.forecast_data, d = decForSource(rec.source), unit = unitForSource(rec.source)
    text('fcRowCount', f.length)
    text('fcTarget', fmt(s.target_close, d))
    text('fcTargetPct', (s.change_pct >= 0 ? '+' : '') + fmt(s.change_pct, 2) + '%（' + (s.change >= 0 ? '+' : '') + fmt(s.change, d) + (unit ? ' ' + unit : '') + '）')
    text('fcPeak', fmt(s.peak_high, d)); text('fcPeakTime', dt(s.peak_time))
    text('fcTrough', fmt(s.trough_low, d)); text('fcTroughTime', dt(s.trough_time))
    text('fcBandRange', fmt(s.final_band_low, d) + ' – ' + fmt(s.final_band_high, d))
    text('fcBandWidth', '寬度 ' + fmt(s.band_width_pct, 2) + '%')
    updateFcVerificationUI(rec)

    const spanTxt = formatDurationLabel(f.length, rec.step_ms || 300_000)
    const dirWord = s.change >= 0 ? '上漲' : '下跌'
    text('fcSentence', '以 ' + dt(rec.anchor.timestamp) + ' 收盤價 ' + fmt(s.anchor_close, d) + ' 為基準，模型推估未來 ' + spanTxt + '（' + f.length + ' 根）期末目標約 ' + fmt(s.target_close, d) + '（預期' + dirWord + ' ' + fmt(Math.abs(s.change_pct), 2) + '%），高點上看 ' + fmt(s.peak_high, d) + '、低點下探 ' + fmt(s.trough_low, d) + '。僅供研究參考，不構成投資建議。')

    const tfLabel = parsed ? ' · ' + IV_MAP[parsed.tf].label + ' K 線' : ''
    text('fcRunInfo', rec.created.slice(0, 4) + '/' + dt(rec.created) + ' 產生 · ' + modelName(rec.model) + tfLabel + ' · ' + rec.params.sample_count + ' 條路徑 · ' + (parsed ? '台灣時間' : '檔案時間'))

    fcPage = 0; $('fcCustomSpan').classList.remove('on')
    renderFcLenBar(); refreshTitle(); fcSummaryTab(true); fcPlot.set(rec)
}

function drawFcRows() {
    if (!currentFc) return
    const f = currentFc.forecast_data, actuals = currentFc.verification?.actual_data || []
    const anchor = currentFc.anchor.close, d = decForSource(currentFc.source)
    $('fcRows').replaceChildren()
    for (let i = fcPage * 10; i < Math.min(f.length, fcPage * 10 + 10); i++) {
        const bar = f[i], act = actuals[i], tr = $('fcRows').insertRow(), b = document.createElement('button')
        b.textContent = dt(bar.timestamp); b.onclick = () => { fcPlot.focus(i); $('fcPlot').scrollIntoView({block: 'nearest'}) }
        tr.insertCell().append(b)
        const chPct = anchor ? (bar.close - anchor) / anchor * 100 : 0
        for (const str of [fmt(bar.open, d), fmt(bar.high, d), fmt(bar.low, d), fmt(bar.close, d), fmt(bar.band_low, d) + ' – ' + fmt(bar.band_high, d), (chPct >= 0 ? '+' : '') + fmt(chPct, 2) + '%']) {
            tr.insertCell().textContent = str
        }
        const verCell = tr.insertCell()
        if (act) {
            const err = Math.abs(bar.close - act.close), inBand = act.close >= bar.band_low && act.close <= bar.band_high
            verCell.textContent = fmt(act.close, d) + ' (' + (inBand ? '帶內 ✓' : '差 ' + fmt(err, d)) + ')'
            verCell.className = inBand ? 'hit' : 'miss'
        } else { verCell.textContent = '待開盤'; verCell.style.color = 'var(--muted)' }
    }
    text('fcPage', (fcPage + 1) + ' / ' + Math.ceil(f.length / 10))
    $('fcPrev').disabled = fcPage === 0; $('fcNext').disabled = (fcPage + 1) * 10 >= f.length
}
on('fcPrev', () => { fcPage--; drawFcRows() }); on('fcNext', () => { fcPage++; drawFcRows() })

on('fcSave', () => {
    if (!currentFc) return
    const f = currentFc.forecast_data, actuals = currentFc.verification?.actual_data || [], anchor = currentFc.anchor.close
    const lines = ['時間,預測開盤,預測最高,預測最低,預測收盤,信賴下界,信賴上界,預期漲跌幅%,實際收盤,實際誤差,帶內命中']
    f.forEach((bar, i) => {
        const act = actuals[i], pct = anchor ? (bar.close - anchor) / anchor * 100 : 0
        lines.push([bar.timestamp.replace('T', ' '), bar.open, bar.high, bar.low, bar.close, bar.band_low, bar.band_high, pct.toFixed(4), act ? act.close : '', act ? Math.abs(bar.close - act.close) : '', act ? (act.close >= bar.band_low && act.close <= bar.band_high ? 'Y' : 'N') : ''].join(','))
    })
    const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], {type: 'text/csv;charset=utf-8'}))
    const link = document.createElement('a')
    link.href = url; link.download = sourceName(currentFc.source) + (currentFc.interval ? '_' + currentFc.interval : '') + '_未來預測_' + currentFc.created.slice(0, 19).replaceAll(':', '-') + '.csv'
    link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
})

async function verifyCurrentForecast() {
    if (!currentFc || busy) return
    try {
        note('正在抓取最新已收盤行情對照驗證…')
        const updated = await api('forecasts/' + encodeURIComponent(currentFc.id) + '?verify=1')
        currentFc = updated; updateFcVerificationUI(updated); fcPlot.updateVerification(updated.verification)
        if (!$('fcTableArea').hidden) drawFcRows()
        const m = updated.verification?.matched || 0
        note(m > 0 ? '已完成驗證：共對照 ' + m + ' / ' + updated.forecast_data.length + ' 根已收盤真實 K 線。' : '此預測區間的 K 線尚未收盤，稍後收盤後再點更新即可對照。', m === 0)
        if (m > 0) setTimeout(() => { if ($('note').textContent.includes('已完成驗證')) note() }, 4500)
    } catch (e) { note(e.message, true) }
}
on('fcVerifyBtn', verifyCurrentForecast); on('fcRefreshVerify', verifyCurrentForecast)

on('fcConfigInfo', () => {
    if (!currentFc) return
    const r = currentFc, p = r.params, ver = r.verification, d = decForSource(r.source)
    const tf = r.interval && IV_MAP[r.interval] ? '（' + IV_MAP[r.interval].label + ' K 線）' : ''
    let verHtml = '<p>尚未有已收盤的未來 K 線可對照。</p>'
    if (ver?.metrics) {
        const vm = ver.metrics
        verHtml = '<p>已驗證 ' + ver.matched + ' / ' + ver.total + ' 根（截至 ' + dt(vm.verified_until) + '）<br>平均誤差 ' + fmt(vm.mae, d) + ' · 誤差率 ' + fmt(vm.mape, 2) + '% · 帶內命中 ' + fmt(vm.in_band_pct, 1) + '%' + (vm.dir_acc != null ? ' · 逐根方向勝率 ' + fmt(vm.dir_acc, 1) + '%' : '') + '</p>'
    }
    open('本次未來預測參數',
        '<p>' + esc(r.source) + tf + '<br>' + esc(r.created.replace('T', ' ')) + ' 產生</p>' +
        '<h3>模型與路徑取樣</h3><p>' + modelName(r.model) + ' · ' + device(r.device) + '<br>平行取樣 ' + p.sample_count + ' 條路徑 · 溫度 ' + p.temperature + ' · Top-p ' + p.top_p + '</p>' +
        '<h3>輸入與未來預測範圍</h3><p>輸入最新 ' + p.lookback + ' 根（基準收盤 ' + fmt(r.anchor.close, d) + '）<br>預測未來 ' + p.pred_len + ' 根：' + dt(r.from_time) + ' – ' + dt(r.to_time) + '</p>' +
        '<h3>事後驗證統計</h3>' + verHtml
    )
})

function forecastConfigDialog() {
    const ctx = maxContextFor(settings.model), maxPred = Math.min(240, ctx)
    open('未來預測參數',
        '<div class="formrow"><label for="fcLb">輸入歷史根數（Lookback）<small>預設 100 根，模型上限 ' + ctx + ' 根。NAS100 測試中，輸入越長誤差越大。</small></label><input type="number" id="fcLb" min="20" max="' + ctx + '" value="' + Math.min(settings.fc_lookback, ctx) + '"></div>' +
        '<div class="formrow"><label for="fcPl">未來預測根數<small>建議 12 至 ' + maxPred + ' 根</small></label><input type="number" id="fcPl" min="6" max="' + maxPred + '" value="' + Math.min(settings.fc_pred_len, maxPred) + '"></div>' +
        '<div class="formrow"><label for="fcSam">平行取樣路徑數<small>決定信賴區間帶與多空共識</small></label><select id="fcSam">' + [1, 3, 5, 7, 10].map(n => '<option value="' + n + '"' + (settings.fc_samples === n ? ' selected' : '') + '>' + n + ' 條路徑</option>').join('') + '</select></div>' +
        '<div class="buttons"><button id="fcCfgOnly" class="border">僅儲存</button><button id="fcCfgRun" class="primary">套用並預測未來</button></div>'
    )
    function saveCfg(andRun) {
        settings.fc_lookback = Math.max(20, Math.min(ctx, Math.round(Number($('fcLb').value) || 100)))
        settings.fc_pred_len = Math.max(6, Math.min(maxPred, Math.round(Number($('fcPl').value) || 60)))
        settings.fc_samples = Number($('fcSam').value) || 5
        try { localStorage.setItem(prefs, JSON.stringify(settings)) } catch {}
        modal.close(); renderFcLenBar(); refreshTitle()
        if (andRun) runForecast(true)
    }
    on('fcCfgOnly', () => saveCfg(false)); on('fcCfgRun', () => saveCfg(true))
}

async function ensureModel() {
    const status = await api('model-status')
    if (!status.loaded || status.model_key !== settings.model || status.current_model.device.split(':')[0] !== settings.device) {
        note('正在載入 ' + modelName(settings.model) + '…')
        await api('load-model', {model_key: settings.model, device: settings.device})
    }
}

async function runForecast(fresh = true) {
    if (busy || !ready) return
    busy = true; ++seq; refreshTitle(); window.scrollTo(0, 0)
    const isVest = isVestSource(source), tfSpec = IV_MAP[interval] || IV_MAP['5m']
    try {
        await ensureModel()
        const ctx = maxContextFor(settings.model), lb = Math.min(settings.fc_lookback, ctx), pl = Math.min(settings.fc_pred_len, Math.min(240, ctx))
        const body = {
            lookback: lb, pred_len: pl, temperature: settings.temperature, top_p: settings.top_p,
            sample_count: settings.fc_samples, expected_model: settings.model, expected_device: settings.device, fresh
        }
        if (isVest) {
            body.symbol = symbolId; body.interval = interval
            note(modelName(settings.model) + ' 正在更新 ' + symSpec(symbolId).name + ' (' + tfSpec.label + ') 並推論未來 ' + pl + ' 根（' + settings.fc_samples + ' 條路徑）…')
        } else {
            const file = (await api('data-files')).find(f => f.name === source)
            if (!file) throw Error('找不到本機行情檔案。')
            body.file_path = file.path
            note(modelName(settings.model) + ' 正在推論 ' + source + ' 未來 ' + pl + ' 根（' + settings.fc_samples + ' 條路徑）…')
        }
        const rec = await api('forecast', body)
        history.pushState(null, '', buildUrl('forecast', rec.source, rec.interval || interval, rec.symbol_id || symbolId))
        note(); expandOff(); renderForecast(rec)
        try { forecasts = (await api('forecasts')).forecasts } catch {}
    } catch (e) {
        note(e.message + (currentFc && view === 'forecast' ? ' 畫面保留上一次預測。' : ''), true)
    } finally { busy = false; refreshTitle() }
}

async function restoreForecast(file, id, verify = false) {
    const ticket = ++seq
    try {
        const item = id ? forecasts.find(x => x.id === id) : forecasts.find(x => x.source === file)
        if (!item) { refreshTitle(); return }
        const data = await api('forecasts/' + encodeURIComponent(item.id) + (verify ? '?verify=1' : ''))
        if (ticket !== seq || busy || view !== 'forecast') return
        renderForecast(data)
    } catch (e) { if (ticket === seq) note(e.message, true) }
}

// ==================== Settings, Time Range, Custom Spans, History, Picker ====================
function settingDialog() {
    open('模型與取樣設定',
        '<div class="formrow"><label for="model">模型<small>Mini 上下文 2048；Small / Base 上下文 512</small></label><select id="model"><option value="kronos-mini">Kronos-mini</option><option value="kronos-small">Kronos-small</option><option value="kronos-base">Kronos-base</option></select></div>' +
        '<div class="formrow"><label for="device">運算裝置</label><select id="device"><option value="cuda" ' + (modelStatus?.gpu ? '' : 'disabled') + '>NVIDIA 顯示卡</option><option value="cpu">處理器</option></select></div>' +
        '<div class="formrow"><label for="sample_count">回測取樣次數</label><select id="sample_count">' + [1, 2, 3, 4, 5].map(i => '<option value="' + i + '">' + i + ' 次</option>').join('') + '</select></div>' +
        '<div class="formrow"><label for="fc_samples">未來預測路徑數</label><select id="fc_samples">' + [1, 3, 5, 7, 10].map(i => '<option value="' + i + '">' + i + ' 條路徑</option>').join('') + '</select></div>' +
        '<details><summary>進階取樣參數</summary>' +
        [['temperature', '取樣溫度', 2, '數值越高，每次預測的變化越大。'], ['top_p', '累積機率門檻（Top-p）', 1, '數值越高，取樣時考慮的候選結果越多。']].map(([id, name, max, h]) =>
            '<div class="advanced"><label class="between" for="' + id + '">' + name + '<output id="' + id + 'Val"></output></label><input type="range" min=".1" max="' + max + '" step=".1" id="' + id + '"><small>' + h + '</small></div>'
        ).join('') + '</details>' +
        '<div class="buttons"><button id="defaults" class="border">還原預設</button><button class="primary" id="apply">儲存設定</button></div>'
    )
    function fill(obj) {
        for (const [k, v] of Object.entries(obj)) if ($(k)) { $(k).value = v; if ($(k + 'Val')) text(k + 'Val', Number(v).toFixed(1)) }
    }
    fill(settings)
    for (const k of ['temperature', 'top_p']) $(k).oninput = () => text(k + 'Val', Number($(k).value).toFixed(1))
    on('defaults', () => fill({model: 'kronos-small', device: modelStatus?.gpu ? 'cuda' : 'cpu', temperature: 1, top_p: .9, sample_count: 3, fc_samples: 5}))
    on('apply', () => {
        for (const k of ['model', 'device', 'sample_count', 'fc_samples', 'temperature', 'top_p']) {
            settings[k] = ['device', 'model'].includes(k) ? $(k).value : Number($(k).value)
        }
        const ctx = maxContextFor(settings.model)
        if (settings.lookback > ctx) settings.lookback = ctx
        if (settings.fc_lookback > ctx) settings.fc_lookback = ctx
        try { localStorage.setItem(prefs, JSON.stringify(settings)) } catch {}
        modal.close(); refreshTitle()
        if (view === 'lab') lab.render()
    })
}
on('settings', settingDialog)

async function timeRangeDialog(autoSync = false) {
    const isVest = isVestSource(source), tfSpec = IV_MAP[interval] || IV_MAP['5m']
    open('自選回測時間與長度', '<p>正在載入 ' + esc(sourceName(source) + (isVest ? ' (' + tfSpec.label + ')' : '')) + ' 可用時間區間…</p>')
    try {
        let files = await api('data-files'), file = files.find(f => f.name === source)
        if (isVest && (!file || autoSync)) {
            $('content').innerHTML = '<p>正在從 Vest Markets 同步 ' + esc(symSpec(symbolId).name + ' ' + tfSpec.label) + ' 最新已收盤 K 線…</p>'
            await api('vest-snapshot', {symbol: symbolId, interval})
            files = await api('data-files'); file = files.find(f => f.name === source)
        }
        if (!file) throw Error('找不到行情檔案，請先同步最新行情或選擇其他本機檔案。')
        const payload = await api('load-data', {file_path: file.path})
        if (!modal.open || $('dt').textContent !== '自選回測時間與長度') return
        const d = payload.data_info, times = d.times, msList = times.map(t => Date.parse(t))
        const maxCtx = maxContextFor(settings.model), maxPredCap = Math.min(360, maxCtx)
        if (d.rows < 40) throw Error('有效行情只有 ' + d.rows + ' 根，至少需要 40 根才能回測。')

        let mode = choice && choice.source === source ? 'custom' : 'latest'
        let lb = Math.min(choice?.lookback || settings.lookback, maxCtx, d.rows - 10)
        let pl = Math.min(choice?.pred_len || settings.pred_len, maxPredCap, d.rows - lb)
        if (lb < 20) lb = Math.min(20, d.rows - 10); if (pl < 10) pl = Math.min(10, d.rows - lb)

        const syncBtn = isVest ? '<button id="syncNow" class="border" style="min-height:32px;padding:0 10px;font-size:12px"><i data-i="refresh"></i>同步最新行情</button>' : ''
        $('content').innerHTML =
            '<div class="between" style="gap:8px;flex-wrap:wrap"><small><b>' + esc(sourceName(source) + (isVest ? ' · ' + tfSpec.label : '')) + '</b>　共 ' + d.rows + ' 根<br>可用範圍：' + dtFull(d.start_date) + ' 至 ' + dtFull(d.end_date) + '</small>' + syncBtn + '</div>' +
            '<h3>1. 模型輸入與預測長度</h3>' +
            '<div class="presetrow" id="lenPresets"><button data-lb="380" data-pl="120">標準 380→120</button><button data-lb="180" data-pl="60">短線 180→60</button><button data-lb="100" data-pl="30">超短 100→30</button><button data-lb="420" data-pl="80">長輸入 420→80</button></div>' +
            '<div class="formrow"><label for="inpLb">輸入根數（Lookback）<small>模型上限 ' + maxCtx + ' 根</small></label><input type="number" id="inpLb" min="20" max="' + maxCtx + '" value="' + lb + '"></div>' +
            '<div class="formrow"><label for="inpPl">預測／比對根數<small>建議 10 至 ' + maxPredCap + ' 根</small></label><input type="number" id="inpPl" min="10" max="' + maxPredCap + '" value="' + pl + '"></div>' +
            '<h3>2. 選擇回測時間區間</h3>' +
            '<div class="modebar"><button id="modeLatest" class="' + (mode === 'latest' ? 'on' : '') + '">使用最新區間</button><button id="modeCustom" class="' + (mode === 'custom' ? 'on' : '') + '">自選歷史起訖</button></div>' +
            '<div id="customControls"><div class="daterow"><label>輸入起點<input type="datetime-local" id="pickStart"></label><label>比對終點<input type="datetime-local" id="pickEnd"></label></div><input type="range" id="idxSlider" min="0" max="0" value="0"></div>' +
            '<div class="previewbox" id="rangePreview"></div>' +
            '<div class="buttons"><button id="applyOnly" class="border">僅套用</button><button id="applyAndRun" class="primary">套用並開始回測</button></div>'

        if ($('syncNow')) { $('syncNow').querySelector('i').innerHTML = svg('refresh'); on('syncNow', () => timeRangeDialog(true)) }

        let currentIndex = Math.max(0, d.rows - lb - pl)
        if (choice && choice.source === source && Number.isInteger(choice.index)) currentIndex = Math.min(choice.index, Math.max(0, d.rows - lb - pl))

        function clampLengths() {
            lb = Math.max(20, Math.min(maxCtx, Math.round(Number($('inpLb').value) || 380)))
            pl = Math.max(10, Math.min(maxPredCap, Math.round(Number($('inpPl').value) || 120)))
            if (lb + pl > d.rows) { pl = Math.max(10, Math.min(pl, d.rows - 20)); lb = Math.max(20, d.rows - pl) }
            $('inpLb').value = lb; $('inpPl').value = pl
            const maxIdx = Math.max(0, d.rows - lb - pl)
            $('idxSlider').max = maxIdx
            currentIndex = mode === 'latest' ? maxIdx : Math.max(0, Math.min(maxIdx, currentIndex))
            $('idxSlider').value = currentIndex; updatePreview()
        }
        function updatePreview() {
            const total = lb + pl, maxIdx = Math.max(0, d.rows - total)
            currentIndex = Math.max(0, Math.min(maxIdx, currentIndex))
            const startIdx = currentIndex, inputEndIdx = startIdx + lb - 1, predStartIdx = startIdx + lb, endIdx = startIdx + total - 1
            show('customControls', mode === 'custom')
            $('modeLatest').classList.toggle('on', mode === 'latest'); $('modeCustom').classList.toggle('on', mode === 'custom')
            $('idxSlider').disabled = maxIdx === 0; $('idxSlider').value = currentIndex
            $('pickStart').min = toLocalInput(times[0]); $('pickStart').max = toLocalInput(times[maxIdx]); $('pickStart').value = toLocalInput(times[startIdx])
            $('pickEnd').min = toLocalInput(times[total - 1]); $('pickEnd').max = toLocalInput(times[d.rows - 1]); $('pickEnd').value = toLocalInput(times[endIdx])
            q('#lenPresets button').forEach(b => b.classList.toggle('on', +b.dataset.lb === lb && +b.dataset.pl === pl))
            $('rangePreview').innerHTML = '<div><strong>模型輸入（' + lb + ' 根）：</strong>' + dtFull(times[startIdx]) + ' 至 ' + dtFull(times[inputEndIdx]) + '</div><div><strong>回測比對（' + pl + ' 根）：</strong>' + dtFull(times[predStartIdx]) + ' 至 ' + dtFull(times[endIdx]) + '</div>'
        }
        q('#lenPresets button').forEach(b => { b.onclick = () => { $('inpLb').value = Math.min(+b.dataset.lb, maxCtx); $('inpPl').value = Math.min(+b.dataset.pl, maxPredCap); clampLengths() } })
        $('inpLb').onchange = clampLengths; $('inpPl').onchange = clampLengths
        on('modeLatest', () => { mode = 'latest'; currentIndex = Math.max(0, d.rows - lb - pl); updatePreview() })
        on('modeCustom', () => { mode = 'custom'; updatePreview() })
        $('idxSlider').oninput = () => { mode = 'custom'; currentIndex = Number($('idxSlider').value); updatePreview() }
        $('pickStart').onchange = () => {
            const t = parseFileInput($('pickStart').value); if (!Number.isFinite(t)) return
            let idx = msList.findIndex(ms => ms >= t); if (idx < 0) idx = d.rows - lb - pl
            mode = 'custom'; currentIndex = Math.max(0, Math.min(d.rows - lb - pl, idx)); updatePreview()
        }
        $('pickEnd').onchange = () => {
            const t = parseFileInput($('pickEnd').value); if (!Number.isFinite(t)) return
            let endIdx = -1; for (let i = msList.length - 1; i >= 0; i--) if (msList[i] <= t) { endIdx = i; break }
            if (endIdx < 0) endIdx = lb + pl - 1
            mode = 'custom'; currentIndex = Math.max(0, Math.min(d.rows - lb - pl, endIdx - (lb + pl) + 1)); updatePreview()
        }
        function commit(shouldRun) {
            clampLengths(); settings.lookback = lb; settings.pred_len = pl
            try { localStorage.setItem(prefs, JSON.stringify(settings)) } catch {}
            choice = mode === 'custom' ? {source, index: currentIndex, startTime: times[currentIndex], endTime: times[currentIndex + lb + pl - 1], lookback: lb, pred_len: pl, version: payload.version} : null
            modal.close(); refreshTitle()
            if (shouldRun) run(mode === 'latest' && isVest)
        }
        on('applyOnly', () => commit(false)); on('applyAndRun', () => commit(true)); clampLengths()
    } catch (e) { $('content').innerHTML = '<p>' + esc(e.message) + '</p>' }
}
on('timeRangeBtn', () => timeRangeDialog(false)); on('emptyTimeBtn', () => timeRangeDialog(false))

function customSpanDialog(target) {
    const isLiveChart = target === 'live', isFcChart = target === 'forecast'
    const ctrl = isLiveChart ? feedPlot : isFcChart ? fcPlot : plot
    const bounds = ctrl.getBounds(); if (!bounds) return
    const toVal = ms => isLiveChart ? toLocalInput(ms) : toLocalInput(new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 16))
    const parseVal = str => isLiveChart ? parseTwInput(str) : parseFileInput(str)
    const minStr = toVal(bounds.minTime), maxStr = toVal(bounds.maxTime), fromStr = toVal(bounds.viewFrom), toStr = toVal(bounds.viewTo)
    const titleMap = {live: '自訂即時圖表顯示區間', forecast: '自訂預測圖表顯示區間', backtest: '自訂回測圖表顯示區間'}
    const btnIdMap = {live: 'liveCustomSpan', forecast: 'fcCustomSpan', backtest: 'btCustomSpan'}
    open(titleMap[target],
        '<small>可用時間範圍：' + esc(minStr.replace('T', ' ')) + ' 至 ' + esc(maxStr.replace('T', ' ')) + '</small>' +
        '<div class="daterow" style="margin-top:14px"><label>顯示起點<input type="datetime-local" id="spanFrom" min="' + minStr + '" max="' + maxStr + '" value="' + fromStr + '"></label><label>顯示終點<input type="datetime-local" id="spanTo" min="' + minStr + '" max="' + maxStr + '" value="' + toStr + '"></label></div>' +
        '<div class="presetrow"><button id="jumpFirst">前半段</button><button id="jumpMid">中段</button><button id="jumpLast">後半段</button><button id="jumpAll">完整範圍</button></div>' +
        '<div class="buttons"><button id="spanReset" class="border">重設檢視</button><button id="spanApply" class="primary">套用區間</button></div>'
    )
    const span = bounds.maxTime - bounds.minTime
    on('jumpFirst', () => { $('spanFrom').value = toVal(bounds.minTime); $('spanTo').value = toVal(bounds.minTime + span * .5) })
    on('jumpMid', () => { $('spanFrom').value = toVal(bounds.minTime + span * .25); $('spanTo').value = toVal(bounds.minTime + span * .75) })
    on('jumpLast', () => { $('spanFrom').value = toVal(bounds.minTime + span * .5); $('spanTo').value = toVal(bounds.maxTime) })
    on('jumpAll', () => { $('spanFrom').value = minStr; $('spanTo').value = maxStr })
    on('spanReset', () => {
        modal.close(); $(btnIdMap[target]).classList.remove('on')
        if (isLiveChart) feedPlot.reset(); else if (isFcChart) fcPlot.setFullHist(false); else plot.range(current?.actual_data?.length || 120, false)
    })
    on('spanApply', () => {
        const f = parseVal($('spanFrom').value), t = parseVal($('spanTo').value)
        if (!Number.isFinite(f) || !Number.isFinite(t)) return
        ctrl.setRange(f, t); $(btnIdMap[target]).classList.add('on'); modal.close()
    })
}
on('liveCustomSpan', () => customSpanDialog('live'))
on('btCustomSpan', () => customSpanDialog('backtest'))
on('fcCustomSpan', () => customSpanDialog('forecast'))

on('configInfo', () => {
    const m = current.meta, parsed = parseVestSource(m.source)
    open('本次回測參數',
        '<p>' + esc(m.source) + (parsed ? '（' + IV_MAP[parsed.tf].label + ' K 線）' : '') + '<br>' + esc(m.created.slice(0, 19).replace('T', ' ')) + ' 執行</p>' +
        '<h3>模型與裝置</h3><p>' + modelName(m.model) + ' · ' + device(m.device) + '</p>' +
        '<h3>取樣設定</h3><p>取樣 ' + m.sample_count + ' 次　溫度 ' + m.temperature + '　Top-p ' + m.top_p + '</p>' +
        '<h3>比對區間</h3><p>' + dt(m.from_time) + ' – ' + dt(m.to_time) + '<br>前 ' + m.lookback + ' 根為輸入，後 ' + m.pred_len + ' 根用來比對。</p>'
    )
})

const word = {
    mae: ['平均誤差 (MAE)', '預測收盤價與實際收盤價差值的絕對平均，數值越小代表平均越貼近。'],
    mape: ['平均誤差率 (MAPE)', '絕對誤差除以實際收盤價的平均百分比。'],
    max: ['最大誤差', '比對期間內預測與實際價差最大的一根 K 線。'],
    rmse: ['均方根誤差 (RMSE)', '對較大偏離更敏感的誤差指標。'],
    dirAcc: ['逐根方向勝率', '每根 K 線相較前一根收盤的漲跌方向，模型與實際一致的比例。'],
    bias: ['整體偏差 (Bias)', '預測減實際的平均值。正值代表整體偏高估，負值代表整體偏低估。'],
    fcSignal: ['多空訊號與路徑共識', '結合多條平行路徑期末收漲比例與平均預期漲跌幅。至少要有 20 段不重疊的過去預測，而且誤差與方向命中都明顯優於簡單猜測，才會顯示。'],
    fcTrack: ['模型過去平均誤差', '同一模型、標的、週期與輸入根數中，已有九成以上 K 線收盤的預測，其平均誤差率。時間重疊的預測只計最早的一次，避免同一段行情重複計算。修正推論模式前的舊紀錄也計算在內。'],
    fcNaive: ['假設價格不變的誤差', '同一批預測若改成「價格一直停在基準收盤價」的平均誤差率。模型的誤差要比它低，預測才有參考價值。'],
    fcTrackDir: ['過去方向命中', '預測終點相對基準收盤價的漲跌方向，與真實行情一致的比例。長期約 50% 等同隨機猜測。'],
    fcTarget: ['期末預估目標價', '多條路徑在預測終點的平均收盤價與預期漲跌幅。'],
    fcPeak: ['預測區間最高', '預測期間內平均走勢觸及的最高點與時間。'],
    fcTrough: ['預測區間最低', '預測期間內平均走勢觸及的最低點與時間。'],
    fcBand: ['終點信賴區間', '多條隨機路徑在終點的收盤分佈區間，越寬代表不確定性越高。'],
    fcVerify: ['事後真實行情驗證', '隨著時間過去，自動抓真實已收盤 K 線對照預測準確度與帶內命中率。']
}
q('[data-metric]').forEach(b => {
    b.onclick = () => { const entry = word[b.dataset.metric]; if (entry) open(entry[0], '<p>' + entry[1] + '</p>') }
})

on('openAlerts', createAlerts({
    $, api, open, esc, fmt, dt, modal,
    getContext: () => ({symbolId, interval, symbols: SYMBOLS, intervals: INTERVALS})
}))

on('help', () => open('Kronos 使用指南',
    '<h3>四大工作區</h3><p><b>即時行情</b>：9 個 Vest Markets 熱門永續合約（NAS100 / SPX500 / BTC / ETH / SOL / NVDA / TSLA / AAPL / EUR/USD）與 7 種 K 線週期，內建 VWAP、VWMA、EMA 20/50、BOLL 20 與收盤倒數。<br><b>行情預測</b>：以最新已收盤 K 線平行推論多條路徑，產出未來走勢與信賴區間帶，並自動存檔支援事後真實驗證。<br><b>歷史回測</b>：支援自選歷史起訖時間、自訂輸入／比對長度與逐根方向勝率分析。<br><b>分析實驗室</b>：整合實戰戰績表、模擬策略損益回測（資金曲線）、多模型基準評測、背景自動資料收集器與專屬微調設定產生器。</p>' +
    '<h3>買點提醒</h3><p>點右上角的「提醒」設定價格或技術條件。條件出現時會跳出 Windows 通知，Kronos 服務視窗需保持開啟。</p>' +
    '<h3>快捷鍵</h3><p><code>1–7</code> 切換週期 · <code>T</code> 自選時間／預測參數 · <code>R</code> 更新行情 · <code>F</code> 放大圖表。</p>'
))

function option(title, hint, id, active = false) {
    return '<button class="runrow ' + (active ? 'active' : '') + '" id="' + id + '"><span><strong>' + esc(title) + '</strong><small>' + esc(hint) + '</small></span><i>' + svg(active ? 'check' : 'right') + '</i></button>'
}

let seq = 0
async function restore(file, id) {
    const ticket = ++seq
    try {
        const run = id ? runs.find(x => x.id === id) : runs.find(x => x.source === file)
        if (!run) { refreshTitle(); return }
        const data = await api('run-history/' + encodeURIComponent(run.id))
        if (ticket !== seq || busy || view !== 'backtest') return
        render(data)
    } catch (e) { if (ticket === seq) note(e.message, true) }
}

async function openHistoryDialog(defaultTab = view === 'forecast' ? 'forecast' : 'backtest') {
    let tab = defaultTab
    open('預測與回測紀錄', '<p>正在讀取本機紀錄…</p>')
    try {
        const [fcRes, btRes] = await Promise.all([api('forecasts'), api('run-history')])
        forecasts = fcRes.forecasts || []; runs = btRes.runs || []
        if (!modal.open || $('dt').textContent !== '預測與回測紀錄') return
        function drawTab() {
            const listHtml = tab === 'forecast'
                ? (forecasts.length ? '<small>最近 ' + forecasts.length + ' 筆未來行情預測，點擊載入並自動對照最新真實行情。</small>' + forecasts.map((r, i) => {
                    const p = parseVestSource(r.source), tf = r.interval || p?.tf, s = r.summary || {}
                    const sigTxt = !r.signal_reliable ? '預期' : s.signal === 'bullish' ? '偏多 ▲' : s.signal === 'bearish' ? '偏空 ▼' : '盤整'
                    const pctTxt = s.change_pct != null ? (s.change_pct >= 0 ? '+' : '') + fmt(s.change_pct, 2) + '%' : ''
                    const verTxt = r.verified_matched > 0 ? ' · 已驗證 ' + r.verified_matched + '/' + r.verified_total + ' (帶內 ' + fmt(r.verified_in_band, 0) + '%)' : ' · 待驗證'
                    return option(dt(r.created) + r.created.slice(16, 19) + ' · ' + sourceName(r.source) + (tf ? ' (' + tf + ')' : '') + ' · ' + sigTxt + ' ' + pctTxt, modelName(r.model) + ' · ' + r.lookback + '→未來 ' + r.pred_len + ' 根 (' + r.sample_count + '路徑)' + verTxt, 'fcPast' + i, currentFc?.id === r.id)
                }).join('') : '<p>尚無未來行情預測紀錄。</p>')
                : (runs.length ? '<small>最近 ' + runs.length + ' 筆歷史回測，依執行時間排列。</small>' + runs.map((r, i) => {
                    const p = parseVestSource(r.source), tf = r.interval || p?.tf
                    const dirStr = r.dir_acc != null ? ' · 方向 ' + fmt(r.dir_acc, 1) + '%' : ''
                    return option(dt(r.created) + r.created.slice(16, 19) + ' · ' + sourceName(r.source) + (tf ? ' (' + tf + ')' : ''), modelName(r.model) + ' · ' + r.lookback + '→' + r.pred_len + ' · MAE ' + fmt(r.mae, decForSource(r.source)) + dirStr, 'past' + i, current?.meta.id === r.id)
                }).join('') : '<p>尚無歷史回測紀錄。</p>')
            $('content').innerHTML = '<div class="histtabs"><button id="tabFc" class="' + (tab === 'forecast' ? 'on' : '') + '">未來預測紀錄 (' + forecasts.length + ')</button><button id="tabBt" class="' + (tab === 'backtest' ? 'on' : '') + '">歷史回測紀錄 (' + runs.length + ')</button></div>' + listHtml
            on('tabFc', () => { tab = 'forecast'; drawTab() }); on('tabBt', () => { tab = 'backtest'; drawTab() })
            if (tab === 'forecast') {
                forecasts.forEach((r, i) => on('fcPast' + i, async () => {
                    modal.close(); note(); view = 'forecast'; source = r.source
                    const p = parseVestSource(r.source); if (p) { symbolId = p.sym; interval = p.tf }
                    currentFc = null; history.pushState(null, '', buildUrl('forecast', source, interval, symbolId))
                    refreshTitle(); await restoreForecast(source, r.id, true); window.scrollTo(0, 0)
                }))
            } else {
                runs.forEach((r, i) => on('past' + i, async () => {
                    modal.close(); note(); view = 'backtest'; source = r.source
                    const p = parseVestSource(r.source); if (p) { symbolId = p.sym; interval = p.tf }
                    choice = null; current = null; history.pushState(null, '', buildUrl('backtest', source, interval, symbolId))
                    refreshTitle(); await restore(source, r.id); window.scrollTo(0, 0)
                }))
            }
        }
        drawTab()
    } catch (e) { text('content', e.message) }
}
on('openHistory', () => openHistoryDialog()); on('fcOpenList', () => openHistoryDialog('forecast')); on('fcEmptyHistory', () => openHistoryDialog('forecast'))

on('options', () => {
    const tfLabel = (IV_MAP[interval] || IV_MAP['5m']).label
    if (view === 'forecast') {
        open('未來預測選項',
            option('更新行情並預測未來', '同步最新 ' + symSpec(symbolId).name + ' ' + tfLabel + ' 已收盤行情再預測未來 ' + settings.fc_pred_len + ' 根。', 'fcFresh') +
            option('使用本機行情直接預測', '不重新抓行情，直接以目前本機最新資料預測未來。', 'fcCached') +
            option('調整輸入根數 / 預測長度 / 路徑數', '自訂 Lookback、未來預測根數與信賴區間路徑數。', 'fcCfg') +
            option('前往分析實驗室（實戰戰績 / 策略損益）', '檢視歷史預測戰績、策略損益與多模型評測。', 'fcToLab')
        )
        on('fcFresh', () => { modal.close(); runForecast(true) })
        on('fcCached', () => { modal.close(); runForecast(false) })
        on('fcCfg', forecastConfigDialog)
        on('fcToLab', () => { modal.close(); switchView('lab') })
        return
    }
    open('回測與預測方式',
        option('更新並回測最新區間', '抓取最新 ' + symSpec(symbolId).name + ' ' + tfLabel + ' 已收盤行情並回測。', 'fresh') +
        option('前往「行情預測」預測未來走勢', '以最新已收盤 K 線預測未來尚未發生的行情與信賴區間。', 'toFcOpt') +
        option('自選歷史時間與長度', '指定歷史起訖日期時間，並自訂輸入根數與預測根數。', 'pickTime') +
        option('使用本機已儲存行情', '保留目前的 CSV，不重新抓取並直接重跑。', 'cached') +
        option('模型與取樣設定', '變更模型、運算裝置與取樣參數。', 'adjust')
    )
    on('fresh', () => { modal.close(); choice = null; run(true) })
    on('toFcOpt', () => { modal.close(); switchView('forecast'); runForecast(true) })
    on('pickTime', () => timeRangeDialog(false))
    on('cached', () => { modal.close(); run(false) })
    on('adjust', settingDialog)
})

on('pick', () => {
    const isVest = isVestSource(source)
    open('選擇交易標的與資料來源',
        '<h3>Vest Markets 即時永續合約</h3><div class="symgrid">' +
        SYMBOLS.map(s => '<button class="symcard ' + (isVest && symbolId === s.id ? 'on' : '') + '" data-pick-sym="' + s.id + '"><strong>' + esc(s.name) + '</strong><small>' + esc(s.cat) + '</small></button>').join('') +
        '</div><h3>本機自訂行情</h3>' +
        option('本機 CSV / Feather 檔案', '使用範例或 data 資料夾內的自訂行情檔進行預測或回測。', 'localOpt', !isVest)
    )
    q('[data-pick-sym]').forEach(b => {
        b.onclick = () => { modal.close(); switchSymbol(b.dataset.pickSym) }
    })
    on('localOpt', localDialog)
})

async function localDialog() {
    open('選擇本機資料', '<p>讀取本機行情檔…</p>')
    try {
        const files = (await api('data-files')).filter(f => !isVestSource(f.name))
        if (!modal.open || $('dt').textContent !== '選擇本機資料') return
        if (!files.length) throw Error('請先將 CSV 檔放入 Kronos 的 data 資料夾。')
        $('content').innerHTML = '<label for="localPick">行情檔案</label><select id="localPick"></select><div id="fileDetails"></div><div class="buttons"><button id="localCustom" class="border" disabled>自選時間回測</button><button id="localFc" class="border accent" disabled>預測未來走勢</button><button id="localUse" class="primary" disabled>直接回測</button></div>'
        const sel = $('localPick')
        files.forEach(f => sel.add(new Option(f.name + ' · ' + f.size, f.name)))
        if (files.some(f => f.name === source)) sel.value = source
        async function preview() {
            const f = files.find(f => f.name === sel.value)
            $('localUse').disabled = $('localCustom').disabled = $('localFc').disabled = true; text('fileDetails', '正在讀取…')
            try {
                const data = await api('load-data', {file_path: f.path}), d = data.data_info
                if (!modal.open || !$('fileDetails') || sel.value !== f.name) return
                if (d.rows < 40) throw Error('有效行情只有 ' + d.rows + ' 根，至少需要 40 根。')
                $('fileDetails').innerHTML = '<div class="previewbox"><div><strong>筆數：</strong>' + d.rows + ' 根（偵測週期：' + esc(d.timeframe) + '）</div><div><strong>時間範圍：</strong>' + dtFull(d.start_date) + ' 至 ' + dtFull(d.end_date) + '</div></div>'
                $('localUse').disabled = $('localCustom').disabled = $('localFc').disabled = false
            } catch (e) { if ($('fileDetails') && sel.value === f.name) text('fileDetails', e.message) }
        }
        sel.onchange = preview
        on('localUse', () => { source = sel.value; choice = null; current = null; view = 'backtest'; modal.close(); history.pushState(null, '', '/'); refreshTitle(); run(false) })
        on('localCustom', () => { source = sel.value; choice = null; current = null; view = 'backtest'; history.pushState(null, '', '/'); refreshTitle(); timeRangeDialog(false) })
        on('localFc', () => { source = sel.value; choice = null; currentFc = null; view = 'forecast'; modal.close(); history.pushState(null, '', buildUrl('forecast', source, interval, symbolId)); refreshTitle(); runForecast(false) })
        await preview()
    } catch (e) { text('content', e.message) }
}

async function run(fresh = true) {
    if (busy || !ready) return
    busy = true; ++seq; refreshTitle(); window.scrollTo(0, 0)
    const isVest = isVestSource(source), activeChoice = choice && choice.source === source ? choice : null
    const lookback = activeChoice?.lookback || settings.lookback, predLen = activeChoice?.pred_len || settings.pred_len
    try {
        if (isVest && fresh && !activeChoice) {
            note('正在更新 ' + symSpec(symbolId).name + ' (' + (IV_MAP[interval]?.label || interval) + ') 已收盤行情…')
            await api('vest-snapshot', {symbol: symbolId, interval})
        }
        note('檢查回測區間與模型…')
        let file = (await api('data-files')).find(f => f.name === source)
        if (!file && isVest) {
            note('尚無本機 ' + symSpec(symbolId).name + ' ' + interval + ' 檔案，正在同步最新行情…')
            await api('vest-snapshot', {symbol: symbolId, interval})
            file = (await api('data-files')).find(f => f.name === source)
        }
        if (!file) throw Error('找不到行情檔案，請先更新行情或選擇其他檔案。')
        const payload = await api('load-data', {file_path: file.path}), info = payload.data_info
        if (activeChoice?.version && activeChoice.version !== payload.version) {
            const relocated = info.times.indexOf(activeChoice.startTime)
            if (relocated >= 0 && relocated + lookback + predLen <= info.rows) { activeChoice.index = relocated; activeChoice.version = payload.version }
            else { choice = null; throw Error('行情檔案已變更，請重新打開「自選時間」確認區間。') }
        }
        const effLookback = Math.min(lookback, maxContextFor(settings.model))
        const effPredLen = Math.min(predLen, Math.min(360, maxContextFor(settings.model)))
        const index = activeChoice ? activeChoice.index : (info.rows - effLookback - effPredLen)
        if (index < 0 || index + effLookback + effPredLen > info.rows) throw Error('資料筆數不足（目前 ' + info.rows + ' 根，需要 ' + (effLookback + effPredLen) + ' 根）。')
        await ensureModel()
        note(modelName(settings.model) + ' 正在回測 ' + dt(info.times[index + effLookback]) + ' 至 ' + dt(info.times[index + effLookback + effPredLen - 1]) + '（輸入 ' + effLookback + ' → 比對 ' + effPredLen + '，取樣 ' + settings.sample_count + ' 次）…')
        const d = await api('predict', {
            file_path: file.path, lookback: effLookback, pred_len: effPredLen, start_date: info.times[index],
            temperature: settings.temperature, top_p: settings.top_p, sample_count: settings.sample_count,
            version: payload.version, expected_model: settings.model, expected_device: settings.device
        })
        if (d.actual_data.length !== effPredLen || d.prediction_results.length !== effPredLen) throw Error('比對時間未對齊，請重新載入行情。')
        const hist = JSON.parse(d.chart).data[0]
        const history_data = hist.x.map((t, i) => ({timestamp: t, open: hist.open[i], high: hist.high[i], low: hist.low[i], close: hist.close[i]}))
        const meta = {
            ...settings, id: d.run_id,
            created: d.run_id ? d.run_id.replace(/^prediction_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2}).*$/, '$1-$2-$3T$4:$5:$6') : new Date(Date.now() + TW_OFFSET).toISOString().slice(0, 19),
            source, symbol_id: symFromSource(source), interval: tfFromSource(source), lookback: effLookback, pred_len: effPredLen,
            from_time: d.actual_data[0].timestamp, to_time: d.actual_data.at(-1).timestamp
        }
        if (view !== 'backtest') history.pushState(null, '', buildUrl('backtest', source, interval, symbolId))
        note(); expandOff()
        render({actual_data: d.actual_data, prediction_results: d.prediction_results, history_data, meta})
        try { runs = (await api('run-history')).runs } catch {}
    } catch (e) { note(e.message + (current && view === 'backtest' ? ' 畫面保留上一次結果。' : ''), true) }
    finally { busy = false; refreshTitle() }
}
on('run', () => { if (view === 'forecast') runForecast(true); else run(!choice) })
on('emptyRun', () => run(!choice)); on('fcEmptyRun', () => runForecast(true))

// ==================== Live Chart ====================
const feedPlot = makeLive($('liveCanvas'), ({bar: b, n, skip}) => {
    if (!feed || !b) return
    const step = feed.step_ms || 300_000, daily = step >= 86_400_000, diff = b.cl - b.o
    const dec = Math.max(feed.decimals ?? 2, 2), decO = Math.max(dec, 3)
    const stamp = daily ? new Date(b.t + TW_OFFSET).toISOString().slice(0, 10).replaceAll('-', '/') : local(b.t).slice(0, 11)
    $('ohlc').innerHTML =
        '<span>' + stamp + ' · ' + (b.t + step <= feed.received ? '已收盤' : '未收盤') + '</span>' +
        ['開', '高', '低', '收'].map((key, i) => '<span>' + key + '<b>' + fmt([b.o, b.h, b.l, b.cl][i], decO) + '</b></span>').join('') +
        '<span style="color:' + (diff >= 0 ? 'var(--cyan)' : 'var(--rose)') + '">' + (diff >= 0 ? '+' : '') + fmt(diff, decO) + '</span>'
    for (const [key, num, dc] of [['vwap', b.wap, dec], ['vwma', b.ma, dec], ['ema20', b.ema20, dec], ['ema50', b.ema50, dec], ['volume', b.v, 3]]) {
        const el = $(key); if (el) text(key, el.parentElement.classList.contains('on') ? fmt(num, dc) : '')
    }
    const bollEl = $('boll')
    if (bollEl) text('boll', bollEl.parentElement.classList.contains('on') && b.bbUp != null ? fmt(b.bbUp, dec) + ' / ' + fmt(b.bbDn, dec) : '')
    q('#liveSpans button').forEach(btn => btn.classList.toggle('on', !skip && Math.min(feed.bars.length, +btn.dataset.n) === n))
})
on('latest', () => { $('liveCustomSpan').classList.remove('on'); feedPlot.reset() })
q('[data-line]').forEach(b => {
    b.onclick = () => { const active = b.classList.toggle('on'); b.setAttribute('aria-pressed', active); feedPlot.toggle(b.dataset.line, active) }
})

function updateCountdown() {
    if (view !== 'live' || !feed?.bars?.length) { show('countdown', false); return }
    const step = feed.step_ms || 300_000, last = feed.bars.at(-1), rem = Math.floor((last[0] + step - Date.now()) / 1000)
    if (rem <= 0) { text('countdown', '即將收盤'); show('countdown', true); return }
    const hrs = Math.floor(rem / 3600), mins = Math.floor((rem % 3600) / 60), secs = rem % 60, pad = x => String(x).padStart(2, '0')
    text('countdown', (hrs > 0 ? pad(hrs) + ':' : '') + pad(mins) + ':' + pad(secs) + ' 後收盤')
    show('countdown', true)
}
setInterval(updateCountdown, 1000)

function clearLiveQuote() {
    feed = null; feedOK = false
    feedPlot.clear()
    text('price', '—')
    for (const id of ['priceMove', 'ohlc', 'liveStamp', 'vwap', 'vwma', 'ema20', 'ema50', 'boll', 'volume']) text(id, '')
    show('countdown', false)
    q('#liveSpans button, #liveCustomSpan').forEach(btn => btn.classList.remove('on'))
    const label = symSpec(symbolId).name + ' ' + IV_MAP[interval].label
    text('state', '載入 ' + label + ' 行情中')
    $('state').classList.remove('bad')
    $('liveCanvas').setAttribute('aria-label', label + ' 即時 K 線。拖曳平移，滾輪縮放，雙擊重設。')
    refreshTitle()
}

async function refreshFeed(force = false) {
    if (view !== 'live' || busy) return
    if (pendingFeed?.symbolId === symbolId && pendingFeed.interval === interval) return
    if (feed?.symbol_id !== symbolId || feed.interval !== interval) clearLiveQuote()
    // A → B → A can have two A requests in flight. Only the newest owns the UI.
    const req = {symbolId, interval}
    const isCurrent = () => pendingFeed === req && view === 'live' && !busy && req.interval === interval && req.symbolId === symbolId
    pendingFeed = req; $('refresh').disabled = true
    try {
        const d = await api('vest-bars?symbol=' + encodeURIComponent(req.symbolId) + '&interval=' + encodeURIComponent(req.interval) + (force ? '&force=1' : ''))
        if (!isCurrent()) return
        if (d.symbol_id !== req.symbolId || d.interval !== req.interval) throw Error('行情標的或週期不符')
        const b = d.bars, last = b.at(-1), step = d.step_ms || 300_000, dec = Math.max(d.decimals ?? 2, 3)
        const stale = d.received - last[0] >= Math.max(step * 2, 600_000)
        const prior = b.find(r => r[0] === last[0] - 86_400_000) || (b.length > 1 ? b[b.length - 2] : null)
        const priorLabel = b.some(r => r[0] === last[0] - 86_400_000) ? '24 小時 ' : '前一根 '
        feed = d; feedOK = !stale && b.filter(v => v[0] + step <= d.received).length >= 40
        text('state', stale ? '行情延遲' : last[0] + step > d.received ? '未收盤' : '已收盤')
        $('state').classList.toggle('bad', stale)
        text('price', fmt(last[4], dec))
        const ch = prior ? (last[4] / prior[4] - 1) * 100 : null
        text('priceMove', prior ? priorLabel + (ch >= 0 ? '+' : '') + fmt(ch) + '%' : '')
        $('priceMove').style.color = ch >= 0 ? 'var(--cyan)' : 'var(--rose)'
        text('liveStamp', local(feed.received) + ' 更新')
        feedPlot.update(feed); updateCountdown()
        if (!feedOK) note('缺少足夠的已收盤行情，暫停一鍵回測。', true)
        else if ($('note').dataset.feed) note()
        $('note').dataset.feed = feedOK ? '' : 'error'
    } catch {
        if (!isCurrent()) return
        feedOK = false; text('state', '連線中斷'); $('state').className = 'bad'
        note('無法取得最新行情，稍後會自動重試。' + (feed ? '目前保留上次更新的資料。' : ''), true)
        $('note').dataset.feed = 'error'
    } finally {
        if (pendingFeed === req) {
            pendingFeed = null; $('refresh').disabled = false; refreshTitle()
        }
    }
}
on('refresh', () => refreshFeed(true))
document.addEventListener('visibilitychange', () => { if (!document.hidden && view === 'live') refreshFeed() })

async function boot() {
    renderTfBar(); renderLiveSpans(); renderFcLenBar(); scheduleLivePolling(); refreshTitle()
    if (view === 'live') refreshFeed()
    try {
        const [status, rec, fcRec] = await Promise.all([api('model-status'), api('run-history'), api('forecasts')])
        modelStatus = status
        if (status.dashboard !== 10) {
            note('畫面和服務版本不同，請關閉舊版 Kronos 服務視窗，再執行 start_kronos.bat。', true)
            return
        }
        if (status.symbols?.length) {
            SYMBOLS = status.symbols
            SYM_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]))
        }
        runs = rec.runs || []; forecasts = fcRec.forecasts || []
        let stored; try { stored = JSON.parse(localStorage.getItem(prefs)) } catch {}
        settings.model = status.model_key || 'kronos-small'
        if (stored) {
            if (['kronos-small', 'kronos-base', 'kronos-mini'].includes(stored.model)) settings.model = stored.model
            if (stored.temperature >= .1 && stored.temperature <= 2) settings.temperature = stored.temperature
            if (stored.top_p >= .1 && stored.top_p <= 1) settings.top_p = stored.top_p
            if (Number.isInteger(stored.sample_count) && stored.sample_count >= 1 && stored.sample_count <= 5) settings.sample_count = stored.sample_count
            if (stored.device === 'cpu') settings.device = 'cpu'
            if (Number.isInteger(stored.lookback) && stored.lookback >= 20 && stored.lookback <= 2048) settings.lookback = stored.lookback
            if (Number.isInteger(stored.pred_len) && stored.pred_len >= 10 && stored.pred_len <= 360) settings.pred_len = stored.pred_len
            // 380 saved before fc_rev 2 was the old default, not a choice.
            const oldDefault = stored.fc_rev !== 2 && stored.fc_lookback === 380
            if (!oldDefault && Number.isInteger(stored.fc_lookback) && stored.fc_lookback >= 20 && stored.fc_lookback <= 2048) settings.fc_lookback = stored.fc_lookback
            if (Number.isInteger(stored.fc_pred_len) && stored.fc_pred_len >= 6 && stored.fc_pred_len <= 240) settings.fc_pred_len = stored.fc_pred_len
            if (Number.isInteger(stored.fc_samples) && stored.fc_samples >= 1 && stored.fc_samples <= 10) settings.fc_samples = stored.fc_samples
        }
        if (!status.gpu) settings.device = 'cpu'
        ready = true; renderFcLenBar()
        if (view === 'backtest') await restore(source)
        else if (view === 'forecast') await restoreForecast(source, null, true)
        else if (view === 'lab') await lab.activate()
        else if (view === 'strategy') await strategy.activate()
    } catch (e) { note(e.message, true) }
    refreshTitle()
}
boot()
