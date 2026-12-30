// Chart Drawing Tools engine for Kronos Live K-Line Chart.
// All drawings are stored in data coordinates (timeMs, price) so they remain anchored
// across pan, zoom, resize, and timeframe switches, and persist per symbol in localStorage.

const STORAGE_PREFIX = 'kronos.drawings.v1.'
const FIB_LEVELS = [
    {r: 0,     label: '0%',     col: '#94a3b8'},
    {r: 0.236, label: '23.6%',  col: '#ff8997'},
    {r: 0.382, label: '38.2%',  col: '#f3bc5c'},
    {r: 0.5,   label: '50%',    col: '#4ddfc1'},
    {r: 0.618, label: '61.8%',  col: '#38bdf8'},
    {r: 0.786, label: '78.6%',  col: '#c084fc'},
    {r: 1,     label: '100%',   col: '#94a3b8'},
]

function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1
    const lenSq = dx * dx + dy * dy
    if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1)
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq
    t = Math.max(0, Math.min(1, t))
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

function rayEnd(x1, y1, x2, y2, right) {
    const dx = x2 - x1, dy = y2 - y1
    if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) return {x: right, y: y1}
    if (Math.abs(dx) < 1e-4) return {x: x1, y: dy >= 0 ? 1e5 : -1e5}
    const targetX = dx > 0 ? Math.max(right + 40, x2) : -40
    const k = (targetX - x1) / dx
    return {x: targetX, y: y1 + k * dy}
}

function fmtDuration(ms) {
    const mins = Math.max(1, Math.round(Math.abs(ms) / 60_000))
    if (mins < 60) return mins + ' 分'
    if (mins < 1440) {
        const h = Math.floor(mins / 60), m = mins % 60
        return h + ' 時' + (m ? ' ' + m + ' 分' : '')
    }
    const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60)
    return d + ' 天' + (h ? ' ' + h + ' 時' : '')
}

export function createDrawingManager({onChange, requestText}) {
    let symbolId = 'NAS100'
    let loadedSymbol = null
    let tool = 'cursor'
    let color = '#38bdf8'
    let magnet = true
    let visible = true
    let items = []
    let undoStack = []
    let selectedId = null
    let draft = null           // {type, color, p1, p2}
    let measureBox = null      // temporary completed measurement
    let hoverSnap = null       // {x, y} when magnet snaps while drawing
    let dragState = null       // {id, handle, startMouse, origP1, origP2}

    function notify() {
        onChange?.(getState())
    }

    function loadSymbol(sym) {
        const next = sym || 'NAS100'
        if (next === loadedSymbol) return
        loadedSymbol = next
        symbolId = next
        selectedId = null
        draft = null
        measureBox = null
        undoStack = []
        try {
            const raw = localStorage.getItem(STORAGE_PREFIX + symbolId)
            const parsed = raw ? JSON.parse(raw) : []
            items = Array.isArray(parsed) ? parsed : []
        } catch {
            items = []
        }
        notify()
    }

    function save() {
        try {
            localStorage.setItem(STORAGE_PREFIX + symbolId, JSON.stringify(items))
        } catch {}
    }

    function pushUndo() {
        undoStack.push(JSON.stringify(items))
        if (undoStack.length > 30) undoStack.shift()
    }

    function snapPoint(px, py, map) {
        const clampedY = Math.max(map.top, Math.min(map.bottom, py))
        let t = map.xToTime(px)
        let p = map.yToPrice(clampedY)
        let sx = px, sy = clampedY, snapped = false

        if (magnet && map.slice?.length) {
            const i = Math.max(0, Math.min(map.slice.length - 1, Math.floor((px - map.left) / map.unit)))
            const b = map.slice[i]
            if (b) {
                const bx = map.barX(i)
                if (Math.abs(px - bx) <= Math.max(18, map.unit * 0.9)) {
                    const candidates = [b.h, b.l, b.o, b.cl]
                    let bestP = null, bestDy = 24
                    for (const c of candidates) {
                        const cy = map.priceToY(c)
                        const dy = Math.abs(cy - clampedY)
                        if (dy < bestDy) {
                            bestDy = dy
                            bestP = c
                        }
                    }
                    if (bestP != null) {
                        t = b.t
                        p = bestP
                        sx = bx
                        sy = map.priceToY(bestP)
                        snapped = true
                    }
                }
            }
        }
        return {t, p, x: sx, y: sy, snapped}
    }

    function hitTest(px, py, map) {
        if (!visible) return null
        // Check newest drawings first
        for (let idx = items.length - 1; idx >= 0; idx--) {
            const d = items[idx]
            const x1 = map.timeToX(d.p1.t), y1 = map.priceToY(d.p1.p)
            if (d.type === 'hline') {
                if (Math.abs(py - y1) <= 8 && px >= 0 && px <= map.right) {
                    return {id: d.id, handle: 'body'}
                }
                continue
            }
            if (d.type === 'text') {
                if (px >= x1 - 10 && px <= x1 + Math.max(60, (d.text?.length || 4) * 11 + 20) && Math.abs(py - y1) <= 15) {
                    return {id: d.id, handle: 'p1'}
                }
                continue
            }
            const x2 = map.timeToX(d.p2.t), y2 = map.priceToY(d.p2.p)
            if (Math.hypot(px - x1, py - y1) <= 10) return {id: d.id, handle: 'p1'}
            if (Math.hypot(px - x2, py - y2) <= 10) return {id: d.id, handle: 'p2'}

            if (d.type === 'trend') {
                if (distToSegment(px, py, x1, y1, x2, y2) <= 8) return {id: d.id, handle: 'body'}
            } else if (d.type === 'ray') {
                const end = rayEnd(x1, y1, x2, y2, map.right)
                if (distToSegment(px, py, x1, y1, end.x, end.y) <= 8) return {id: d.id, handle: 'body'}
            } else if (d.type === 'rect' || d.type === 'fib') {
                const minX = Math.min(x1, x2), maxX = Math.max(x1, x2)
                const minY = Math.min(y1, y2), maxY = Math.max(y1, y2)
                if (d.type === 'rect') {
                    const nearEdge =
                        (px >= minX - 6 && px <= maxX + 6 && (Math.abs(py - minY) <= 8 || Math.abs(py - maxY) <= 8)) ||
                        (py >= minY - 6 && py <= maxY + 6 && (Math.abs(px - minX) <= 8 || Math.abs(px - maxX) <= 8))
                    if (nearEdge || (px >= minX && px <= maxX && py >= minY && py <= maxY)) {
                        return {id: d.id, handle: 'body'}
                    }
                } else {
                    if (px >= minX - 6 && px <= maxX + 6 && py >= minY - 8 && py <= maxY + 8) {
                        for (const lv of FIB_LEVELS) {
                            const ly = map.priceToY(d.p1.p + (d.p2.p - d.p1.p) * lv.r)
                            if (Math.abs(py - ly) <= 8) return {id: d.id, handle: 'body'}
                        }
                    }
                }
            }
        }
        return null
    }

    // Pointer handlers return true if drawing layer consumed the event
    function onPointerDown(px, py, map) {
        if (px < 0 || px > map.right || py < map.top || py > map.bottom) return false

        // Clear any lingering ruler on click
        if (measureBox && tool !== 'measure') {
            measureBox = null
            notify()
        }

        if (tool === 'cursor') {
            const hit = hitTest(px, py, map)
            if (!hit) {
                if (selectedId !== null) {
                    selectedId = null
                    notify()
                }
                return false
            }
            selectedId = hit.id
            const item = items.find(i => i.id === hit.id)
            pushUndo()
            dragState = {
                id: hit.id,
                handle: hit.handle,
                startT: map.xToTime(px),
                startP: map.yToPrice(py),
                origP1: {...item.p1},
                origP2: item.p2 ? {...item.p2} : null,
                moved: false,
            }
            notify()
            return true
        }

        // Active drawing tool
        const pt = snapPoint(px, py, map)
        if (tool === 'hline') {
            pushUndo()
            const item = {id: uid(), type: 'hline', color, p1: {t: pt.t, p: pt.p}}
            items.push(item)
            selectedId = item.id
            save()
            tool = 'cursor'
            hoverSnap = null
            notify()
            return true
        }
        if (tool === 'text') {
            const anchor = {t: pt.t, p: pt.p}
            const curColor = color
            tool = 'cursor'
            hoverSnap = null
            notify()
            const finishText = label => {
                const txt = String(label || '').trim()
                if (!txt) return
                pushUndo()
                const item = {id: uid(), type: 'text', color: curColor, p1: anchor, text: txt.slice(0, 48)}
                items.push(item)
                selectedId = item.id
                save()
                notify()
            }
            if (requestText) requestText(finishText)
            else {
                const val = window.prompt('輸入標註文字：')
                if (val) finishText(val)
            }
            return true
        }

        // 2-click tools: trend, ray, rect, fib, measure
        if (!draft) {
            measureBox = null
            draft = {type: tool, color, p1: {t: pt.t, p: pt.p}, p2: {t: pt.t, p: pt.p}}
            selectedId = null
            notify()
            return true
        } else {
            draft.p2 = {t: pt.t, p: pt.p}
            if (draft.type === 'measure') {
                measureBox = {...draft}
                draft = null
                hoverSnap = null
                tool = 'cursor'
                notify()
                return true
            }
            pushUndo()
            const item = {id: uid(), ...draft}
            items.push(item)
            selectedId = item.id
            draft = null
            hoverSnap = null
            save()
            tool = 'cursor'
            notify()
            return true
        }
    }

    function onPointerMove(px, py, map) {
        if (dragState) {
            const item = items.find(i => i.id === dragState.id)
            if (!item) { dragState = null; return false }
            dragState.moved = true
            if (dragState.handle === 'p1') {
                const pt = snapPoint(px, py, map)
                item.p1 = {t: pt.t, p: pt.p}
            } else if (dragState.handle === 'p2' && item.p2) {
                const pt = snapPoint(px, py, map)
                item.p2 = {t: pt.t, p: pt.p}
            } else {
                const curT = map.xToTime(px)
                const curP = map.yToPrice(Math.max(map.top, Math.min(map.bottom, py)))
                const dt = curT - dragState.startT
                const dp = curP - dragState.startP
                item.p1 = {t: dragState.origP1.t + dt, p: dragState.origP1.p + dp}
                if (item.p2 && dragState.origP2) {
                    item.p2 = {t: dragState.origP2.t + dt, p: dragState.origP2.p + dp}
                }
            }
            return true
        }

        if (tool !== 'cursor' && px >= 0 && px <= map.right && py >= map.top && py <= map.bottom) {
            const pt = snapPoint(px, py, map)
            hoverSnap = pt.snapped ? {x: pt.x, y: pt.y} : null
            if (draft) {
                draft.p2 = {t: pt.t, p: pt.p}
            }
            return Boolean(draft)
        }
        hoverSnap = null
        return false
    }

    function onPointerUp() {
        if (!dragState) return false
        const wasMoved = dragState.moved
        dragState = null
        if (wasMoved) save()
        else undoStack.pop() // no movement occurred
        notify()
        return true
    }

    function drawPill(ctx, textStr, x, y, bg, border, fg = '#edf3f9') {
        ctx.font = '600 11px "Segoe UI","Microsoft JhengHei UI",sans-serif'
        const tw = Math.ceil(ctx.measureText(textStr).width) + 12
        const rx = Math.round(x), ry = Math.round(y - 10)
        ctx.fillStyle = bg
        ctx.strokeStyle = border
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(rx, ry, tw, 20, 4)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = fg
        ctx.textAlign = 'left'
        ctx.textBaseline = 'middle'
        ctx.fillText(textStr, rx + 6, ry + 10)
        return tw
    }

    function drawHandle(ctx, x, y, col) {
        ctx.beginPath()
        ctx.arc(x, y, 5, 0, Math.PI * 2)
        ctx.fillStyle = '#0e1520'
        ctx.fill()
        ctx.lineWidth = 2
        ctx.strokeStyle = col
        ctx.stroke()
    }

    function drawOne(ctx, d, map, axisFmt, isSelected, isDraft) {
        const col = d.color || '#38bdf8'
        const x1 = map.timeToX(d.p1.t), y1 = map.priceToY(d.p1.p)

        if (d.type === 'hline') {
            const sy = Math.round(y1) + 0.5
            ctx.strokeStyle = col
            ctx.lineWidth = isSelected ? 2 : 1.4
            ctx.setLineDash(isSelected ? [] : [6, 4])
            ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(map.right, sy); ctx.stroke()
            ctx.setLineDash([])
            return {tag: {y: y1, label: axisFmt.format(d.p1.p), bg: col}}
        }

        if (d.type === 'text') {
            drawPill(ctx, d.text || '標註', x1, y1, '#0f1824eb', col, '#edf3f9')
            if (isSelected) drawHandle(ctx, x1, y1, '#ffffff')
            return null
        }

        const x2 = map.timeToX(d.p2.t), y2 = map.priceToY(d.p2.p)

        if (d.type === 'trend' || d.type === 'ray') {
            const end = d.type === 'ray' ? rayEnd(x1, y1, x2, y2, map.right) : {x: x2, y: y2}
            ctx.strokeStyle = col
            ctx.lineWidth = isSelected ? 2.2 : 1.7
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(end.x, end.y); ctx.stroke()
            if (isSelected || isDraft) {
                drawHandle(ctx, x1, y1, col)
                drawHandle(ctx, x2, y2, col)
                const diff = d.p2.p - d.p1.p
                const pct = d.p1.p ? (diff / d.p1.p) * 100 : 0
                const lbl = (diff >= 0 ? '+' : '') + axisFmt.format(diff) + ' (' + (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%)'
                const mx = Math.max(8, Math.min(map.right - 130, (x1 + x2) / 2))
                const my = Math.max(map.top + 14, Math.min(map.bottom - 14, (y1 + y2) / 2 - 16))
                drawPill(ctx, lbl, mx, my, '#0d1522ee', col)
            }
            return null
        }

        if (d.type === 'rect') {
            const rx = Math.min(x1, x2), ry = Math.min(y1, y2)
            const rw = Math.abs(x2 - x1), rh = Math.abs(y2 - y1)
            ctx.fillStyle = col + '22'
            ctx.fillRect(rx, ry, rw, rh)
            ctx.strokeStyle = col
            ctx.lineWidth = isSelected ? 2 : 1.3
            ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1))
            if (isSelected || isDraft) {
                drawHandle(ctx, x1, y1, col)
                drawHandle(ctx, x2, y2, col)
                const hiP = Math.max(d.p1.p, d.p2.p), loP = Math.min(d.p1.p, d.p2.p)
                const pct = loP ? ((hiP - loP) / loP) * 100 : 0
                drawPill(ctx, '區間 ' + axisFmt.format(hiP - loP) + ' (' + pct.toFixed(2) + '%)', Math.max(8, rx + 4), Math.max(map.top + 14, ry - 12), '#0d1522ee', col)
            }
            return null
        }

        if (d.type === 'fib') {
            const leftX = Math.min(x1, x2), rightX = Math.max(x1, x2)
            const spanW = Math.max(60, rightX - leftX)
            const drawRight = leftX + spanW
            const spanP = d.p2.p - d.p1.p

            // Golden pocket shade (0.382 - 0.618)
            const y382 = map.priceToY(d.p1.p + spanP * 0.382)
            const y618 = map.priceToY(d.p1.p + spanP * 0.618)
            ctx.fillStyle = '#38bdf814'
            ctx.fillRect(leftX, Math.min(y382, y618), spanW, Math.abs(y618 - y382))

            // Guide diagonal
            ctx.strokeStyle = '#94a3b866'
            ctx.lineWidth = 1
            ctx.setLineDash([4, 4])
            ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke()
            ctx.setLineDash([])

            ctx.font = '600 11px "Segoe UI","Microsoft JhengHei UI",sans-serif'
            ctx.textBaseline = 'middle'
            for (const lv of FIB_LEVELS) {
                const lvP = d.p1.p + spanP * lv.r
                const ly = Math.round(map.priceToY(lvP)) + 0.5
                ctx.strokeStyle = lv.col + (isSelected ? 'ee' : 'b8')
                ctx.lineWidth = (lv.r === 0.5 || lv.r === 0.618) ? 1.5 : 1.1
                ctx.beginPath(); ctx.moveTo(leftX, ly); ctx.lineTo(drawRight, ly); ctx.stroke()
                ctx.fillStyle = lv.col
                ctx.textAlign = 'left'
                ctx.fillText(lv.label + ' (' + axisFmt.format(lvP) + ')', leftX + 4, ly - 8)
            }
            if (isSelected || isDraft) {
                drawHandle(ctx, x1, y1, col)
                drawHandle(ctx, x2, y2, col)
            }
            return null
        }

        if (d.type === 'measure') {
            const up = d.p2.p >= d.p1.p
            const mc = up ? '#4ddfc1' : '#ff8997'
            const rx = Math.min(x1, x2), ry = Math.min(y1, y2)
            const rw = Math.abs(x2 - x1), rh = Math.abs(y2 - y1)
            ctx.fillStyle = up ? '#4ddfc11e' : '#ff89971e'
            ctx.fillRect(rx, ry, rw, rh)
            ctx.strokeStyle = mc
            ctx.lineWidth = 1.2
            ctx.setLineDash([4, 3])
            ctx.strokeRect(rx + 0.5, ry + 0.5, Math.max(0, rw - 1), Math.max(0, rh - 1))
            ctx.setLineDash([])
            // Center crosshair arrows
            const cx = rx + rw / 2, cy = ry + rh / 2
            ctx.beginPath(); ctx.moveTo(rx, cy); ctx.lineTo(rx + rw, cy); ctx.moveTo(cx, ry); ctx.lineTo(cx, ry + rh); ctx.stroke()

            const diff = d.p2.p - d.p1.p
            const pct = d.p1.p ? (diff / d.p1.p) * 100 : 0
            const barsCnt = Math.round(Math.abs(d.p2.t - d.p1.t) / Math.max(1, map.step))
            const line1 = (diff >= 0 ? '+' : '') + axisFmt.format(diff) + ' (' + (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%)'
            const line2 = barsCnt + ' 根 K 線 · ' + fmtDuration(d.p2.t - d.p1.t)
            const bx = Math.max(8, Math.min(map.right - 165, cx - 75))
            const by = up ? Math.max(map.top + 26, ry - 26) : Math.min(map.bottom - 26, ry + rh + 22)
            drawPill(ctx, line1 + '  |  ' + line2, bx, by, '#0d1522f2', mc, mc)
            return null
        }
        return null
    }

    function render(ctx, map, axisFmt) {
        const rightTags = []
        if (visible) {
            ctx.save()
            ctx.beginPath()
            ctx.rect(0, map.top, map.right, map.bottom - map.top)
            ctx.clip()
            for (const d of items) {
                const res = drawOne(ctx, d, map, axisFmt, d.id === selectedId, false)
                if (res?.tag) rightTags.push(res.tag)
            }
            if (draft) {
                const res = drawOne(ctx, draft, map, axisFmt, false, true)
                if (res?.tag) rightTags.push(res.tag)
            }
            if (measureBox) {
                drawOne(ctx, measureBox, map, axisFmt, false, false)
            }
            if (hoverSnap && tool !== 'cursor') {
                ctx.beginPath()
                ctx.arc(hoverSnap.x, hoverSnap.y, 6, 0, Math.PI * 2)
                ctx.strokeStyle = '#38bdf8'
                ctx.lineWidth = 2
                ctx.stroke()
                ctx.beginPath()
                ctx.arc(hoverSnap.x, hoverSnap.y, 2.5, 0, Math.PI * 2)
                ctx.fillStyle = '#ffffff'
                ctx.fill()
            }
            ctx.restore()

            // Draw right-axis tags for horizontal lines outside clip
            for (const tag of rightTags) {
                const py = Math.max(11, Math.min(map.bottom - 11, tag.y))
                ctx.fillStyle = tag.bg
                ctx.fillRect(map.right + 2, Math.round(py) - 10, map.w - map.right - 5, 20)
                ctx.fillStyle = '#07131a'
                ctx.font = '600 11px "Segoe UI","Microsoft JhengHei UI",sans-serif'
                ctx.textAlign = 'right'
                ctx.textBaseline = 'middle'
                ctx.fillText(tag.label, map.w - 8, py)
            }
        }
    }

    function setTool(next) {
        tool = next || 'cursor'
        draft = null
        hoverSnap = null
        if (tool !== 'cursor') selectedId = null
        notify()
    }

    function setColor(next) {
        color = next || '#38bdf8'
        if (selectedId) {
            const item = items.find(i => i.id === selectedId)
            if (item) {
                pushUndo()
                item.color = color
                save()
            }
        }
        notify()
    }

    function toggleMagnet() {
        magnet = !magnet
        if (!magnet) hoverSnap = null
        notify()
    }

    function toggleVisible() {
        visible = !visible
        notify()
    }

    function deleteSelected() {
        if (!selectedId) return false
        pushUndo()
        items = items.filter(i => i.id !== selectedId)
        selectedId = null
        save()
        notify()
        return true
    }

    function undo() {
        if (!undoStack.length) return false
        try {
            items = JSON.parse(undoStack.pop())
            selectedId = null
            draft = null
            save()
            notify()
            return true
        } catch {
            return false
        }
    }

    function clearAll() {
        if (!items.length && !measureBox) return
        if (items.length) pushUndo()
        items = []
        selectedId = null
        draft = null
        measureBox = null
        save()
        notify()
    }

    function cancelActive() {
        if (draft || measureBox || tool !== 'cursor' || selectedId) {
            draft = null
            measureBox = null
            tool = 'cursor'
            selectedId = null
            hoverSnap = null
            notify()
            return true
        }
        return false
    }

    function getState() {
        return {
            tool,
            color,
            magnet,
            visible,
            count: items.length,
            selectedId,
            canUndo: undoStack.length > 0,
            drawing: Boolean(draft),
        }
    }

    return {
        loadSymbol,
        onPointerDown,
        onPointerMove,
        onPointerUp,
        render,
        setTool,
        setColor,
        toggleMagnet,
        toggleVisible,
        deleteSelected,
        undo,
        clearAll,
        cancelActive,
        getState,
        isBusy: () => tool !== 'cursor' || Boolean(draft) || Boolean(dragState),
    }
}
