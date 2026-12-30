// Manual Paper Trading Terminal module for Kronos Live Desk.
// Renders the side Order Ticket, bottom Portfolio Dock (Positions / Orders / History / Performance),
// chart trade-line overlays (Entry / SL / TP / Limit / Stop), and click-chart-to-pick-price.

export function createPaperDesk({
    ticketRoot,
    dockRoot,
    api,
    note,
    open,
    modal,
    esc,
    fmt,
    dt,
    getContext,
    getLivePrice,
    setTradeLines,
    onPricePick,
    armPricePick,
    onSwitchSymbol,
}) {
    let state = null
    let dockTab = 'positions'
    let side = 'long'          // 'long' | 'short'
    let orderType = 'market'   // 'market' | 'limit' | 'stop'
    let marginVal = 500
    let leverage = 5
    let priceInput = ''
    let slInput = ''
    let tpInput = ''
    let noteInput = ''
    let pickTarget = null      // null | 'price' | 'sl' | 'tp'
    let submitting = false
    let visible = true

    const decFor = symId => {
        const ctx = getContext()
        const spec = (ctx.symbols || []).find(s => s.id === symId)
        return spec ? Math.max(spec.decimals ?? 2, 2) : 2
    }
    const fmtP = (v, symId) => v == null || !Number.isFinite(Number(v)) ? '—' : fmt(Number(v), decFor(symId))
    const fmtUsd = v => {
        if (v == null || !Number.isFinite(Number(v))) return '—'
        const n = Number(v)
        return (n >= 0 ? '+$' : '-$') + fmt(Math.abs(n), 2)
    }
    const fmtBal = v => v == null || !Number.isFinite(Number(v)) ? '—' : '$' + fmt(Number(v), 2)
    const fmtHold = sec => {
        sec = Math.max(0, Number(sec) || 0)
        if (sec < 60) return sec + '秒'
        if (sec < 3600) return Math.floor(sec / 60) + '分' + (sec % 60 ? (sec % 60) + '秒' : '')
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
        return h + '時' + (m ? m + '分' : '')
    }

    // Hook chart price-pick callback
    onPricePick?.(pickedPrice => {
        const ctx = getContext()
        const dec = decFor(ctx.symbolId)
        const rounded = Number(pickedPrice).toFixed(dec)
        if (pickTarget === 'price') {
            priceInput = rounded
        } else if (pickTarget === 'sl') {
            slInput = rounded
        } else if (pickTarget === 'tp') {
            tpInput = rounded
        } else if (orderType !== 'market') {
            priceInput = rounded
        } else {
            // Shift-click without armed target: smartly assign SL or TP relative to live price
            const lp = getLivePrice()
            if (lp) {
                const isTp = side === 'long' ? pickedPrice > lp : pickedPrice < lp
                if (isTp) tpInput = rounded
                else slInput = rounded
            }
        }
        pickTarget = null
        armPricePick?.(false)
        renderTicket(true)
    })

    function pushChartLines() {
        if (!setTradeLines) return
        const ctx = getContext()
        const sym = ctx.symbolId
        if (!state || !sym) {
            setTradeLines([])
            return
        }
        const lines = []
        for (const p of state.positions || []) {
            if (p.symbol_id !== sym) continue
            const isLong = p.side === 'long'
            const pnl = Number(p.unrealized_pnl || 0)
            const pnlStr = (pnl >= 0 ? '+$' : '-$') + fmt(Math.abs(pnl), 2)
            const roeStr = (p.roe_pct >= 0 ? '+' : '') + fmt(p.roe_pct, 1) + '%'
            lines.push({
                kind: 'position',
                posId: p.id,
                side: p.side,
                openMs: p.open_ms || null,
                tp: p.tp != null ? Number(p.tp) : null,
                sl: p.sl != null ? Number(p.sl) : null,
                price: Number(p.entry_price),
                color: isLong ? '#4ddfc1' : '#ff8997',
                tagBg: isLong ? '#186859' : '#8d3242',
                pillBg: isLong ? '#0d2624ee' : '#2b1219ee',
                pillFg: isLong ? '#a6f6e5' : '#ffc0c8',
                width: 1.6,
                dash: [],
                label: (isLong ? '▲ 多 ' : '▼ 空 ') + p.leverage + 'x · ' + pnlStr + ' (' + roeStr + ')',
            })
            if (p.tp != null) {
                lines.push({
                    kind: 'tp',
                    posId: p.id,
                    field: 'tp',
                    price: Number(p.tp),
                    color: '#34d399',
                    tagBg: '#166534',
                    pillBg: '#0c2418e8',
                    pillFg: '#86efac',
                    width: 1.25,
                    dash: [5, 4],
                    label: '止盈 TP',
                })
            }
            if (p.sl != null) {
                lines.push({
                    kind: 'sl',
                    posId: p.id,
                    field: 'sl',
                    price: Number(p.sl),
                    color: '#fb7185',
                    tagBg: '#881337',
                    pillBg: '#2a0f18e8',
                    pillFg: '#fda4af',
                    width: 1.25,
                    dash: [5, 4],
                    label: '止損 SL',
                })
            }
        }
        for (const o of state.orders || []) {
            if (o.symbol_id !== sym) continue
            const isLong = o.side === 'long'
            const typeLbl = o.order_type === 'limit' ? '限價' : '條件'
            lines.push({
                price: Number(o.trigger_price),
                color: '#f3bc5c',
                tagBg: '#855d22',
                pillBg: '#281f0ee8',
                pillFg: '#fde68a',
                width: 1.2,
                dash: [3, 3],
                label: typeLbl + (isLong ? '買多 ' : '賣空 ') + o.leverage + 'x ($' + fmt(o.margin, 0) + ')',
            })
        }
        setTradeLines(lines)
    }

    function drawEquityCanvas(canvas) {
        const curve = state?.stats?.equity_curve
        if (!canvas || !curve || curve.length < 2) return
        const g = canvas.getContext('2d')
        const w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h) return
        const dpi = window.devicePixelRatio || 1
        canvas.width = Math.round(w * dpi)
        canvas.height = Math.round(h * dpi)
        g.setTransform(dpi, 0, 0, dpi, 0, 0)
        g.clearRect(0, 0, w, h)

        const initBal = Number(state.initial_balance || 10000)
        const vals = curve.map(p => Number(p.equity)).concat([initBal])
        const lo = Math.min(...vals), hi = Math.max(...vals)
        const span = hi - lo || initBal * 0.01 || 1
        const lower = lo - span * 0.12, upper = hi + span * 0.12
        const left = 10, right = w - 74, top = 14, bottom = h - 24
        const xx = i => left + (right - left) * (i / Math.max(1, curve.length - 1))
        const yy = v => top + (bottom - top) * (upper - v) / (upper - lower)

        g.font = '11px "Segoe UI","Microsoft JhengHei",sans-serif'
        g.textBaseline = 'middle'
        for (let k = 0; k <= 4; k++) {
            const val = lower + (upper - lower) * (k / 4)
            const py = Math.round(yy(val)) + 0.5
            g.strokeStyle = '#222d3b'; g.lineWidth = 1
            g.beginPath(); g.moveTo(left, py); g.lineTo(right, py); g.stroke()
            g.fillStyle = '#8d9db4'; g.textAlign = 'right'
            g.fillText('$' + fmt(val, 0), w - 6, py)
        }

        // Baseline
        const y0 = Math.round(yy(initBal)) + 0.5
        g.setLineDash([4, 4]); g.strokeStyle = '#64748b88'
        g.beginPath(); g.moveTo(left, y0); g.lineTo(right, y0); g.stroke()
        g.setLineDash([])

        const lastEq = Number(curve.at(-1).equity)
        const col = lastEq >= initBal ? '#4ddfc1' : '#ff8997'
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), yy(p.equity)) : g.moveTo(xx(i), yy(p.equity)))
        g.strokeStyle = col; g.lineWidth = 2.2; g.stroke()

        g.lineTo(xx(curve.length - 1), bottom); g.lineTo(xx(0), bottom); g.closePath()
        const grad = g.createLinearGradient(0, top, 0, bottom)
        grad.addColorStop(0, col + '30'); grad.addColorStop(1, col + '02')
        g.fillStyle = grad; g.fill()

        g.fillStyle = '#91a0b6'
        g.textAlign = 'left'; g.fillText('起始', left, h - 10)
        g.textAlign = 'right'; g.fillText(dt(curve.at(-1).t), right, h - 10)
    }

    function calcPreview() {
        const ctx = getContext()
        const lp = getLivePrice()
        const refP = orderType === 'market' ? lp : (Number(priceInput) || lp)
        const m = Math.max(0, Number(marginVal) || 0)
        const lev = Math.max(1, Number(leverage) || 1)
        const notional = m * lev
        const qty = refP > 0 ? notional / refP : 0
        const feeBps = orderType === 'limit' ? (state?.maker_fee_bps ?? 2) : (state?.taker_fee_bps ?? 4)
        const estFee = notional * (feeBps / 10000)
        const liq = refP > 0
            ? (side === 'long' ? refP * (1 - 0.9 / lev) : refP * (1 + 0.9 / lev))
            : null

        const slNum = slInput !== '' ? Number(slInput) : null
        const tpNum = tpInput !== '' ? Number(tpInput) : null
        const sign = side === 'long' ? 1 : -1
        let slUsd = null, tpUsd = null, rr = null
        if (refP > 0 && notional > 0) {
            if (slNum > 0) slUsd = notional * ((slNum - refP) / refP) * sign
            if (tpNum > 0) tpUsd = notional * ((tpNum - refP) / refP) * sign
            if (slUsd != null && slUsd < 0 && tpUsd != null && tpUsd > 0) {
                rr = tpUsd / Math.abs(slUsd)
            }
        }
        return {sym: ctx.symbolId, lp, refP, m, lev, notional, qty, estFee, liq, slUsd, tpUsd, rr}
    }

    function renderTicket(forceFull = false) {
        if (!ticketRoot) return
        ticketRoot.hidden = !visible
        if (!visible) return
        if (!forceFull && ticketRoot.contains(document.activeElement) && document.activeElement.matches('input')) {
            updateTicketLiveNumbers()
            return
        }
        const ctx = getContext()
        const pv = calcPreview()
        const dec = decFor(ctx.symbolId)
        const free = state ? state.free_margin : 0
        const equity = state ? state.equity : 0
        const retPct = state ? state.total_return_pct : 0
        const unreal = state ? state.unrealized_pnl : 0

        ticketRoot.innerHTML = `
        <div class="pt-head">
          <div>
            <h2>模擬盤下單</h2>
            <span class="sub">${esc(ctx.symbolName)} · 永續模擬</span>
          </div>
          <button id="ptAccountBtn" class="border pt-mini" title="模擬帳戶設定、入金與重置">帳戶 / 重置</button>
        </div>

        <div class="pt-acct">
          <div><span>帳戶淨值</span><strong>${fmtBal(equity)}</strong><small class="${retPct >= 0 ? 'sig-bull' : 'sig-bear'}">${retPct >= 0 ? '+' : ''}${fmt(retPct, 2)}%</small></div>
          <div><span>可用保證金</span><strong>${fmtBal(free)}</strong><small class="${unreal >= 0 ? 'sig-bull' : 'sig-bear'}">浮盈 ${fmtUsd(unreal)}</small></div>
        </div>

        <div class="pt-sides">
          <button type="button" class="pt-side long ${side === 'long' ? 'on' : ''}" data-side="long">做多 Long ▲</button>
          <button type="button" class="pt-side short ${side === 'short' ? 'on' : ''}" data-side="short">做空 Short ▼</button>
        </div>

        <div class="pt-types">
          <button type="button" class="${orderType === 'market' ? 'on' : ''}" data-otype="market">市價</button>
          <button type="button" class="${orderType === 'limit' ? 'on' : ''}" data-otype="limit">限價掛單</button>
          <button type="button" class="${orderType === 'stop' ? 'on' : ''}" data-otype="stop">突破條件單</button>
        </div>

        <div class="pt-body">
          ${orderType !== 'market' ? `
          <div class="pt-field">
            <div class="between"><label for="ptPrice">${orderType === 'limit' ? '限價委託價' : '突破觸發價'}</label>
              <button type="button" class="pt-pick ${pickTarget === 'price' ? 'on' : ''}" data-pick="price">${pickTarget === 'price' ? '點擊K線圖中…' : '點圖取價'}</button>
            </div>
            <input type="number" id="ptPrice" step="any" placeholder="${pv.lp ? fmt(pv.lp, dec) : '輸入價格'}" value="${esc(priceInput)}">
            <div class="pt-chips">
              ${(orderType === 'limit'
                ? (side === 'long' ? [-0.2, -0.5, -1.0] : [0.2, 0.5, 1.0])
                : (side === 'long' ? [0.15, 0.3, 0.6] : [-0.15, -0.3, -0.6])
              ).map(pct => `<button type="button" data-poff="${pct}">${pct > 0 ? '+' : ''}${pct}%</button>`).join('')}
            </div>
          </div>` : ''}

          <div class="pt-field">
            <div class="between"><label for="ptMargin">保證金 (USD)</label><span class="sub">可用 ${fmtBal(free)}</span></div>
            <input type="number" id="ptMargin" min="10" step="10" value="${esc(marginVal)}">
            <div class="pt-chips">
              ${[10, 25, 50, 75, 100].map(p => `<button type="button" data-mpct="${p}">${p}%</button>`).join('')}
            </div>
          </div>

          <div class="pt-field">
            <div class="between"><label>槓桿倍數</label><b>${leverage}x</b></div>
            <div class="pt-chips pt-levs">
              ${[1, 2, 3, 5, 10, 20, 50].map(v => `<button type="button" class="${leverage === v ? 'on' : ''}" data-lev="${v}">${v}x</button>`).join('')}
            </div>
          </div>

          <div class="pt-sltp">
            <div class="pt-field">
              <div class="between"><label for="ptTp">止盈 TP</label><button type="button" class="pt-pick ${pickTarget === 'tp' ? 'on' : ''}" data-pick="tp">${pickTarget === 'tp' ? '點圖…' : '點圖'}</button></div>
              <input type="number" id="ptTp" step="any" placeholder="選填" value="${esc(tpInput)}">
            </div>
            <div class="pt-field">
              <div class="between"><label for="ptSl">止損 SL</label><button type="button" class="pt-pick ${pickTarget === 'sl' ? 'on' : ''}" data-pick="sl">${pickTarget === 'sl' ? '點圖…' : '點圖'}</button></div>
              <input type="number" id="ptSl" step="any" placeholder="選填" value="${esc(slInput)}">
            </div>
          </div>
          <div class="pt-chips">
            <button type="button" data-rr="0.3,0.6">±0.3/0.6%</button>
            <button type="button" data-rr="0.5,1.0">±0.5/1%</button>
            <button type="button" data-rr="1.0,2.0">±1/2%</button>
            <button type="button" data-rr="clear">清空</button>
          </div>

          ${(pv.slUsd != null || pv.tpUsd != null) ? `
          <div class="pt-rrbox">
            ${pv.tpUsd != null ? `<span>止盈 <b class="${pv.tpUsd >= 0 ? 'sig-bull' : 'sig-bear'}">${fmtUsd(pv.tpUsd)}</b></span>` : ''}
            ${pv.slUsd != null ? `<span>止損 <b class="${pv.slUsd >= 0 ? 'sig-bull' : 'sig-bear'}">${fmtUsd(pv.slUsd)}</b></span>` : ''}
            ${pv.rr != null ? `<span>風報比 <b>1 : ${fmt(pv.rr, 2)}</b></span>` : ''}
          </div>` : ''}

          <div class="pt-field">
            <input type="text" id="ptNote" maxlength="80" placeholder="交易筆記（選填，例如：回踩 VWAP 做多）" value="${esc(noteInput)}">
          </div>

          <div class="pt-summary">
            <div><span>倉位名目</span><b>${fmtBal(pv.notional)}</b></div>
            <div><span>預估強平價</span><b class="sig-bear">${pv.liq ? fmt(pv.liq, dec) : '—'}</b></div>
            <div><span>開倉手續費</span><b>$${fmt(pv.estFee, 2)}</b></div>
          </div>

          <button type="button" id="ptSubmit" class="pt-submit ${side}" ${submitting || !pv.lp ? 'disabled' : ''}>
            ${submitting ? '送出委託中…' : (orderType === 'market' ? '市價' : orderType === 'limit' ? '限價' : '條件') + (side === 'long' ? '做多 ' : '做空 ') + esc(ctx.symbolName) + (pv.refP ? ' @ ' + fmt(pv.refP, dec) : '')}
          </button>
          <small class="pt-tip">提示：按住 <code>Shift</code> 直接點 K 線圖可快速填入止盈／止損價。</small>
        </div>`

        // Bind ticket controls
        ticketRoot.querySelector('#ptAccountBtn').onclick = openAccountDialog
        ticketRoot.querySelectorAll('[data-side]').forEach(b => {
            b.onclick = () => { side = b.dataset.side; renderTicket(true) }
        })
        ticketRoot.querySelectorAll('[data-otype]').forEach(b => {
            b.onclick = () => {
                orderType = b.dataset.otype
                if (orderType !== 'market' && !priceInput && pv.lp) {
                    const off = orderType === 'limit' ? (side === 'long' ? -0.002 : 0.002) : (side === 'long' ? 0.002 : -0.002)
                    priceInput = (pv.lp * (1 + off)).toFixed(dec)
                }
                renderTicket(true)
            }
        })
        const pEl = ticketRoot.querySelector('#ptPrice')
        if (pEl) pEl.oninput = () => { priceInput = pEl.value; updateTicketReadout() }
        const mEl = ticketRoot.querySelector('#ptMargin')
        mEl.oninput = () => { marginVal = mEl.value; updateTicketReadout() }
        const tpEl = ticketRoot.querySelector('#ptTp')
        tpEl.oninput = () => { tpInput = tpEl.value; updateTicketReadout() }
        const slEl = ticketRoot.querySelector('#ptSl')
        slEl.oninput = () => { slInput = slEl.value; updateTicketReadout() }
        const nEl = ticketRoot.querySelector('#ptNote')
        nEl.oninput = () => { noteInput = nEl.value }

        ticketRoot.querySelectorAll('[data-poff]').forEach(b => {
            b.onclick = () => {
                const lp = getLivePrice(); if (!lp) return
                priceInput = (lp * (1 + Number(b.dataset.poff) / 100)).toFixed(dec)
                renderTicket(true)
            }
        })
        ticketRoot.querySelectorAll('[data-mpct]').forEach(b => {
            b.onclick = () => {
                const pct = Number(b.dataset.mpct) / 100
                const feePad = 1 + leverage * ((state?.taker_fee_bps ?? 4) / 10000)
                const raw = Math.floor((free * pct / (pct >= 0.99 ? feePad : 1)) * 100) / 100
                marginVal = Math.max(10, Math.round(raw))
                renderTicket(true)
            }
        })
        ticketRoot.querySelectorAll('[data-lev]').forEach(b => {
            b.onclick = () => { leverage = Number(b.dataset.lev); renderTicket(true) }
        })
        ticketRoot.querySelectorAll('[data-pick]').forEach(b => {
            b.onclick = () => {
                const t = b.dataset.pick
                pickTarget = pickTarget === t ? null : t
                armPricePick?.(Boolean(pickTarget))
                renderTicket(true)
            }
        })
        ticketRoot.querySelectorAll('[data-rr]').forEach(b => {
            b.onclick = () => {
                if (b.dataset.rr === 'clear') { slInput = ''; tpInput = ''; renderTicket(true); return }
                const [slPct, tpPct] = b.dataset.rr.split(',').map(Number)
                const base = (orderType !== 'market' && Number(priceInput) > 0) ? Number(priceInput) : getLivePrice()
                if (!base) return
                if (side === 'long') {
                    slInput = (base * (1 - slPct / 100)).toFixed(dec)
                    tpInput = (base * (1 + tpPct / 100)).toFixed(dec)
                } else {
                    slInput = (base * (1 + slPct / 100)).toFixed(dec)
                    tpInput = (base * (1 - tpPct / 100)).toFixed(dec)
                }
                renderTicket(true)
            }
        })
        ticketRoot.querySelector('#ptSubmit').onclick = submitOrder
    }

    function updateTicketLiveNumbers() {
        const acctEl = ticketRoot?.querySelector('.pt-acct')
        if (acctEl && state) {
            const retPct = state.total_return_pct
            const unreal = state.unrealized_pnl
            acctEl.innerHTML = `
              <div><span>帳戶淨值</span><strong>${fmtBal(state.equity)}</strong><small class="${retPct >= 0 ? 'sig-bull' : 'sig-bear'}">${retPct >= 0 ? '+' : ''}${fmt(retPct, 2)}%</small></div>
              <div><span>可用保證金</span><strong>${fmtBal(state.free_margin)}</strong><small class="${unreal >= 0 ? 'sig-bull' : 'sig-bear'}">浮盈 ${fmtUsd(unreal)}</small></div>`
        }
        updateTicketReadout()
    }

    function updateTicketReadout() {
        const pv = calcPreview()
        const ctx = getContext()
        const dec = decFor(ctx.symbolId)
        const sumEl = ticketRoot?.querySelector('.pt-summary')
        if (sumEl) {
            sumEl.innerHTML = `
            <div><span>倉位名目</span><b>${fmtBal(pv.notional)}</b></div>
            <div><span>預估強平價</span><b class="sig-bear">${pv.liq ? fmt(pv.liq, dec) : '—'}</b></div>
            <div><span>開倉手續費</span><b>$${fmt(pv.estFee, 2)}</b></div>`
        }
        const subBtn = ticketRoot?.querySelector('#ptSubmit')
        if (subBtn && !submitting) {
            subBtn.textContent = (orderType === 'market' ? '市價' : orderType === 'limit' ? '限價' : '條件') +
                (side === 'long' ? '做多 ' : '做空 ') + ctx.symbolName + (pv.refP ? ' @ ' + fmt(pv.refP, dec) : '')
        }
    }

    async function submitOrder() {
        if (submitting) return
        const ctx = getContext()
        const lp = getLivePrice()
        submitting = true
        renderTicket()
        try {
            const payload = {
                symbol: ctx.symbolId,
                side,
                order_type: orderType,
                margin: Number(marginVal),
                leverage,
                price: orderType === 'market' ? null : (priceInput !== '' ? Number(priceInput) : null),
                sl: slInput !== '' ? Number(slInput) : null,
                tp: tpInput !== '' ? Number(tpInput) : null,
                note: noteInput,
                live_price: lp,
            }
            const res = await api('paper/order', payload)
            state = res.state
            noteInput = ''
            if (orderType !== 'market') priceInput = ''
            dockTab = res.kind === 'order' ? 'orders' : 'positions'
            note(res.kind === 'position'
                ? `已成交：${ctx.symbolName} ${side === 'long' ? '做多' : '做空'} ${leverage}x @ ${fmtP(res.position.entry_price, ctx.symbolId)}`
                : `已掛單：${ctx.symbolName} ${orderType === 'limit' ? '限價' : '條件'}${side === 'long' ? '做多' : '做空'} @ ${fmtP(res.order.trigger_price, ctx.symbolId)}`)
            setTimeout(() => note(), 3500)
        } catch (e) {
            note(e.message, true)
        } finally {
            submitting = false
            renderAll()
        }
    }

    function renderDock() {
        if (!dockRoot) return
        if (!state) {
            dockRoot.innerHTML = '<section class="panel"><div class="head" style="padding-bottom:14px"><h2>模擬盤持倉與帳務</h2><span class="sub">正在讀取模擬帳戶…</span></div></section>'
            return
        }
        const pos = state.positions || []
        const ords = state.orders || []
        const hist = state.history || []
        const st = state.stats || {}

        let bodyHtml = ''
        if (dockTab === 'positions') {
            bodyHtml = pos.length ? `
            <div class="tablewrap"><table>
              <thead><tr>
                <th>標的 / 方向</th><th>保證金 / 名目</th><th>進場價</th><th>標記價</th><th>強平價</th><th>止盈 / 止損</th><th>浮動損益 (ROE)</th><th>操作</th>
              </tr></thead>
              <tbody>${pos.map(p => {
                const isLong = p.side === 'long'
                const pnlCls = p.unrealized_pnl >= 0 ? 'sig-bull' : 'sig-bear'
                return `<tr>
                  <td>
                    <button type="button" class="linkbtn" data-jumpsym="${esc(p.symbol_id)}">${esc(p.symbol_name)}</button>
                    <span class="pt-badge ${isLong ? 'long' : 'short'}">${isLong ? '多' : '空'} ${p.leverage}x</span>
                    ${p.note ? `<small class="pt-note-inline">${esc(p.note)}</small>` : ''}
                  </td>
                  <td>${fmtBal(p.margin)} <small class="sub">/ ${fmtBal(p.notional)}</small></td>
                  <td>${fmtP(p.entry_price, p.symbol_id)}</td>
                  <td>${fmtP(p.mark_price, p.symbol_id)}</td>
                  <td class="sig-bear">${fmtP(p.liq_price, p.symbol_id)}</td>
                  <td>
                    <span class="sig-bull">${p.tp != null ? fmtP(p.tp, p.symbol_id) : '—'}</span> /
                    <span class="sig-bear">${p.sl != null ? fmtP(p.sl, p.symbol_id) : '—'}</span>
                  </td>
                  <td class="${pnlCls}"><b>${fmtUsd(p.unrealized_pnl)}</b> <small>(${p.roe_pct >= 0 ? '+' : ''}${fmt(p.roe_pct, 2)}%)</small></td>
                  <td class="pt-ops">
                    <button type="button" class="border pt-op" data-mod="${esc(p.id)}">SL/TP</button>
                    <button type="button" class="border pt-op" data-be="${esc(p.id)}" title="將止損移至保本價（含手續費）">保本</button>
                    <button type="button" class="border pt-op" data-half="${esc(p.id)}">平50%</button>
                    <button type="button" class="border pt-op" data-rev="${esc(p.id)}">反手</button>
                    <button type="button" class="border pt-op danger" data-close="${esc(p.id)}">平倉</button>
                  </td>
                </tr>`
              }).join('')}</tbody>
            </table></div>` : '<div class="pt-empty">目前沒有模擬持倉。從右側面板選擇做多／做空即可開始實戰模擬。</div>'
        } else if (dockTab === 'orders') {
            bodyHtml = ords.length ? `
            <div class="tablewrap"><table>
              <thead><tr><th>標的 / 類型</th><th>委託價</th><th>保證金 / 名目</th><th>止盈 / 止損</th><th>建立時間</th><th>操作</th></tr></thead>
              <tbody>${ords.map(o => {
                const isLong = o.side === 'long'
                return `<tr>
                  <td>
                    <button type="button" class="linkbtn" data-jumpsym="${esc(o.symbol_id)}">${esc(o.symbol_name)}</button>
                    <span class="pt-badge ${isLong ? 'long' : 'short'}">${o.order_type === 'limit' ? '限價' : '條件'}${isLong ? '做多' : '做空'} ${o.leverage}x</span>
                    ${o.note ? `<small class="pt-note-inline">${esc(o.note)}</small>` : ''}
                  </td>
                  <td><b>${fmtP(o.trigger_price, o.symbol_id)}</b></td>
                  <td>${fmtBal(o.margin)} <small class="sub">/ ${fmtBal(o.notional)}</small></td>
                  <td><span class="sig-bull">${o.tp != null ? fmtP(o.tp, o.symbol_id) : '—'}</span> / <span class="sig-bear">${o.sl != null ? fmtP(o.sl, o.symbol_id) : '—'}</span></td>
                  <td>${dt(o.created_at)}</td>
                  <td><button type="button" class="border pt-op danger" data-cancel="${esc(o.id)}">撤單</button></td>
                </tr>`
              }).join('')}</tbody>
            </table></div>` : '<div class="pt-empty">目前沒有委託掛單。切換至「限價掛單」或「突破條件單」即可掛價等待觸發。</div>'
        } else if (dockTab === 'history') {
            bodyHtml = hist.length ? `
            <div class="tabletools"><small>最近 ${hist.length} 筆已平倉交易（含開平倉手續費）</small><button type="button" id="ptExportCsv" class="border pt-mini">匯出成交 CSV</button></div>
            <div class="tablewrap"><table>
              <thead><tr><th>平倉時間</th><th>標的 / 方向</th><th>進場 → 出場</th><th>保證金</th><th>手續費</th><th>淨損益 (ROE)</th><th>平倉原因</th><th>持倉時間</th></tr></thead>
              <tbody>${hist.map(t => {
                const isLong = t.side === 'long'
                const cls = t.pnl >= 0 ? 'sig-bull' : 'sig-bear'
                return `<tr>
                  <td>${dt(t.exit_time)}</td>
                  <td>
                    <button type="button" class="linkbtn" data-jumpsym="${esc(t.symbol_id)}">${esc(t.symbol_name)}</button>
                    <span class="pt-badge ${isLong ? 'long' : 'short'}">${isLong ? '多' : '空'} ${t.leverage}x</span>
                    ${t.note ? `<small class="pt-note-inline">${esc(t.note)}</small>` : ''}
                  </td>
                  <td>${fmtP(t.entry_price, t.symbol_id)} → ${fmtP(t.exit_price, t.symbol_id)}</td>
                  <td>${fmtBal(t.margin)}</td>
                  <td>$${fmt(t.fee, 2)}</td>
                  <td class="${cls}"><b>${fmtUsd(t.pnl)}</b> <small>(${t.roe_pct >= 0 ? '+' : ''}${fmt(t.roe_pct, 1)}%)</small></td>
                  <td>${esc(t.exit_reason)}</td>
                  <td>${fmtHold(t.hold_sec)}</td>
                </tr>`
              }).join('')}</tbody>
            </table></div>` : '<div class="pt-empty">尚無已平倉紀錄。</div>'
        } else {
            const retCls = state.total_return_pct >= 0 ? 'sig-bull' : 'sig-bear'
            const realCls = (st.realized_pnl || 0) >= 0 ? 'sig-bull' : 'sig-bear'
            bodyHtml = `
            <div class="metrics">
              <div><button type="button">帳戶總淨值</button><strong class="${retCls}">${fmtBal(state.equity)}</strong><span>${state.total_return_pct >= 0 ? '+' : ''}${fmt(state.total_return_pct, 2)}%（起始 ${fmtBal(state.initial_balance)}）</span></div>
              <div><button type="button">已實現淨損益</button><strong class="${realCls}">${fmtUsd(st.realized_pnl)}</strong><span>累積手續費 $${fmt(st.total_fees, 2)}</span></div>
              <div><button type="button">勝率 / 筆數</button><strong>${st.win_rate_pct != null ? fmt(st.win_rate_pct, 1) + '%' : '—'}</strong><span>${st.win_trades || 0} 勝 / ${st.loss_trades || 0} 負（共 ${st.total_trades || 0} 筆）</span></div>
              <div><button type="button">獲利因子 (PF)</button><strong>${st.profit_factor != null ? fmt(st.profit_factor, 2) : '—'}</strong><span>${st.streak ? (st.streak > 0 ? '目前 ' + st.streak + ' 連勝' : '目前 ' + Math.abs(st.streak) + ' 連敗') : '尚無連勝紀錄'}</span></div>
              <div><button type="button">最大回撤 (MDD)</button><strong class="sig-bear">-${fmt(st.max_drawdown_pct || 0, 2)}%</strong><span>單筆最大虧損 ${st.worst_trade != null ? fmtUsd(st.worst_trade) : '—'}</span></div>
              <div><button type="button">平均獲利 / 虧損</button><strong>${st.avg_win != null ? fmtUsd(st.avg_win) : '—'}</strong><span>平均虧損 ${st.avg_loss != null ? fmtUsd(st.avg_loss) : '—'} · 最佳 ${st.best_trade != null ? fmtUsd(st.best_trade) : '—'}</span></div>
            </div>
            ${(st.equity_curve?.length || 0) >= 2
                ? '<div class="plotbox" style="height:210px;margin-bottom:10px"><canvas id="ptEquityCanvas" aria-label="模擬盤淨值曲線"></canvas></div>'
                : '<div class="pt-empty">平倉至少 1 筆交易後即顯示模擬盤淨值曲線。</div>'}`
        }

        dockRoot.innerHTML = `
        <section class="panel result pt-dock">
          <div class="resulthead">
            <div class="tabs">
              <button type="button" class="${dockTab === 'positions' ? 'on' : ''}" data-dtab="positions">當前持倉 <span class="pt-cnt">${pos.length}</span></button>
              <button type="button" class="${dockTab === 'orders' ? 'on' : ''}" data-dtab="orders">委託掛單 <span class="pt-cnt">${ords.length}</span></button>
              <button type="button" class="${dockTab === 'history' ? 'on' : ''}" data-dtab="history">歷史成交 <span class="pt-cnt">${hist.length}</span></button>
              <button type="button" class="${dockTab === 'stats' ? 'on' : ''}" data-dtab="stats">績效分析</button>
            </div>
            <div class="flex pt-dock-tools">
              <span class="sub">浮動 <b class="${state.unrealized_pnl >= 0 ? 'sig-bull' : 'sig-bear'}">${fmtUsd(state.unrealized_pnl)}</b> · 已實現 <b class="${(st.realized_pnl || 0) >= 0 ? 'sig-bull' : 'sig-bear'}">${fmtUsd(st.realized_pnl)}</b></span>
              ${pos.length ? '<button type="button" id="ptCloseAll" class="border pt-mini danger">一鍵全平</button>' : ''}
              <button type="button" id="ptDockAcct" class="border pt-mini">入金 / 重置</button>
            </div>
          </div>
          ${bodyHtml}
        </section>`

        dockRoot.querySelectorAll('[data-dtab]').forEach(b => {
            b.onclick = () => { dockTab = b.dataset.dtab; renderDock() }
        })
        dockRoot.querySelector('#ptDockAcct').onclick = openAccountDialog
        const closeAllBtn = dockRoot.querySelector('#ptCloseAll')
        if (closeAllBtn) {
            closeAllBtn.onclick = async () => {
                try {
                    const res = await api('paper/position/close-all', {})
                    state = res.state
                    note(`已一鍵平倉 ${res.closed_count} 筆模擬持倉。`)
                    setTimeout(() => note(), 3000)
                } catch (e) { note(e.message, true) }
                renderAll()
            }
        }
        dockRoot.querySelectorAll('[data-jumpsym]').forEach(b => {
            b.onclick = () => onSwitchSymbol?.(b.dataset.jumpsym)
        })
        dockRoot.querySelectorAll('[data-close]').forEach(b => {
            b.onclick = () => doClose(b.dataset.close, 1.0, false)
        })
        dockRoot.querySelectorAll('[data-half]').forEach(b => {
            b.onclick = () => doClose(b.dataset.half, 0.5, false)
        })
        dockRoot.querySelectorAll('[data-rev]').forEach(b => {
            b.onclick = () => doClose(b.dataset.rev, 1.0, true)
        })
        dockRoot.querySelectorAll('[data-be]').forEach(b => {
            b.onclick = async () => {
                try {
                    const res = await api('paper/position/modify', {pos_id: b.dataset.be, breakeven: true})
                    state = res.state
                    note('已將止損移至保本價（含來回手續費）。')
                    setTimeout(() => note(), 3000)
                } catch (e) { note(e.message, true) }
                renderAll()
            }
        })
        dockRoot.querySelectorAll('[data-mod]').forEach(b => {
            b.onclick = () => openModifyDialog(b.dataset.mod)
        })
        dockRoot.querySelectorAll('[data-cancel]').forEach(b => {
            b.onclick = async () => {
                try {
                    const res = await api('paper/order/cancel', {order_id: b.dataset.cancel})
                    state = res.state
                    note('已撤銷掛單。')
                    setTimeout(() => note(), 2500)
                } catch (e) { note(e.message, true) }
                renderAll()
            }
        })
        const csvBtn = dockRoot.querySelector('#ptExportCsv')
        if (csvBtn) csvBtn.onclick = exportHistoryCsv
        if (dockTab === 'stats') {
            requestAnimationFrame(() => drawEquityCanvas(dockRoot.querySelector('#ptEquityCanvas')))
        }
    }

    async function doClose(posId, ratio, reverse) {
        const ctx = getContext()
        const pos = (state?.positions || []).find(p => p.id === posId)
        const lp = (pos && pos.symbol_id === ctx.symbolId) ? getLivePrice() : null
        try {
            const res = await api('paper/position/close', {pos_id: posId, ratio, reverse, live_price: lp})
            state = res.state
            const t = res.trade
            note(`${t.exit_reason} ${t.symbol_name} @ ${fmtP(t.exit_price, t.symbol_id)}｜淨損益 ${fmtUsd(t.pnl)} (${t.roe_pct >= 0 ? '+' : ''}${fmt(t.roe_pct, 1)}%)`)
            setTimeout(() => note(), 4000)
        } catch (e) { note(e.message, true) }
        renderAll()
    }

    function openModifyDialog(posId) {
        const pos = (state?.positions || []).find(p => p.id === posId)
        if (!pos) return
        const dec = decFor(pos.symbol_id)
        open(`調整止盈／止損 · ${pos.symbol_name}`, `
            <p>${pos.side === 'long' ? '做多' : '做空'} ${pos.leverage}x · 進場 <b>${fmt(pos.entry_price, dec)}</b> · 目前市價 <b>${fmt(pos.mark_price, dec)}</b></p>
            <div class="formrow" style="margin-top:14px"><label for="modTp">止盈價 (TP)<small>留空則移除止盈</small></label><input type="number" id="modTp" step="any" value="${pos.tp ?? ''}"></div>
            <div class="formrow"><label for="modSl">止損價 (SL)<small>留空則移除止損</small></label><input type="number" id="modSl" step="any" value="${pos.sl ?? ''}"></div>
            <div class="buttons">
              <button type="button" id="modBe" class="border">一鍵保本 SL</button>
              <button type="button" id="modSave" class="primary">儲存止盈／止損</button>
            </div>
        `)
        document.getElementById('modBe').onclick = async () => {
            try {
                const res = await api('paper/position/modify', {pos_id: posId, breakeven: true})
                state = res.state; modal.close(); renderAll()
            } catch (e) { note(e.message, true) }
        }
        document.getElementById('modSave').onclick = async () => {
            const tpV = document.getElementById('modTp').value.trim()
            const slV = document.getElementById('modSl').value.trim()
            try {
                const res = await api('paper/position/modify', {
                    pos_id: posId,
                    tp: tpV === '' ? null : Number(tpV),
                    sl: slV === '' ? null : Number(slV),
                })
                state = res.state; modal.close(); renderAll()
            } catch (e) { note(e.message, true) }
        }
    }

    function openAccountDialog() {
        const s = state || {initial_balance: 10000, balance: 10000, free_margin: 10000, taker_fee_bps: 4, maker_fee_bps: 2, slippage_bps: 1}
        open('模擬盤帳戶與交易參數', `
            <div class="previewbox">
              <div><strong>已實現餘額：</strong>${fmtBal(s.balance)}　<strong>可用保證金：</strong>${fmtBal(s.free_margin)}</div>
              <div><strong>目前費率：</strong>市價 Taker ${s.taker_fee_bps} bps · 限價 Maker ${s.maker_fee_bps} bps · 滑價 ${s.slippage_bps} bps</div>
            </div>
            <h3>快速加減虛擬資金（保留交易紀錄）</h3>
            <div class="presetrow">
              <button type="button" data-dep="1000">+$1,000</button>
              <button type="button" data-dep="5000">+$5,000</button>
              <button type="button" data-dep="10000">+$10,000</button>
              <button type="button" data-dep="-1000">-$1,000</button>
            </div>
            <h3>重置模擬帳戶（清空所有持倉、掛單與紀錄）</h3>
            <div class="formrow"><label for="rstBal">重置初始本金 (USD)</label><input type="number" id="rstBal" min="100" max="10000000" step="100" value="${s.initial_balance}"></div>
            <div class="presetrow">
              <button type="button" data-rstp="1000">$1,000</button>
              <button type="button" data-rstp="10000">$10,000</button>
              <button type="button" data-rstp="50000">$50,000</button>
              <button type="button" data-rstp="100000">$100,000</button>
            </div>
            <div class="formrow"><label for="rstTaker">市價 Taker 手續費（基點 bps）</label><input type="number" id="rstTaker" min="0" max="50" step="0.5" value="${s.taker_fee_bps}"></div>
            <div class="formrow"><label for="rstMaker">限價 Maker 手續費（基點 bps）</label><input type="number" id="rstMaker" min="0" max="50" step="0.5" value="${s.maker_fee_bps}"></div>
            <div class="formrow"><label for="rstSlip">市價滑價（基點 bps）</label><input type="number" id="rstSlip" min="0" max="50" step="0.5" value="${s.slippage_bps}"></div>
            <div class="buttons"><button type="button" id="rstConfirm" class="primary">套用並重置模擬盤</button></div>
        `)
        document.querySelectorAll('[data-dep]').forEach(b => {
            b.onclick = async () => {
                try {
                    const res = await api('paper/deposit', {amount: Number(b.dataset.dep)})
                    state = res.state; modal.close(); renderAll()
                    note(`模擬資金已調整 ${Number(b.dataset.dep) > 0 ? '+' : ''}$${b.dataset.dep}。`)
                    setTimeout(() => note(), 3000)
                } catch (e) { note(e.message, true) }
            }
        })
        document.querySelectorAll('[data-rstp]').forEach(b => {
            b.onclick = () => { document.getElementById('rstBal').value = b.dataset.rstp }
        })
        document.getElementById('rstConfirm').onclick = async () => {
            try {
                const res = await api('paper/reset', {
                    initial_balance: Number(document.getElementById('rstBal').value),
                    taker_fee_bps: Number(document.getElementById('rstTaker').value),
                    maker_fee_bps: Number(document.getElementById('rstMaker').value),
                    slippage_bps: Number(document.getElementById('rstSlip').value),
                })
                state = res.state; modal.close(); renderAll()
                note('模擬盤帳戶已重置。')
                setTimeout(() => note(), 3000)
            } catch (e) { note(e.message, true) }
        }
    }

    function exportHistoryCsv() {
        const hist = state?.history || []
        if (!hist.length) return
        const lines = ['平倉時間,標的,方向,槓桿,進場價,出場價,保證金,倉位名目,手續費,淨損益,ROE%,平倉原因,持倉秒數,筆記']
        for (const t of hist) {
            lines.push([
                t.exit_time, t.symbol_name, t.side === 'long' ? '多' : '空', t.leverage,
                t.entry_price, t.exit_price, t.margin, t.notional, t.fee, t.pnl, t.roe_pct,
                t.exit_reason, t.hold_sec, '"' + String(t.note || '').replaceAll('"', '""') + '"'
            ].join(','))
        }
        const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], {type: 'text/csv;charset=utf-8'}))
        const a = document.createElement('a')
        a.href = url; a.download = 'Kronos_模擬盤成交紀錄_' + new Date().toISOString().slice(0, 10) + '.csv'
        a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
    }

    function renderAll() {
        renderTicket()
        renderDock()
        pushChartLines()
    }

    async function sync() {
        if (!state) renderAll()
        try {
            state = await api('paper/state')
            renderAll()
        } catch {}
    }

    function onFeedUpdate() {
        sync()
    }

    function onSymbolChange() {
        priceInput = ''
        slInput = ''
        tpInput = ''
        pickTarget = null
        armPricePick?.(false)
        renderAll()
    }

    function toggleVisible() {
        visible = !visible
        renderTicket(true)
        return visible
    }

    function applySetup({side: nextSide, entry, tp, sl}) {
        const ctx = getContext()
        const dec = decFor(ctx.symbolId)
        const lp = getLivePrice()
        side = nextSide === 'short' ? 'short' : 'long'
        if (lp && Number.isFinite(entry) && Math.abs(entry - lp) / lp > 0.0008) {
            orderType = (side === 'long' ? entry < lp : entry > lp) ? 'limit' : 'stop'
            priceInput = Number(entry).toFixed(dec)
        } else {
            orderType = 'market'
            priceInput = ''
        }
        tpInput = Number.isFinite(tp) ? Number(tp).toFixed(dec) : ''
        slInput = Number.isFinite(sl) ? Number(sl).toFixed(dec) : ''
        visible = true
        renderTicket(true)
        note(`已將${side === 'long' ? '做多圖' : '做空圖'}的進場／止盈／止損帶入右側模擬下單面板！`)
        setTimeout(() => note(), 3500)
    }

    async function modifyPositionLine(posId, field, newPrice) {
        const pos = (state?.positions || []).find(p => p.id === posId)
        if (!pos) return
        const dec = decFor(pos.symbol_id)
        const rounded = Number(Number(newPrice).toFixed(dec))
        try {
            const res = await api('paper/position/modify', {
                pos_id: posId,
                [field]: rounded,
                keep_unset: true,
            })
            state = res.state
            note(`已拖曳更新 ${pos.symbol_name} ${field === 'tp' ? '止盈 TP' : '止損 SL'} → ${fmt(rounded, dec)}`)
            setTimeout(() => note(), 3000)
        } catch (e) {
            note(e.message, true)
        }
        renderAll()
    }

    return {
        sync,
        onFeedUpdate,
        onSymbolChange,
        toggleVisible,
        applySetup,
        modifyPositionLine,
        isVisible: () => visible,
        renderAll,
    }
}
