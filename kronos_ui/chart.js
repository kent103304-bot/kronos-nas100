// Backtest comparison chart with dynamic timeframe ticks, direction feedback, and custom display ranges.
const mint = '#4ddfc1', lilac = '#b29aff', grey = '#91a0b6', rose = '#ff8997'
const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
const format = (n, d = 2) => n == null ? '—' : n.toLocaleString('en-US', {minimumFractionDigits: d, maximumFractionDigits: d})
const short = t => t.slice(5, 16).replace('T', ' ').replace('-', '/')
const parseTs = t => Date.parse(t.includes('T') ? t : t.replace(' ', 'T'))

function detectStep(rows) {
    const diffs = []
    for (let i = 1; i < Math.min(rows.length, 40); i++) {
        const d = rows[i].ms - rows[i - 1].ms
        if (d > 0) diffs.push(d)
    }
    if (!diffs.length) return 300_000
    diffs.sort((a, b) => a - b)
    return diffs[Math.floor(diffs.length / 2)]
}

export function compare(canvas, tip, report) {
    const g = canvas.getContext('2d')
    let data = [], k = 0, n = 120, end = 0, mode = 'line', A = true, P = true
    let hover = null, drag = null, grid, all = false, precision = 2, stepMs = 300_000

    function set(run) {
        const history = run.history_data || [], pred = run.prediction_results
        k = history.length
        data = history.concat(run.actual_data).map((a, i) => ({
            a, p: pred[i - k], t: a.timestamp, ms: parseTs(a.timestamp)
        }))
        stepMs = detectStep(data)
        const srcName = String(run.meta.source || '')
        precision = srcName.includes('EURUSD') ? 5 : srcName.includes('SOL') ? 3 : srcName.startsWith('Vest_') ? 2 : 4
        n = data.length - k
        end = data.length
        all = false
        hover = null
        A = P = true
        draw()
    }

    function draw() {
        const w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h || !data.length) return
        const ratio = window.devicePixelRatio || 1
        if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
            canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio)
        }
        g.setTransform(ratio, 0, 0, ratio, 0, 0); g.clearRect(0, 0, w, h)
        const min = all ? 0 : k
        n = clamp(n, 4, data.length - min)
        end = clamp(end, min + n, data.length)
        const start = end - n, slice = data.slice(start, end)
        const left = 9, right = w - (w < 430 ? 68 : 86), top = 15, bottom = h - 32
        const width = right - left, unit = width / n
        const fmt = v => format(v, precision)
        const xx = i => left + (i + .5) * unit
        const candles = mode === 'candle'
        const daily = stepMs >= 86_400_000

        const vs = []
        for (const {a, p} of slice) {
            for (const s of [(A || !p) && a, P && p]) {
                if (s) vs.push(...(candles ? [s.low, s.high, s.open, s.close] : [s.close]))
            }
        }
        const lo = Math.min(...vs), hi = Math.max(...vs)
        const span = hi - lo || Math.abs(hi) * .001 || 1
        const lower = lo - .09 * span, upper = hi + .09 * span
        const yy = v => top + (bottom - top) * (upper - v) / (upper - lower)
        grid = {left, unit, right, start, bottom}

        function text(msg, x, y, col = grey, align = 'left', font = '12px "Segoe UI","Microsoft JhengHei",sans-serif') {
            g.fillStyle = col; g.font = font; g.textBaseline = 'middle'; g.textAlign = align; g.fillText(msg, x, y)
        }
        function line(x, y, x2, y2, col, thick = 1, dash = []) {
            g.setLineDash(dash); g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2)
            g.lineWidth = thick; g.strokeStyle = col; g.stroke(); g.setLineDash([])
        }

        const step = (upper - lower) / Math.max(3, Math.floor((bottom - top) / 43))
        const base = 10 ** Math.floor(Math.log10(step))
        const inc = ([1, 2, 2.5, 4, 5, 10].find(m => m * base >= step) || 10) * base
        const tags = []
        const last = slice.at(-1)
        if (A || !last.p) tags.push({c: last.p ? mint : grey, v: last.a.close, y: yy(last.a.close)})
        if (P && last.p) tags.push({c: lilac, v: last.p.close, y: yy(last.p.close)})
        tags.sort((a, b) => a.y - b.y)
        if (tags.length > 1 && tags[1].y - tags[0].y < 24) {
            tags[0].y = clamp((tags[1].y + tags[0].y) / 2 - 12, 12, bottom - 23)
            tags[1].y = tags[0].y + 24
        }
        for (let j = Math.ceil(lower / inc); j * inc < upper; j++) {
            const y = Math.round(yy(j * inc)) + .5
            line(left, y, right, y, '#25303d')
            if (tags.every(o => Math.abs(o.y - y) > 19)) text(fmt(j * inc), w - 4, y, grey, 'right')
        }

        const labels = Math.max(2, Math.floor(width / (daily ? 82 : 76)))
        const stride = [1, 2, 3, 4, 6, 10, 12, 18, 24, 36, 48, 72, 96, 144, 288].find(x => x >= n / labels) || n
        const stepMin = Math.round(stepMs / 60_000)
        const regular = !daily && stepMin > 0 && slice.length > 1 &&
            Math.abs((slice.at(-1).ms - slice[0].ms) - (n - 1) * stepMs) < stepMs
        let prevDay = '', prevLabel = -100
        for (let i = 0; i < n; i++) {
            const date = short(slice[i].t), day = date.slice(0, 5), x = Math.round(xx(i)) + .5
            const mins = Number(date.slice(6, 8)) * 60 + Number(date.slice(9, 11))
            const pick = regular ? (mins % (stepMin * stride) === 0) : (i % stride === 0)
            if (!pick) continue
            const tick = daily
                ? day
                : (day !== prevDay && prevDay !== '' ? day + ' ' + date.slice(6) : date.slice(6))
            if (x - prevLabel < (tick.length > 6 ? 78 : 56)) continue
            line(x, top, x, bottom, '#202936', 1, [2, 4])
            text(tick, x, h - 13, grey, x < 24 ? 'left' : 'center')
            prevDay = day; prevLabel = x
        }

        if (k > start) {
            const split = xx(Math.min(n, k - start) - .5)
            g.fillStyle = '#8798ac0c'; g.fillRect(left, top, split - left, bottom - top)
            if (split - left > 85) text('歷史輸入', left + 10, top + 5)
            if (k < end) {
                line(split, top, split, bottom, '#71829b', 1, [4, 5])
                if (right - split > 75) text('回測區間', split + 9, top + 5)
            }
        }

        function path(points, col, shade, dash) {
            if (!points.length) return
            g.beginPath(); points.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y))
            g.lineWidth = col === grey ? 1.45 : 2; g.strokeStyle = col; g.lineJoin = 'round'
            g.setLineDash(dash ? [6, 5] : []); g.stroke(); g.setLineDash([])
            if (shade) {
                g.lineTo(points.at(-1)[0], bottom); g.lineTo(points[0][0], bottom); g.closePath()
                const fill = g.createLinearGradient(0, top, 0, bottom)
                fill.addColorStop(0, col + '2b'); fill.addColorStop(1, col + '01')
                g.fillStyle = fill; g.fill()
            }
            if (points.at(-1)[0] === xx(n - 1)) {
                g.beginPath(); g.arc(...points.at(-1), 3.5, 0, Math.PI * 2); g.fillStyle = col; g.fill()
            }
        }
        function candle(row, x, size, color) {
            const up = row.close > row.open, s = Math.max(.8, size)
            const y = Math.min(yy(row.open), yy(row.close))
            const height = Math.max(1, Math.abs(yy(row.open) - yy(row.close)))
            line(x, yy(row.high), x, yy(row.low), color)
            g.fillStyle = color; g.fillRect(x - s / 2, y, s, height)
            if (up && s > 3 && height > 2) {
                g.fillStyle = '#10151e'; g.fillRect(x - s / 2 + 1, y + 1, s - 2, height - 2)
            }
        }

        const hist = [], act = [], pred = []
        slice.forEach(({a, p}, i) => {
            const x = xx(i)
            if (candles) {
                const pair = A && P && p, shift = pair ? unit * .22 : 0, size = unit * (pair ? .36 : .64)
                if (A || !p) candle(a, x - shift, size, p ? mint : grey)
                if (P && p) candle(p, x + shift, size, lilac)
            } else {
                if (!p) hist.push([x, yy(a.close)])
                if (p && A) act.push([x, yy(a.close)])
                if (p && P) pred.push([x, yy(p.close)])
            }
        })
        if (!candles) {
            if (hist.length) {
                if (act.length) act.unshift(hist.at(-1))
                if (pred.length) pred.unshift(hist.at(-1))
            }
            path(hist, grey, false, false)
            path(act, mint, true, false)
            path(pred, lilac, !A, true)
        }

        tags.forEach(({c, v, y}) => {
            const txt = fmt(v)
            g.font = '600 12px "Segoe UI"'
            const dw = Math.ceil(g.measureText(txt).width) + 12
            g.fillStyle = c + '22'; g.beginPath(); g.roundRect(w - dw, y - 10, dw, 20, 4); g.fill()
            text(txt, w - 6, y, c, 'right', '600 12px "Segoe UI"')
        })

        const ix = hover === null ? n - 1 : clamp(hover - start, 0, n - 1), bar = slice[ix]
        tip.hidden = hover === null
        if (!tip.hidden) {
            const x = xx(ix)
            line(x, 4, x, bottom, '#9ba9bdac', 1, [3, 4])
            for (const [b, col] of [[A || !bar.p ? bar.a : null, bar.p ? mint : grey], [P ? bar.p : null, lilac]]) {
                if (b) {
                    g.beginPath(); g.arc(x, yy(b.close), 4, 0, Math.PI * 2)
                    g.fillStyle = col; g.fill(); g.strokeStyle = '#0d151e'; g.lineWidth = 1.5; g.stroke()
                }
            }
            const row = (title, val, col) => '<div><span>' + title + '</span><b style="color:' + col + '">' + val + '</b></div>'
            const info = (s, label, col) => row(label, fmt(s.close), col) +
                (candles ? row('開 / 高 / 低', [s.open, s.high, s.low].map(fmt).join(' / '), col) : '')
            let extra = ''
            if (bar.p) {
                const diff = bar.p.close - bar.a.close
                extra += row('差值', (diff > 0 ? '+' : '') + fmt(diff), diff >= 0 ? lilac : rose)
                extra += row('絕對誤差', fmt(Math.abs(diff)), '#fff')
                const absIdx = start + ix
                if (absIdx > k && data[absIdx - 1]?.p) {
                    const prev = data[absIdx - 1]
                    const da = bar.a.close - prev.a.close
                    const dp = bar.p.close - prev.p.close
                    const hit = (da > 0 && dp > 0) || (da < 0 && dp < 0) || (da === 0 && dp === 0)
                    extra += row('單步方向', hit ? '同向 ✓' : '反向 ✕', hit ? mint : rose)
                }
            }
            tip.innerHTML = '<div class="t"></div>' + info(bar.a, bar.p ? '實際收盤' : '歷史收盤', mint) +
                (bar.p ? info(bar.p, '預測收盤', lilac) + extra : '')
            tip.firstChild.textContent = daily ? bar.t.slice(0, 10) : bar.t.slice(0, 16).replace('T', ' ')
            tip.style.left = clamp(x + tip.offsetWidth + 18 > w ? x - tip.offsetWidth - 14 : x + 14, 0, w - tip.offsetWidth) + 'px'
            tip.style.top = '5px'
        }
        report({
            bar, k, n, all, from: slice[0].t, to: last.t,
            hover: hover !== null, end: end === data.length, A, P, mode, stepMs
        })
    }

    const loc = e => e.clientX - canvas.getBoundingClientRect().left
    function inspect(e) {
        if (!grid) return
        hover = grid.start + clamp(Math.floor((loc(e) - grid.left) / grid.unit), 0, n - 1)
        draw()
    }
    canvas.onpointerdown = e => {
        if (!grid) return
        drag = {x: loc(e), end}
        canvas.setPointerCapture(e.pointerId)
        inspect(e)
    }
    canvas.onpointermove = e => {
        if (!grid) return
        if (drag && Math.abs(loc(e) - drag.x) > 5 && n < data.length - (all ? 0 : k)) {
            hover = null
            end = drag.end - Math.round((loc(e) - drag.x) / grid.unit)
            draw()
        } else inspect(e)
    }
    canvas.onpointerup = canvas.onpointercancel = () => { drag = null }
    canvas.onpointerleave = e => { if (e.pointerType === 'mouse') { hover = null; drag = null; draw() } }

    function zoom(f, x) {
        if (!grid) return
        const old = n
        n = clamp(Math.round(n * f), 6, data.length - (all ? 0 : k))
        end += Math.round((n - old) * (1 - clamp((x - grid.left) / (grid.right - grid.left), 0, 1)))
        hover = null
        draw()
    }
    canvas.addEventListener('wheel', e => {
        if (!grid || e.ctrlKey) return
        e.preventDefault()
        zoom(e.deltaY < 0 ? .82 : 1.22, loc(e))
    }, {passive: false})

    function range(size, context = false) {
        all = context && k > 0
        n = all ? data.length : Math.min(size, data.length - k)
        end = data.length
        hover = null
        draw()
    }

    function setRange(fromMs, toMs) {
        if (!data.length) return {ok: false}
        const lo = Math.min(fromMs, toMs), hi = Math.max(fromMs, toMs)
        let first = data.findIndex(d => d.ms >= lo)
        if (first < 0) first = Math.max(0, data.length - 6)
        let lastIdx = -1
        for (let i = data.length - 1; i >= 0; i--) {
            if (data[i].ms <= hi) { lastIdx = i; break }
        }
        if (lastIdx < 0) lastIdx = Math.min(data.length - 1, first + 5)
        if (lastIdx < first) lastIdx = Math.min(data.length - 1, first + 5)
        all = first < k && k > 0
        const minIdx = all ? 0 : k
        first = Math.max(minIdx, first)
        let count = lastIdx - first + 1
        if (count < 4) {
            lastIdx = Math.min(data.length - 1, first + 3)
            first = Math.max(minIdx, lastIdx - 3)
            count = lastIdx - first + 1
        }
        n = clamp(count, 4, data.length - minIdx)
        end = clamp(lastIdx + 1, minIdx + n, data.length)
        hover = null
        draw()
        return {ok: true, count: n}
    }

    function getBounds() {
        if (!data.length) return null
        const start = clamp(end - n, 0, data.length - 1)
        const endIdx = clamp(end - 1, 0, data.length - 1)
        return {
            minTime: data[0].ms,
            maxTime: data.at(-1).ms,
            predFrom: data[Math.min(k, data.length - 1)].ms,
            viewFrom: data[start].ms,
            viewTo: data[endIdx].ms,
            k,
            total: data.length,
            stepMs
        }
    }

    canvas.ondblclick = () => range(data.length - k)
    canvas.onkeydown = e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            hover = clamp((hover ?? end - 1) + (e.key === 'ArrowLeft' ? -1 : 1), all ? 0 : k, data.length - 1)
            if (hover >= end) end = hover + 1
            if (hover < end - n) end = n + hover
        } else if (e.key === 'Escape') hover = null
        else if (['+', '-', '='].includes(e.key)) { zoom(e.key === '-' ? 1.25 : .8, grid.right); return }
        else return
        e.preventDefault()
        draw()
    }
    new ResizeObserver(draw).observe(canvas)
    return {
        set, range, setRange, getBounds, draw,
        mode(v) { mode = v; hover = null; draw() },
        toggle(key) {
            if (key === 'a') { A = !A; if (!A) P = true } else { P = !P; if (!P) A = true }
            draw()
        },
        focus(i) {
            if (!data.length) return
            all = false
            hover = k + i
            n = Math.min(36, data.length - k)
            end = clamp(hover + Math.floor(n / 2), k + n, data.length)
            draw()
        }
    }
}

export function forecastPlot(canvas, tip, report) {
    const g = canvas.getContext('2d')
    let data = [], k = 0, m = 0, n = 120, end = 0, mode = 'line'
    let showBand = true, showActual = true, fullHist = false
    let hover = null, drag = null, grid, precision = 2, stepMs = 300_000, anchorClose = 0

    function defaultWindow() {
        const ctxBars = fullHist ? k : Math.min(k, Math.max(40, Math.round(m * 1.15)))
        return Math.min(data.length, ctxBars + m)
    }

    function set(rec) {
        const hist = rec.history_data || []
        const fcast = rec.forecast_data || []
        const actuals = rec.verification?.actual_data || []
        k = hist.length
        m = fcast.length
        anchorClose = rec.anchor?.close ?? hist.at(-1)?.close ?? 0
        data = hist.map(h => ({hist: h, pred: null, actual: null, t: h.timestamp, ms: parseTs(h.timestamp)}))
            .concat(fcast.map((p, i) => ({hist: null, pred: p, actual: actuals[i] || null, t: p.timestamp, ms: parseTs(p.timestamp)})))
        stepMs = rec.step_ms || detectStep(data)
        const fSrc = String(rec.source || '')
        precision = fSrc.includes('EURUSD') ? 5 : fSrc.includes('SOL') ? 3 : fSrc.startsWith('Vest_') ? 2 : 4
        fullHist = false
        showBand = true
        showActual = true
        n = defaultWindow()
        end = data.length
        hover = null
        draw()
    }

    function updateVerification(ver) {
        if (!data.length || !ver?.actual_data) return
        const actuals = ver.actual_data
        for (let i = 0; i < m; i++) {
            if (data[k + i]) data[k + i].actual = actuals[i] || null
        }
        draw()
    }

    function draw() {
        const w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h || !data.length) return
        const ratio = window.devicePixelRatio || 1
        if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(h * ratio)) {
            canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio)
        }
        g.setTransform(ratio, 0, 0, ratio, 0, 0); g.clearRect(0, 0, w, h)

        n = clamp(n, 6, data.length)
        end = clamp(end, n, data.length)
        const start = end - n, slice = data.slice(start, end)
        const left = 9, right = w - (w < 430 ? 70 : 88), top = 16, bottom = h - 32
        const width = right - left, unit = width / n
        const fmt = v => format(v, precision)
        const xx = i => left + (i + .5) * unit
        const candles = mode === 'candle'
        const daily = stepMs >= 86_400_000

        const vs = []
        if (anchorClose) vs.push(anchorClose)
        for (const row of slice) {
            if (row.hist) vs.push(...(candles ? [row.hist.low, row.hist.high] : [row.hist.close]))
            if (row.pred) {
                vs.push(...(candles ? [row.pred.low, row.pred.high] : [row.pred.close]))
                if (showBand && row.pred.band_low != null) vs.push(row.pred.band_low, row.pred.band_high)
            }
            if (showActual && row.actual) {
                vs.push(...(candles ? [row.actual.low, row.actual.high] : [row.actual.close]))
            }
        }
        const lo = Math.min(...vs), hi = Math.max(...vs)
        const span = hi - lo || Math.abs(hi) * .001 || 1
        const lower = lo - .09 * span, upper = hi + .09 * span
        const yy = v => top + (bottom - top) * (upper - v) / (upper - lower)
        grid = {left, unit, right, start, bottom}

        function text(msg, x, y, col = grey, align = 'left', font = '12px "Segoe UI","Microsoft JhengHei",sans-serif') {
            g.fillStyle = col; g.font = font; g.textBaseline = 'middle'; g.textAlign = align; g.fillText(msg, x, y)
        }
        function line(x, y, x2, y2, col, thick = 1, dash = []) {
            g.setLineDash(dash); g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2)
            g.lineWidth = thick; g.strokeStyle = col; g.stroke(); g.setLineDash([])
        }

        const step = (upper - lower) / Math.max(3, Math.floor((bottom - top) / 43))
        const base = 10 ** Math.floor(Math.log10(step))
        const inc = ([1, 2, 2.5, 4, 5, 10].find(x => x * base >= step) || 10) * base

        const tags = []
        const lastPred = data.at(-1)?.pred
        if (lastPred) tags.push({c: lilac, v: lastPred.close, y: yy(lastPred.close)})
        let lastActual = null
        if (showActual) {
            for (let i = data.length - 1; i >= k; i--) {
                if (data[i].actual) { lastActual = data[i].actual; break }
            }
        }
        if (lastActual) tags.push({c: mint, v: lastActual.close, y: yy(lastActual.close)})
        if (anchorClose) tags.push({c: grey, v: anchorClose, y: yy(anchorClose)})
        tags.sort((a, b) => a.y - b.y)
        for (let i = 1; i < tags.length; i++) {
            if (tags[i].y - tags[i - 1].y < 23) tags[i].y = clamp(tags[i - 1].y + 23, 12, bottom - 12)
        }

        for (let j = Math.ceil(lower / inc); j * inc < upper; j++) {
            const y = Math.round(yy(j * inc)) + .5
            line(left, y, right, y, '#25303d')
            if (tags.every(o => Math.abs(o.y - y) > 19)) text(fmt(j * inc), w - 4, y, grey, 'right')
        }

        const labels = Math.max(2, Math.floor(width / (daily ? 82 : 76)))
        const stride = [1, 2, 3, 4, 6, 10, 12, 18, 24, 36, 48, 72, 96, 144, 288].find(x => x >= n / labels) || n
        let prevDay = '', prevLabel = -100
        for (let i = 0; i < n; i++) {
            if (i % stride !== 0) continue
            const date = short(slice[i].t), day = date.slice(0, 5), x = Math.round(xx(i)) + .5
            const tick = daily ? day : (day !== prevDay && prevDay !== '' ? day + ' ' + date.slice(6) : date.slice(6))
            if (x - prevLabel < (tick.length > 6 ? 78 : 56)) continue
            line(x, top, x, bottom, '#202936', 1, [2, 4])
            text(tick, x, h - 13, grey, x < 24 ? 'left' : 'center')
            prevDay = day; prevLabel = x
        }

        // Shade historical vs future forecast regions
        if (k > start && k <= end) {
            const split = xx(k - start - .5)
            g.fillStyle = '#8798ac0a'; g.fillRect(left, top, Math.max(0, split - left), bottom - top)
            g.fillStyle = '#ac96ff08'; g.fillRect(split, top, Math.max(0, right - split), bottom - top)
            if (split - left > 72) text('歷史輸入', left + 10, top + 6, '#8f9eb4')
            line(split, top, split, bottom, '#8c7ae699', 1.2, [4, 4])
            if (right - split > 78) text('未來預測', split + 10, top + 6, lilac)
        } else if (start >= k) {
            g.fillStyle = '#ac96ff08'; g.fillRect(left, top, right - left, bottom - top)
            text('未來預測', left + 10, top + 6, lilac)
        }

        // Horizontal anchor reference line
        if (anchorClose) {
            line(left, Math.round(yy(anchorClose)) + .5, right, Math.round(yy(anchorClose)) + .5, '#91a0b644', 1, [3, 4])
        }

        // Draw confidence bands (outer band_low..band_high + inner p25..p75)
        if (showBand) {
            const anchorPt = (k - 1 >= start && k - 1 < end) ? {x: xx(k - 1 - start), y: yy(anchorClose)} : null
            const outer = [], inner = []
            slice.forEach((row, i) => {
                if (row.pred && row.pred.band_low != null) {
                    outer.push({x: xx(i), lo: yy(row.pred.band_low), hi: yy(row.pred.band_high)})
                    if (row.pred.p25 != null && row.pred.p75 != null) {
                        inner.push({x: xx(i), lo: yy(row.pred.p25), hi: yy(row.pred.p75)})
                    }
                }
            })
            if (outer.length) {
                const drawPoly = (pts, fillCol) => {
                    g.beginPath()
                    if (anchorPt) g.moveTo(anchorPt.x, anchorPt.y)
                    else g.moveTo(pts[0].x, pts[0].hi)
                    pts.forEach(p => g.lineTo(p.x, p.hi))
                    for (let j = pts.length - 1; j >= 0; j--) g.lineTo(pts[j].x, pts[j].lo)
                    if (anchorPt) g.lineTo(anchorPt.x, anchorPt.y)
                    g.closePath()
                    g.fillStyle = fillCol
                    g.fill()
                }
                drawPoly(outer, '#ac96ff1c')
                if (inner.length) drawPoly(inner, '#ac96ff26')
                // Dashed upper & lower corridor borders
                g.strokeStyle = '#ac96ff55'
                g.lineWidth = 1
                g.setLineDash([3, 4])
                for (const key of ['hi', 'lo']) {
                    g.beginPath()
                    if (anchorPt) g.moveTo(anchorPt.x, anchorPt.y)
                    else g.moveTo(outer[0].x, outer[0][key])
                    outer.forEach(p => g.lineTo(p.x, p[key]))
                    g.stroke()
                }
                g.setLineDash([])
            }
        }

        function drawPath(pts, col, dash, widthPx = 2) {
            if (!pts.length) return
            g.beginPath()
            pts.forEach(([x, y], i) => i ? g.lineTo(x, y) : g.moveTo(x, y))
            g.lineWidth = widthPx
            g.strokeStyle = col
            g.lineJoin = 'round'
            g.setLineDash(dash ? [6, 4] : [])
            g.stroke()
            g.setLineDash([])
            const lastPt = pts.at(-1)
            g.beginPath(); g.arc(lastPt[0], lastPt[1], 3.5, 0, Math.PI * 2); g.fillStyle = col; g.fill()
        }
        function candle(row, x, size, color) {
            const up = row.close >= row.open, s = Math.max(.8, size)
            const y = Math.min(yy(row.open), yy(row.close))
            const height = Math.max(1, Math.abs(yy(row.open) - yy(row.close)))
            line(x, yy(row.high), x, yy(row.low), color)
            g.fillStyle = color; g.fillRect(x - s / 2, y, s, height)
            if (up && s > 3 && height > 2) {
                g.fillStyle = '#10151e'; g.fillRect(x - s / 2 + 1, y + 1, s - 2, height - 2)
            }
        }

        const histPts = [], predPts = [], actPts = []
        slice.forEach((row, i) => {
            const x = xx(i)
            if (candles) {
                if (row.hist) candle(row.hist, x, unit * .62, grey)
                if (row.pred) {
                    const pair = showActual && row.actual
                    const shift = pair ? unit * .22 : 0
                    const sz = unit * (pair ? .36 : .62)
                    if (pair) candle(row.actual, x - shift, sz, mint)
                    candle(row.pred, x + shift, sz, lilac)
                }
            } else {
                if (row.hist) histPts.push([x, yy(row.hist.close)])
                if (row.pred) predPts.push([x, yy(row.pred.close)])
                if (showActual && row.actual) actPts.push([x, yy(row.actual.close)])
            }
        })
        if (!candles) {
            if (histPts.length) {
                if (predPts.length) predPts.unshift(histPts.at(-1))
                if (actPts.length && slice[k - start]?.actual) actPts.unshift(histPts.at(-1))
            }
            drawPath(histPts, grey, false, 1.6)
            drawPath(predPts, lilac, true, 2.2)
            drawPath(actPts, mint, false, 2.2)
        }

        // Anchor marker dot
        if (k - 1 >= start && k - 1 < end && anchorClose) {
            const ax = xx(k - 1 - start), ay = yy(anchorClose)
            g.beginPath(); g.arc(ax, ay, 4.5, 0, Math.PI * 2)
            g.fillStyle = '#edf3f9'; g.fill(); g.strokeStyle = lilac; g.lineWidth = 2; g.stroke()
        }

        tags.forEach(({c, v, y}) => {
            const txt = fmt(v)
            g.font = '600 12px "Segoe UI"'
            const dw = Math.ceil(g.measureText(txt).width) + 12
            g.fillStyle = c + '24'; g.beginPath(); g.roundRect(w - dw, y - 10, dw, 20, 4); g.fill()
            text(txt, w - 6, y, c, 'right', '600 12px "Segoe UI"')
        })

        const ix = hover === null ? n - 1 : clamp(hover - start, 0, n - 1), row = slice[ix]
        tip.hidden = hover === null
        if (!tip.hidden) {
            const x = xx(ix)
            line(x, 4, x, bottom, '#9ba9bdac', 1, [3, 4])
            if (row.hist) {
                g.beginPath(); g.arc(x, yy(row.hist.close), 4, 0, Math.PI * 2); g.fillStyle = grey; g.fill()
            }
            if (row.pred) {
                g.beginPath(); g.arc(x, yy(row.pred.close), 4, 0, Math.PI * 2); g.fillStyle = lilac; g.fill()
            }
            if (showActual && row.actual) {
                g.beginPath(); g.arc(x, yy(row.actual.close), 4, 0, Math.PI * 2); g.fillStyle = mint; g.fill()
            }
            const item = (lbl, val, col) => '<div><span>' + lbl + '</span><b style="color:' + col + '">' + val + '</b></div>'
            let body = '<div class="t"></div>'
            if (row.hist) {
                body += item('歷史收盤', fmt(row.hist.close), grey)
                if (candles) body += item('開 / 高 / 低', [row.hist.open, row.hist.high, row.hist.low].map(fmt).join(' / '), grey)
            }
            if (row.pred) {
                const chPct = anchorClose ? (row.pred.close - anchorClose) / anchorClose * 100 : 0
                body += item('預測收盤', fmt(row.pred.close), lilac)
                body += item('預期漲跌', (chPct >= 0 ? '+' : '') + format(chPct, 2) + '%', chPct >= 0 ? mint : rose)
                if (row.pred.band_low != null) {
                    body += item('信賴區間', fmt(row.pred.band_low) + ' – ' + fmt(row.pred.band_high), '#c4b5fd')
                }
                if (candles) body += item('預測 開/高/低', [row.pred.open, row.pred.high, row.pred.low].map(fmt).join(' / '), lilac)
            }
            if (showActual && row.actual && row.pred) {
                const err = Math.abs(row.pred.close - row.actual.close)
                const inBand = row.actual.close >= row.pred.band_low && row.actual.close <= row.pred.band_high
                body += item('實際收盤', fmt(row.actual.close), mint)
                body += item('實際誤差', fmt(err), '#fff')
                body += item('區間帶命中', inBand ? '帶內 ✓' : '帶外 ✕', inBand ? mint : rose)
            }
            tip.innerHTML = body
            tip.firstChild.textContent = daily ? row.t.slice(0, 10) : row.t.slice(0, 16).replace('T', ' ')
            tip.style.left = clamp(x + tip.offsetWidth + 18 > w ? x - tip.offsetWidth - 14 : x + 14, 0, w - tip.offsetWidth) + 'px'
            tip.style.top = '5px'
        }

        report({
            row, k, m, n, fullHist, showBand, showActual, mode, stepMs,
            from: slice[0].t, to: slice.at(-1).t, hover: hover !== null
        })
    }

    const loc = e => e.clientX - canvas.getBoundingClientRect().left
    function inspect(e) {
        if (!grid) return
        hover = grid.start + clamp(Math.floor((loc(e) - grid.left) / grid.unit), 0, n - 1)
        draw()
    }
    canvas.onpointerdown = e => {
        if (!grid) return
        drag = {x: loc(e), end}
        canvas.setPointerCapture(e.pointerId)
        inspect(e)
    }
    canvas.onpointermove = e => {
        if (!grid) return
        if (drag && Math.abs(loc(e) - drag.x) > 5 && n < data.length) {
            hover = null
            end = drag.end - Math.round((loc(e) - drag.x) / grid.unit)
            draw()
        } else inspect(e)
    }
    canvas.onpointerup = canvas.onpointercancel = () => { drag = null }
    canvas.onpointerleave = e => { if (e.pointerType === 'mouse') { hover = null; drag = null; draw() } }

    function zoom(f, x) {
        if (!grid) return
        const old = n
        n = clamp(Math.round(n * f), 8, data.length)
        end += Math.round((n - old) * (1 - clamp((x - grid.left) / (grid.right - grid.left), 0, 1)))
        hover = null
        draw()
    }
    canvas.addEventListener('wheel', e => {
        if (!grid || e.ctrlKey) return
        e.preventDefault()
        zoom(e.deltaY < 0 ? .82 : 1.22, loc(e))
    }, {passive: false})

    function setFullHist(v) {
        fullHist = Boolean(v)
        n = defaultWindow()
        end = data.length
        hover = null
        draw()
    }
    function setRange(fromMs, toMs) {
        if (!data.length) return {ok: false}
        const lo = Math.min(fromMs, toMs), hi = Math.max(fromMs, toMs)
        let first = data.findIndex(d => d.ms >= lo)
        if (first < 0) first = Math.max(0, data.length - 8)
        let lastIdx = -1
        for (let i = data.length - 1; i >= 0; i--) {
            if (data[i].ms <= hi) { lastIdx = i; break }
        }
        if (lastIdx < 0 || lastIdx < first) lastIdx = Math.min(data.length - 1, first + 7)
        let count = lastIdx - first + 1
        if (count < 6) {
            lastIdx = Math.min(data.length - 1, first + 5)
            first = Math.max(0, lastIdx - 5)
            count = lastIdx - first + 1
        }
        n = clamp(count, 6, data.length)
        end = clamp(lastIdx + 1, n, data.length)
        hover = null
        draw()
        return {ok: true, count: n}
    }
    function getBounds() {
        if (!data.length) return null
        const start = clamp(end - n, 0, data.length - 1)
        const endIdx = clamp(end - 1, 0, data.length - 1)
        return {
            minTime: data[0].ms,
            maxTime: data.at(-1).ms,
            viewFrom: data[start].ms,
            viewTo: data[endIdx].ms,
            k, m, total: data.length, stepMs
        }
    }
    canvas.ondblclick = () => setFullHist(false)
    canvas.onkeydown = e => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            hover = clamp((hover ?? end - 1) + (e.key === 'ArrowLeft' ? -1 : 1), 0, data.length - 1)
            if (hover >= end) end = hover + 1
            if (hover < end - n) end = n + hover
        } else if (e.key === 'Escape') hover = null
        else if (['+', '-', '='].includes(e.key)) { zoom(e.key === '-' ? 1.25 : .8, grid.right); return }
        else return
        e.preventDefault()
        draw()
    }
    new ResizeObserver(draw).observe(canvas)
    return {
        set, updateVerification, draw, setFullHist, setRange, getBounds,
        mode(v) { mode = v; hover = null; draw() },
        toggle(key) {
            if (key === 'band') showBand = !showBand
            else if (key === 'actual') showActual = !showActual
            draw()
        },
        focus(futureIdx) {
            if (!data.length) return
            hover = clamp(k + futureIdx, k, data.length - 1)
            n = Math.min(48, data.length)
            end = clamp(hover + Math.floor(n / 2), n, data.length)
            draw()
        }
    }
}
