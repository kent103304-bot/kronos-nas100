// NAS100 multi-timeframe canvas chart.
// Epoch times from Vest are UTC milliseconds. Daily VWAP resets at 00:00 UTC (08:00 TW).
// Session bands use New York wall time for intraday intervals (< 4h); axis labels use Taipei time.
const DAY = 86_400_000;
const TW_OFFSET = 8 * 3_600_000;
const ny = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York', hourCycle: 'h23',
    weekday: 'short', hour: '2-digit', minute: '2-digit'
});
const priceFmt = dec => new Intl.NumberFormat('en-US', {minimumFractionDigits: dec, maximumFractionDigits: Math.max(dec, 3)});
const axisFmt = dec => new Intl.NumberFormat('en-US', {minimumFractionDigits: dec, maximumFractionDigits: dec});
const volume = new Intl.NumberFormat('en-US', {maximumFractionDigits: 1});
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const twIso = t => new Date(t + TW_OFFSET).toISOString();
const tw = (t, daily = false) => {
    const s = twIso(t);
    return daily ? s.slice(0, 10).replaceAll('-', '/') : s.slice(5, 16).replace('T', ' ').replace('-', '/');
};
const sessions = {
    '隔夜': ['#8494bd09', '#92a1b8'], '盤前': ['#f0bb4b0a', '#ceb679'],
    '正常交易': ['#0f172000', '#9aaabd'], '盤後': ['#527ff00c', '#90adde'],
    '週末': ['#8f97b508', '#95a2b6']
};

function sessionAt(t) {
    const p = Object.fromEntries(ny.formatToParts(t).map(e => [e.type, e.value]));
    const minutes = Number(p.hour) * 60 + Number(p.minute);
    if (p.weekday === 'Sat' || p.weekday === 'Sun') return '週末';
    if (minutes < 240 || minutes >= 1200) return '隔夜';
    if (minutes < 570) return '盤前';
    return minutes < 960 ? '正常交易' : '盤後';
}

function indicators(rows, step) {
    const daily = step >= DAY;
    const showSession = step < 14_400_000;
    let cost = 0, qty = 0, complete = false, contiguous = 0;
    let ema20 = null, ema50 = null;
    const k20 = 2 / 21, k50 = 2 / 51;
    let sum20 = 0, sum50 = 0;

    return rows.map(([t, o, h, l, cl, v], i) => {
        const newSession = !(t % DAY);
        if (newSession) {
            cost = qty = 0;
            complete = true;
        }
        if (i && t - rows[i - 1][0] !== step) {
            contiguous = 0;
            if (!newSession) complete = false;
        }
        contiguous++;
        cost += (h + l + cl) / 3 * v;
        qty += v;
        const wap = !daily && complete && qty ? cost / qty : null;

        let ma = null;
        if (contiguous >= 20) {
            let amount = 0, size = 0;
            for (let j = i - 19; j <= i; j++) {
                amount += rows[j][4] * rows[j][5];
                size += rows[j][5];
            }
            if (size) ma = amount / size;
        }

        // EMA 20 & EMA 50
        sum20 += cl;
        if (i === 19) ema20 = sum20 / 20;
        else if (i > 19) ema20 = cl * k20 + ema20 * (1 - k20);

        sum50 += cl;
        if (i === 49) ema50 = sum50 / 50;
        else if (i > 49) ema50 = cl * k50 + ema50 * (1 - k50);

        // Bollinger Bands 20 (2 sigma)
        let bbMid = null, bbUp = null, bbDn = null;
        if (i >= 19) {
            let s = 0;
            for (let j = i - 19; j <= i; j++) s += rows[j][4];
            const mean = s / 20;
            let sq = 0;
            for (let j = i - 19; j <= i; j++) {
                const d = rows[j][4] - mean;
                sq += d * d;
            }
            const sd = Math.sqrt(sq / 20);
            bbMid = mean;
            bbUp = mean + 2 * sd;
            bbDn = mean - 2 * sd;
        }

        return {
            t, o, h, l, cl, v,
            wap, ma, ema20, ema50, bbMid, bbUp, bbDn,
            session: showSession ? sessionAt(t) : null
        };
    });
}

function tickSize(span, target) {
    const size = span / target, base = 10 ** Math.floor(Math.log10(size));
    return ([1, 2, 2.5, 4, 5, 10].find(k => k * base >= size) || 10) * base;
}

export function makeLive(canvas, report, opts = {}) {
    const drawMgr = opts.drawManager || null;
    const ctx = canvas.getContext('2d');
    const layers = {
        wap: true, ma: false, ema20: false, ema50: false, boll: false,
        sessions: true, volume: true
    };
    const active = new Map(), listeners = new AbortController();
    let bars = [], step = 300_000, interval = '5m', symbolId = 'NAS100', decimals = 2;
    let price = priceFmt(2), axis = axisFmt(2);
    let n = 0, skip = 0, cursor = null, geom = null, gesture = null;
    let yZoom = 1, yAxisDrag = null;
    let frame = 0, pendingTap = null;
    let tradeLines = [], pricePickCb = null, pickMode = false, drawConsumed = false;
    let tradeLineDragCb = null, tradeDrag = null, hoveredTradeLine = null;
    const listen = (event, fn) => canvas.addEventListener(event, fn, {
        signal: listeners.signal, passive: false
    });

    function defaultCount() {
        return canvas.clientWidth < 700 ? 64 : 108;
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
    }

    function draw() {
        const w = canvas.clientWidth, h = canvas.clientHeight;
        if (!bars.length || w < 130 || h < 115 || listeners.signal.aborted) {
            geom = null;
            return;
        }
        const dpi = window.devicePixelRatio || 1;
        const width = Math.round(w * dpi), height = Math.round(h * dpi);
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        ctx.setTransform(width / w, 0, 0, height / h, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const daily = step >= DAY;
        const showSessions = layers.sessions && step < 14_400_000;
        const small = w < 540, thin = h < 290;
        if (!n) n = defaultCount();
        n = clamp(Math.round(n), 12, bars.length);
        skip = clamp(Math.round(skip), 0, bars.length - n);
        const slice = bars.slice(bars.length - skip - n, bars.length - skip);
        const last = slice[n - 1];
        const left = small ? 5 : 10, right = w - (small ? 78 : 91);
        const floor = h - (thin ? 25 : 30);
        const top = showSessions ? 24 : 6;
        const heightV = layers.volume ? Math.round(floor * (thin ? .15 : .19)) : 0;
        const bottom = floor - heightV;
        const room = clamp((right - left) * .051, 6, 60);
        const unit = (right - left - room) / n;
        const x = i => left + (i + .5) * unit;
        geom = {left, right, room, unit, floor};

        let lo = Infinity, hi = -Infinity, maxV = 0;
        for (const b of slice) {
            hi = Math.max(hi, b.h);
            lo = Math.min(lo, b.l);
            maxV = Math.max(maxV, b.v);
            for (const key of ['wap', 'ma', 'ema20', 'ema50']) {
                if (layers[key] && b[key] != null) {
                    hi = Math.max(hi, b[key]);
                    lo = Math.min(lo, b[key]);
                }
            }
            if (layers.boll && b.bbUp != null) {
                hi = Math.max(hi, b.bbUp);
                lo = Math.min(lo, b.bbDn);
            }
        }
        const margin = Math.max((hi - lo) * .077, .5);
        hi += margin;
        lo -= margin;
        if (yZoom !== 1) {
            const midP = (hi + lo) / 2;
            const halfSpan = ((hi - lo) / 2) * yZoom;
            hi = midP + halfSpan;
            lo = midP - halfSpan;
        }
        const y = p => top + (bottom - top) * (hi - p) / (hi - lo);
        const getPrice = py => hi - (hi - lo) * (py - top) / (bottom - top);
        const vscale = (heightV - 4) / (maxV || 1);
        const sliceStart = bars.length - skip - n;
        const timeToX = tMs => {
            if (!bars.length) return left;
            if (tMs <= bars[0].t) {
                const idx = (tMs - bars[0].t) / step;
                return left + (idx - sliceStart + .5) * unit;
            }
            const lastIdx = bars.length - 1;
            if (tMs >= bars[lastIdx].t) {
                const idx = lastIdx + (tMs - bars[lastIdx].t) / step;
                return left + (idx - sliceStart + .5) * unit;
            }
            let a = 0, b = lastIdx;
            while (a + 1 < b) {
                const mid = (a + b) >> 1;
                if (bars[mid].t <= tMs) a = mid; else b = mid;
            }
            const spanT = bars[b].t - bars[a].t || step;
            const frac = (tMs - bars[a].t) / spanT;
            return left + (a + frac - sliceStart + .5) * unit;
        };
        const xToTime = px => {
            if (!bars.length) return Date.now();
            const rawIdx = sliceStart + (px - left) / unit - .5;
            if (rawIdx <= 0) return bars[0].t + rawIdx * step;
            const lastIdx = bars.length - 1;
            if (rawIdx >= lastIdx) return bars[lastIdx].t + (rawIdx - lastIdx) * step;
            const loI = Math.floor(rawIdx), hiI = Math.min(lastIdx, loI + 1);
            const frac = rawIdx - loI;
            return bars[loI].t + frac * (bars[hiI].t - bars[loI].t);
        };
        const drawMap = {
            left, right, top, bottom, unit, step, w, slice, hi, lo,
            barX: x, priceToY: y, yToPrice: getPrice, timeToX, xToTime,
        };
        geom.top = top;
        geom.bottom = bottom;
        geom.hi = hi;
        geom.lo = lo;
        geom.map = drawMap;
        const snap = z => Math.round(z) + .5;
        const rect = (a, b, c, d, color) => { ctx.fillStyle = color; ctx.fillRect(a, b, c, d); };
        const line = (a, b, c, d, color) => {
            ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(c, d); ctx.stroke();
        };
        const text = (s, px, py, color, align = 'center') => {
            ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(s, px, py);
        };

        ctx.textBaseline = 'middle';
        ctx.font = (small ? '11px' : '12px') + ' "Segoe UI", "Microsoft JhengHei UI", sans-serif';
        ctx.lineWidth = 1;

        if (showSessions) {
            let start = 0;
            while (start < n) {
                const session = slice[start].session;
                let end = start + 1;
                while (end < n && slice[end].session === session) end++;
                const a = start ? left + unit * start : 0;
                const b = end === n ? right : left + unit * end;
                const [shade, fg] = sessions[session];
                rect(a, 0, b - a, floor, shade);
                if (b - a > ctx.measureText(session).width + 16) {
                    text(session, (a + b) / 2, 13, fg);
                }
                start = end;
            }
        }

        const grid = '#242c38', border = '#2a3341', tickColor = '#97a6bc';
        const minGap = small ? 56 : 80;
        const freq = [1, 2, 3, 4, 6, 10, 12, 15, 20, 24, 30, 36, 48, 60, 72, 96, 144, 288].find(k => k * unit > minGap) || 288;
        const twShiftBars = Math.round(TW_OFFSET / step);
        let previous = -100, prevDay = '';
        slice.forEach((b, i) => {
            const xx = x(i);
            const barIdx = Math.floor(b.t / step) + twShiftBars;
            const aligned = daily ? (i % Math.max(1, freq) === 0) : (barIdx % freq === 0);
            if (!aligned || xx < 21 || xx - previous < (daily ? 56 : 48)) return;
            previous = xx;
            const iso = twIso(b.t);
            const dayStr = iso.slice(5, 10).replace('-', '/');
            const timeStr = iso.slice(11, 16);
            let label, strong = false;
            if (daily) {
                label = dayStr;
                strong = iso.slice(8, 10) === '01';
            } else {
                const midnight = timeStr === '00:00';
                const dayChanged = prevDay && dayStr !== prevDay;
                label = midnight || (step >= 3_600_000 && dayChanged) ? dayStr : timeStr;
                strong = midnight || dayChanged;
            }
            prevDay = dayStr;
            line(snap(xx), top, snap(xx), floor, grid);
            text(label, xx, (floor + h) / 2, strong ? '#d6deec' : tickColor);
        });
        line(right + .5, 0, right + .5, floor, border);
        line(0, floor + .5, right, floor + .5, border);
        if (heightV) line(0, bottom + .5, right, bottom + .5, border);

        const tracking = cursor && !gesture && cursor.x >= 0 && cursor.x < right &&
            cursor.y > 0 && cursor.y <= floor;
        const index = tracking ? clamp(Math.floor((cursor.x - left) / unit), 0, n - 1) : n - 1;
        const guide = tracking ? clamp(cursor.y, 11, floor - 11) : -50;
        const labels = [{p: last.cl, label: price.format(last.cl), color: '#49586e'}];
        if (layers.wap && last.wap != null) labels.push({p: last.wap, label: axis.format(last.wap), color: '#1767ab'});
        if (layers.ma && last.ma != null) labels.push({p: last.ma, label: axis.format(last.ma), color: '#855d22'});
        if (layers.ema20 && last.ema20 != null) labels.push({p: last.ema20, label: axis.format(last.ema20), color: '#7e3fb8'});
        if (layers.ema50 && last.ema50 != null) labels.push({p: last.ema50, label: axis.format(last.ema50), color: '#a83c72'});

        const reserved = [guide];
        for (const tag of labels) {
            const ideal = clamp(y(tag.p), 11, bottom - 11);
            const candidates = [ideal];
            for (const cy of reserved) candidates.push(cy + 22, cy - 22);
            const allowed = cy => cy >= 11 && cy <= bottom - 11 &&
                reserved.every(prev => Math.abs(cy - prev) >= 21);
            tag.cy = candidates.filter(allowed)
                .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))[0];
            if (tag.cy != null) reserved.push(tag.cy);
        }

        const inc = tickSize(hi - lo, Math.max(2, (bottom - top) / (thin ? 39 : 54)));
        for (let i = Math.ceil(lo / inc); i * inc <= hi; i++) {
            const py = snap(y(i * inc));
            if (py < top + 6 || py > bottom - 7) continue;
            line(0, py, right, py, grid);
            if (reserved.every(cy => Math.abs(cy - py) > 18)) {
                text(axis.format(i * inc), w - 9, py, tickColor, 'right');
            }
        }

        // Bollinger Band shaded area (drawn behind candles)
        if (layers.boll) {
            const pts = [];
            slice.forEach((b, i) => {
                if (b.bbUp != null && b.bbDn != null) pts.push({i, up: y(b.bbUp), dn: y(b.bbDn), mid: y(b.bbMid)});
            });
            if (pts.length > 1) {
                ctx.beginPath();
                pts.forEach((p, idx) => idx ? ctx.lineTo(x(p.i), p.up) : ctx.moveTo(x(p.i), p.up));
                for (let j = pts.length - 1; j >= 0; j--) ctx.lineTo(x(pts[j].i), pts[j].dn);
                ctx.closePath();
                ctx.fillStyle = '#38bdf814';
                ctx.fill();

                ctx.strokeStyle = '#38bdf888';
                ctx.lineWidth = 1.2;
                ctx.setLineDash([4, 4]);
                for (const key of ['up', 'dn']) {
                    ctx.beginPath();
                    pts.forEach((p, idx) => idx ? ctx.lineTo(x(p.i), p[key]) : ctx.moveTo(x(p.i), p[key]));
                    ctx.stroke();
                }
                ctx.setLineDash([]);
                ctx.strokeStyle = '#38bdf844';
                ctx.lineWidth = 1;
                ctx.beginPath();
                pts.forEach((p, idx) => idx ? ctx.lineTo(x(p.i), p.mid) : ctx.moveTo(x(p.i), p.mid));
                ctx.stroke();
            }
        }

        const barWidth = clamp(Math.floor(unit * .76), 1 / dpi, 24);
        slice.forEach((b, i) => {
            const up = b.cl >= b.o;
            const body = up ? '#edf2fa' : '#647287';
            const wick = up ? '#c7d1df' : '#8390a3';
            const xx = snap(x(i)), a = Math.round(xx - barWidth / 2);
            if (heightV && b.v > 0) {
                const vh = Math.max(1, b.v * vscale);
                rect(a, floor - vh, barWidth, vh, up ? '#197967' : '#a04450');
            }
            line(xx, y(b.h), xx, y(b.l), wick);
            const open = y(b.o), close = y(b.cl);
            rect(a, Math.min(open, close), barWidth, Math.max(1, Math.abs(open - close)), body);
        });
        if (heightV > 36 && maxV > 0 && Math.abs(guide - (bottom + 14)) > 18) {
            text(volume.format(maxV), w - 9, bottom + 14, tickColor, 'right');
        }

        const overlays = [
            ['wap', '#4da9ff'],
            ['ma', '#f3bc5c'],
            ['ema20', '#c084fc'],
            ['ema50', '#f472b6']
        ];
        for (const [key, color] of overlays) {
            if (!layers[key]) continue;
            ctx.strokeStyle = color;
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            slice.forEach((b, i) => {
                if (b[key] == null) return;
                const broken = !i || slice[i - 1][key] == null ||
                    (key === 'wap' && (b.t !== slice[i - 1].t + step || b.t % DAY === 0));
                if (broken) ctx.moveTo(x(i), y(b[key]));
                else ctx.lineTo(x(i), y(b[key]));
            });
            ctx.stroke();
            ctx.lineWidth = 1;
        }

        const tagAt = (py, value, bg) => {
            rect(right + 2, Math.round(py) - 10, w - right - 5, 20, bg);
            text(value, w - 9, py, '#f3f7fc', 'right');
        };
        // Draw paper-trading position zones, entry markers, and draggable SL / TP / order overlays
        if (tradeLines.length) {
            const usedLeftY = [];
            // 1. Subtle shaded profit / risk bands behind lines for open positions
            ctx.save();
            ctx.beginPath();
            ctx.rect(0, top, right, bottom - top);
            ctx.clip();
            for (const tl of tradeLines) {
                if (tl.kind !== 'position' || !Number.isFinite(tl.price)) continue;
                const entryY = y(tl.price);
                const startX = tl.openMs ? clamp(timeToX(tl.openMs), 0, right - 18) : 0;
                const bandW = Math.max(18, right - startX);
                const tpPrice = (tradeDrag && tradeDrag.posId === tl.posId && tradeDrag.field === 'tp') ? tradeDrag.price : tl.tp;
                const slPrice = (tradeDrag && tradeDrag.posId === tl.posId && tradeDrag.field === 'sl') ? tradeDrag.price : tl.sl;
                if (Number.isFinite(tpPrice)) {
                    const tpY = y(tpPrice);
                    ctx.fillStyle = '#22c55e18';
                    ctx.fillRect(startX, Math.min(entryY, tpY), bandW, Math.abs(tpY - entryY));
                }
                if (Number.isFinite(slPrice)) {
                    const slY = y(slPrice);
                    ctx.fillStyle = '#f43f5e18';
                    ctx.fillRect(startX, Math.min(entryY, slY), bandW, Math.abs(slY - entryY));
                }
                // Entry directional triangle marker on the entry candle
                if (tl.openMs && entryY >= top && entryY <= bottom) {
                    const ex = timeToX(tl.openMs);
                    if (ex >= 0 && ex <= right) {
                        const isLong = tl.side === 'long';
                        ctx.fillStyle = isLong ? '#4ddfc1' : '#ff8997';
                        ctx.beginPath();
                        if (isLong) {
                            ctx.moveTo(ex, entryY - 7); ctx.lineTo(ex - 6, entryY + 5); ctx.lineTo(ex + 6, entryY + 5);
                        } else {
                            ctx.moveTo(ex, entryY + 7); ctx.lineTo(ex - 6, entryY - 5); ctx.lineTo(ex + 6, entryY - 5);
                        }
                        ctx.closePath(); ctx.fill();
                    }
                }
            }
            ctx.restore();

            // 2. Horizontal lines, pills & right-axis tags
            for (const tl of tradeLines) {
                const effPrice = (tradeDrag && tl.posId && tradeDrag.posId === tl.posId && tradeDrag.field === tl.field)
                    ? tradeDrag.price : tl.price;
                if (!Number.isFinite(effPrice)) continue;
                const py = y(effPrice);
                if (py < top - 4 || py > bottom + 4) continue;
                const sy = snap(py);
                const isHot = (hoveredTradeLine && tl.posId && hoveredTradeLine.posId === tl.posId && hoveredTradeLine.field === tl.field) ||
                    (tradeDrag && tl.posId && tradeDrag.posId === tl.posId && tradeDrag.field === tl.field);
                ctx.save();
                ctx.strokeStyle = tl.color || '#4ddfc1';
                ctx.lineWidth = isHot ? 2.2 : (tl.width || 1.25);
                if (tl.dash?.length) ctx.setLineDash(tl.dash);
                ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(right, sy); ctx.stroke();
                ctx.setLineDash([]);
                tagAt(clamp(py, 11, bottom - 11), axis.format(effPrice), tl.tagBg || tl.color || '#1f5e54');
                if (tl.label) {
                    let ly = clamp(py, top + 12, bottom - 12);
                    for (const prev of usedLeftY) {
                        if (Math.abs(ly - prev) < 20) ly = clamp(prev + (ly >= prev ? 20 : -20), top + 12, bottom - 12);
                    }
                    usedLeftY.push(ly);
                    const lblTxt = isHot && (tl.field === 'sl' || tl.field === 'tp') ? tl.label + ' ↕' : tl.label;
                    ctx.font = '600 11px "Segoe UI", "Microsoft JhengHei UI", sans-serif';
                    const twW = Math.ceil(ctx.measureText(lblTxt).width) + 14;
                    const rx = left + 4, ry = Math.round(ly) - 10;
                    ctx.fillStyle = tl.pillBg || '#0f1b24e8';
                    ctx.strokeStyle = isHot ? '#ffffff' : (tl.color || '#4ddfc1');
                    ctx.lineWidth = isHot ? 1.5 : 1;
                    ctx.beginPath(); ctx.roundRect(rx, ry, twW, 19, 4); ctx.fill(); ctx.stroke();
                    ctx.fillStyle = tl.pillFg || '#edf3f9';
                    ctx.textAlign = 'left';
                    ctx.fillText(lblTxt, rx + 7, ry + 10);
                }
                ctx.restore();
            }
            ctx.font = (small ? '11px' : '12px') + ' "Segoe UI", "Microsoft JhengHei UI", sans-serif';
            ctx.lineWidth = 1;
        }
        ctx.setLineDash([3, 4]);
        line(0, snap(y(last.cl)), right, snap(y(last.cl)), '#94a4bd8a');
        ctx.setLineDash([]);
        for (const tag of labels) {
            if (tag.cy == null) continue;
            if (Math.abs(tag.cy - y(tag.p)) > 1) {
                line(right - 6, y(tag.p), right + 2, tag.cy, tag.color);
            }
            tagAt(tag.cy, tag.label, tag.color);
        }

        // Render user chart drawings (trendlines, hlines, fibs, boxes, labels, ruler)
        if (drawMgr) {
            drawMgr.render(ctx, drawMap, axis);
            ctx.font = (small ? '11px' : '12px') + ' "Segoe UI", "Microsoft JhengHei UI", sans-serif';
            ctx.lineWidth = 1;
        }

        const bar = slice[index];
        if (tracking) {
            const xx = x(index);
            ctx.setLineDash([4, 3]);
            line(snap(xx), 0, snap(xx), floor, '#abbad1a6');
            line(0, snap(guide), right, snap(guide), '#abbad1a6');
            ctx.setLineDash([]);
            const readout = guide > bottom
                ? volume.format((floor - guide) / vscale)
                : axis.format(getPrice(guide));
            tagAt(guide, readout, '#4f627d');
            const stamp = tw(bar.t, daily);
            const pillW = Math.max(96, Math.ceil(ctx.measureText(stamp).width) + 18);
            const a = clamp(xx - pillW / 2, 0, right - pillW);
            rect(a, floor + 1, pillW, h - floor - 1, '#324259');
            text(stamp, a + pillW / 2, (h + floor) / 2, '#f3f7fc');
        }
        report({
            bar, n, skip, hover: Boolean(tracking),
            viewFrom: slice[0].t, viewTo: last.t, step, interval
        });
    }

    function reset(size) {
        n = Number.isFinite(size) ? size : defaultCount();
        skip = 0;
        yZoom = 1;
        cursor = null;
        gesture = null;
        active.clear();
        draw();
    }

    function clear() {
        bars = [];
        pendingTap = null;
        reset();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
    }

    function setRange(fromMs, toMs) {
        if (!bars.length) return {ok: false};
        const lo = Math.min(fromMs, toMs), hi = Math.max(fromMs, toMs);
        let first = bars.findIndex(b => b.t >= lo);
        if (first < 0) first = Math.max(0, bars.length - 12);
        let lastIdx = -1;
        for (let i = bars.length - 1; i >= 0; i--) {
            if (bars[i].t <= hi) { lastIdx = i; break; }
        }
        if (lastIdx < 0) lastIdx = Math.min(bars.length - 1, first + 11);
        if (lastIdx < first) lastIdx = Math.min(bars.length - 1, first + 11);
        let count = lastIdx - first + 1;
        if (count < 12) {
            const pad = 12 - count;
            first = Math.max(0, first - Math.floor(pad / 2));
            lastIdx = Math.min(bars.length - 1, first + 11);
            count = lastIdx - first + 1;
        }
        n = clamp(count, 12, bars.length);
        skip = clamp(bars.length - 1 - lastIdx, 0, bars.length - n);
        cursor = null;
        gesture = null;
        draw();
        return {ok: true, count: n};
    }

    function getBounds() {
        if (!bars.length) return null;
        const startIdx = clamp(bars.length - skip - n, 0, bars.length - 1);
        const endIdx = clamp(bars.length - skip - 1, 0, bars.length - 1);
        return {
            minTime: bars[0].t,
            maxTime: bars.at(-1).t,
            viewFrom: bars[startIdx].t,
            viewTo: bars[endIdx].t,
            count: bars.length,
            step,
            interval
        };
    }

    function update(data) {
        if (!data?.bars?.length) return;
        const nextStep = data.step_ms || 300_000;
        const nextInterval = data.interval || '5m';
        const nextSym = data.symbol_id || 'NAS100';
        const nextDec = Number.isInteger(data.decimals) ? data.decimals : 2;
        const switched = nextInterval !== interval || nextStep !== step || nextSym !== symbolId;
        const anchor = !switched && skip ? bars[bars.length - skip - 1]?.t : null;
        step = nextStep;
        interval = nextInterval;
        symbolId = nextSym;
        if (nextDec !== decimals) {
            decimals = nextDec;
            price = priceFmt(decimals);
            axis = axisFmt(decimals);
        }
        bars = indicators(data.bars, step);
        if (switched) {
            n = Math.min(defaultCount(), bars.length);
            skip = 0;
            cursor = null;
        } else if (anchor != null) {
            skip = bars.filter(b => b.t > anchor).length;
        }
        drawMgr?.loadSymbol(symbolId);
        draw();
    }

    function fraction(px) {
        return clamp((px - geom.left) / (geom.right - geom.room - geom.left), 0, 1);
    }
    function gestureStart() {
        const [a, b] = active.values();
        const center = b ? (a.x + b.x) / 2 : a.x;
        gesture = {
            distance: b ? Math.max(4, Math.hypot(a.x - b.x, a.y - b.y)) : 0,
            x: center, y: a.y, anchor: skip + n * (1 - fraction(center)), n,
            moved: Boolean(b)
        };
    }
    function zoom(count, px, anchor) {
        n = clamp(Math.round(count), 12, bars.length);
        skip = clamp(Math.round(anchor - n * (1 - fraction(px))), 0, bars.length - n);
        schedule();
    }
    function position(e) {
        const box = canvas.getBoundingClientRect();
        return {x: e.clientX - box.left, y: e.clientY - box.top};
    }
    function hitTradeLine(p) {
        if (!geom?.map || !tradeLines.length || p.x < 0 || p.x > geom.right) return null;
        for (const tl of tradeLines) {
            if (!tl.posId || (tl.field !== 'sl' && tl.field !== 'tp') || !Number.isFinite(tl.price)) continue;
            const py = geom.map.priceToY(tl.price);
            if (Math.abs(p.y - py) <= 9) return tl;
        }
        return null;
    }

    function refreshCursorStyle(p) {
        if (pickMode) { canvas.style.cursor = 'cell'; return; }
        if (yAxisDrag || tradeDrag) { canvas.style.cursor = 'ns-resize'; return; }
        if (geom && p && p.x >= geom.right && p.y <= geom.bottom) { canvas.style.cursor = 'ns-resize'; return; }
        if (hoveredTradeLine) { canvas.style.cursor = 'ns-resize'; return; }
        const dc = drawMgr?.getCursor?.();
        if (dc) { canvas.style.cursor = dc; return; }
        canvas.style.cursor = gesture ? 'grabbing' : 'crosshair';
    }

    listen('pointerdown', e => {
        if (!geom || e.button !== 0 || active.size > 1) return;
        const p = position(e);
        // Right price-axis drag for vertical Y-scale zoom
        if (p.x >= geom.right && p.y <= geom.bottom) {
            yAxisDrag = {startY: p.y, startZoom: yZoom};
            canvas.setPointerCapture(e.pointerId);
            refreshCursorStyle(p);
            return;
        }
        // Dragging live position SL / TP line directly on chart
        if (!pickMode && !e.shiftKey && (!drawMgr || !drawMgr.isBusy())) {
            const hitTl = hitTradeLine(p);
            if (hitTl) {
                tradeDrag = {posId: hitTl.posId, field: hitTl.field, price: hitTl.price};
                canvas.setPointerCapture(e.pointerId);
                refreshCursorStyle(p);
                schedule();
                return;
            }
        }
        if (drawMgr && !pickMode && !e.shiftKey && geom.map && drawMgr.onPointerDown(p.x, p.y, geom.map)) {
            drawConsumed = true;
            canvas.setPointerCapture(e.pointerId);
            refreshCursorStyle(p);
            schedule();
            return;
        }
        active.set(e.pointerId, p);
        canvas.setPointerCapture(e.pointerId);
        gestureStart();
        refreshCursorStyle(p);
    });
    listen('pointermove', e => {
        if (!geom) return;
        const p = position(e);
        if (yAxisDrag) {
            const dy = p.y - yAxisDrag.startY;
            yZoom = clamp(yAxisDrag.startZoom * Math.exp(dy * 0.006), 0.25, 4.0);
            refreshCursorStyle(p);
            schedule();
            return;
        }
        if (tradeDrag && geom.map) {
            const cy = clamp(p.y, geom.top, geom.bottom);
            tradeDrag.price = geom.map.yToPrice(cy);
            cursor = p;
            refreshCursorStyle(p);
            schedule();
            return;
        }
        if (drawConsumed && drawMgr && geom.map) {
            cursor = p;
            drawMgr.onPointerMove(p.x, p.y, geom.map, true);
            refreshCursorStyle(p);
            schedule();
            return;
        }
        if (!active.has(e.pointerId)) {
            if (!gesture && e.pointerType !== 'touch') {
                cursor = p;
                hoveredTradeLine = (!drawMgr || !drawMgr.isBusy()) ? hitTradeLine(p) : null;
                if (drawMgr && geom.map) drawMgr.onPointerMove(p.x, p.y, geom.map, false);
                refreshCursorStyle(p);
                schedule();
            }
            return;
        }
        active.set(e.pointerId, p);
        const [a, b] = active.values();
        if (b) {
            const distance = Math.max(4, Math.hypot(a.x - b.x, a.y - b.y));
            zoom(gesture.n * gesture.distance / distance, (a.x + b.x) / 2, gesture.anchor);
        } else if (gesture.moved || Math.hypot(a.x - gesture.x, a.y - gesture.y) > 4) {
            gesture.moved = true;
            zoom(n, a.x, gesture.anchor);
        }
    });
    function finish(e) {
        if (yAxisDrag) {
            yAxisDrag = null;
            refreshCursorStyle(position(e));
            return;
        }
        if (tradeDrag) {
            const done = tradeDrag;
            tradeDrag = null;
            if (e.type === 'pointerup' && tradeLineDragCb && Number.isFinite(done.price)) {
                tradeLineDragCb(done.posId, done.field, done.price);
            }
            refreshCursorStyle(position(e));
            schedule();
            return;
        }
        if (drawConsumed) {
            drawConsumed = false;
            drawMgr?.onPointerUp();
            refreshCursorStyle(position(e));
            schedule();
            return;
        }
        if (!active.delete(e.pointerId)) return;
        if (active.size && geom) {
            gestureStart();
            gesture.moved = true;
            return;
        }
        const tap = e.type === 'pointerup' && !gesture?.moved;
        gesture = null;
        cursor = tap ? position(e) : null;
        if (tap && geom && cursor && cursor.x >= 0 && cursor.x < geom.right && cursor.y >= geom.top && cursor.y <= geom.bottom) {
            if ((pickMode || e.shiftKey) && pricePickCb) {
                const picked = geom.hi - (geom.hi - geom.lo) * (cursor.y - geom.top) / (geom.bottom - geom.top);
                if (Number.isFinite(picked) && picked > 0) {
                    pickMode = false;
                    canvas.style.cursor = 'crosshair';
                    pricePickCb(picked);
                }
            }
        }
        if (tap && e.pointerType === 'touch') {
            if (pendingTap && e.timeStamp - pendingTap.when < 320 &&
                Math.hypot(cursor.x - pendingTap.x, cursor.y - pendingTap.y) < 28) {
                pendingTap = null;
                reset();
                return;
            }
            pendingTap = {...cursor, when: e.timeStamp};
        }
        schedule();
    }
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) listen(event, finish);
    listen('pointerleave', e => {
        if (!gesture && e.pointerType !== 'touch') {
            cursor = null;
            schedule();
        }
    });
    listen('wheel', e => {
        if (!geom || !e.deltaY || e.ctrlKey) return;
        e.preventDefault();
        cursor = position(e);
        const scale = e.deltaMode ? .16 : clamp(Math.abs(e.deltaY) * .002, .025, .25);
        const direction = Math.sign(e.deltaY);
        const delta = Math.max(1, Math.round(n * scale));
        zoom(n + direction * delta, cursor.x, skip + n * (1 - fraction(cursor.x)));
    });
    listen('dblclick', () => { if (!drawMgr?.isBusy()) reset(); });
    listen('keydown', e => {
        if (!geom || e.altKey || gesture) return;
        if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
            if (drawMgr?.undo()) { e.preventDefault(); schedule(); }
            return;
        }
        if (e.ctrlKey || e.metaKey) return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && drawMgr?.deleteSelected()) {
            e.preventDefault();
            schedule();
            return;
        }
        if (e.key === 'Escape') {
            if (drawMgr?.cancelActive()) { e.preventDefault(); schedule(); return; }
            reset(n);
        } else if (e.key === 'End') {
            reset(n);
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            const at = cursor ? clamp(Math.floor((cursor.x - geom.left) / geom.unit), 0, n - 1) : n - 1;
            const next = at + (e.key === 'ArrowRight' ? 1 : -1);
            if (next < 0) skip++;
            if (next >= n) skip--;
            cursor = {x: geom.left + (clamp(next, 0, n - 1) + .5) * geom.unit, y: geom.floor / 2};
            draw();
        } else if (['+', '-', '='].includes(e.key)) {
            zoom(n * (e.key === '-' ? 1.2 : .83), geom.right, skip);
            cursor = null;
        } else return;
        e.preventDefault();
    });
    const observer = new ResizeObserver(schedule);
    observer.observe(canvas);
    return {
        update, clear, reset, setRange, getBounds, resize: draw,
        setTradeLines(lines) {
            tradeLines = Array.isArray(lines) ? lines : [];
            schedule();
        },
        onPricePick(cb) { pricePickCb = cb; },
        onTradeLineDrag(cb) { tradeLineDragCb = cb; },
        armPricePick(activePick) {
            pickMode = Boolean(activePick);
            canvas.style.cursor = pickMode ? 'cell' : 'crosshair';
        },
        toggle(key, on) {
            if (!Object.hasOwn(layers, key)) return;
            layers[key] = on == null ? !layers[key] : Boolean(on);
            draw();
        },
        destroy() {
            observer.disconnect();
            listeners.abort();
            active.clear();
            if (frame) cancelAnimationFrame(frame);
            ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
        }
    };
}
