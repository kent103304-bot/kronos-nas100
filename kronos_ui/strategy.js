// Quantitative Strategy System UI: Live MTF Market Radar, 6-Strategy Event Backtester
// with OOS validation & Dual Equity/Drawdown Canvas, All-Strategy Arena, Grid Optimizer,
// and Live Paper-Trading Monitor.

export function createStrategy({root, api, note, esc, fmt, dt, getContext, onBusyChange}) {
    let tab = 'radar'
    let catalog = []
    let selectedId = 'ema_pullback'
    let customParams = {}
    let radar = null
    let btRes = null
    let arenaRes = null
    let optRes = null
    let monState = null
    let stBusy = false

    // Risk & execution settings preserved across re-renders
    const execCfg = {
        allow_short: true,
        risk_pct: 1.0,
        max_leverage: 3.0,
        fee_bps: 4.0,
        slippage_bps: 1.0,
        initial_capital: 10000,
        fresh: false,
    }

    const q = sel => Array.from(root.querySelectorAll(sel))
    const byId = id => root.querySelector('#' + id)
    const setBusy = v => { stBusy = Boolean(v); onBusyChange?.(stBusy); render() }

    function curSpec() {
        return catalog.find(s => s.id === selectedId) || catalog[0] || null
    }
    function activeParams() {
        const spec = curSpec()
        return {...(spec?.defaults || {}), ...(customParams[selectedId] || {})}
    }

    function drawDualCurve(canvas, curve, initialCap) {
        if (!canvas || !curve || curve.length < 2) return
        const g = canvas.getContext('2d')
        const w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h) return
        const dpi = window.devicePixelRatio || 1
        canvas.width = Math.round(w * dpi)
        canvas.height = Math.round(h * dpi)
        g.setTransform(dpi, 0, 0, dpi, 0, 0)
        g.clearRect(0, 0, w, h)

        const left = 10, right = w - 78, top = 14, splitY = Math.round(h * 0.68), bottom = h - 24
        const ddTop = splitY + 14
        const xx = i => left + (right - left) * (i / Math.max(1, curve.length - 1))

        // Top panel: Equity vs Buy & Hold
        const vals = curve.flatMap(p => [p.equity, p.bh_equity, initialCap])
        const lo = Math.min(...vals), hi = Math.max(...vals)
        const span = hi - lo || initialCap * 0.01 || 1
        const lower = lo - span * 0.08, upper = hi + span * 0.08
        const yy = v => top + (splitY - top) * (upper - v) / (upper - lower)

        g.font = '11px "Segoe UI","Microsoft JhengHei",sans-serif'
        g.textBaseline = 'middle'

        for (let k = 0; k <= 3; k++) {
            const val = lower + (upper - lower) * (k / 3)
            const y = Math.round(yy(val)) + 0.5
            g.strokeStyle = '#222d3b'; g.lineWidth = 1
            g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke()
            g.fillStyle = '#8d9db4'; g.textAlign = 'right'
            g.fillText(fmt(val, 0), w - 6, y)
        }

        // Initial capital dashed line
        const y0 = Math.round(yy(initialCap)) + 0.5
        g.setLineDash([4, 4]); g.strokeStyle = '#64748b88'
        g.beginPath(); g.moveTo(left, y0); g.lineTo(right, y0); g.stroke()
        g.setLineDash([])

        // Buy & Hold line
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), yy(p.bh_equity)) : g.moveTo(xx(i), yy(p.bh_equity)))
        g.strokeStyle = '#94a3b8'; g.lineWidth = 1.4; g.setLineDash([5, 4]); g.stroke(); g.setLineDash([])

        // Strategy Equity line + gradient
        const lastEq = curve.at(-1).equity
        const col = lastEq >= initialCap ? '#4ddfc1' : '#ff8997'
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), yy(p.equity)) : g.moveTo(xx(i), yy(p.equity)))
        g.strokeStyle = col; g.lineWidth = 2.2; g.stroke()
        g.lineTo(xx(curve.length - 1), splitY); g.lineTo(xx(0), splitY); g.closePath()
        const grad = g.createLinearGradient(0, top, 0, splitY)
        grad.addColorStop(0, col + '2e'); grad.addColorStop(1, col + '02')
        g.fillStyle = grad; g.fill()

        // Divider line
        g.strokeStyle = '#2a3646'; g.lineWidth = 1
        g.beginPath(); g.moveTo(left, splitY + 4.5); g.lineTo(right, splitY + 4.5); g.stroke()

        // Bottom panel: Underwater Drawdown %
        const maxDd = Math.max(2, ...curve.map(p => p.drawdown_pct || 0))
        const ydd = d => ddTop + (bottom - ddTop) * (d / maxDd)
        g.beginPath()
        g.moveTo(xx(0), ddTop)
        curve.forEach((p, i) => g.lineTo(xx(i), ydd(p.drawdown_pct || 0)))
        g.lineTo(xx(curve.length - 1), ddTop)
        g.closePath()
        g.fillStyle = '#ff89972c'; g.fill()
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), ydd(p.drawdown_pct || 0)) : g.moveTo(xx(i), ydd(p.drawdown_pct || 0)))
        g.strokeStyle = '#ff8997'; g.lineWidth = 1.3; g.stroke()
        g.fillStyle = '#ff8997'; g.textAlign = 'right'
        g.fillText('-' + fmt(maxDd, 1) + '%', w - 6, bottom - 4)
        g.fillStyle = '#7f90a8'; g.textAlign = 'left'; g.fillText('回撤', left + 2, ddTop + 6)

        // End equity badge
        const badgeY = Math.max(top + 10, Math.min(splitY - 10, yy(lastEq)))
        g.fillStyle = col + '24'; g.beginPath(); g.roundRect(right + 4, badgeY - 9, w - right - 8, 18, 4); g.fill()
        g.fillStyle = col; g.textAlign = 'right'; g.fillText(fmt(lastEq, 0), w - 7, badgeY)

        // X timestamps
        g.fillStyle = '#91a0b6'
        g.textAlign = 'left'; g.fillText(dt(curve[0].timestamp), left, h - 8)
        g.textAlign = 'right'; g.fillText(dt(curve.at(-1).timestamp), right, h - 8)
    }

    async function ensureCatalog() {
        if (catalog.length) return
        const res = await api('strategy/catalog')
        catalog = res.strategies || []
    }

    async function loadRadar() {
        const ctx = getContext()
        try {
            radar = await api('strategy/radar?symbol=' + encodeURIComponent(ctx.symbolId) + '&interval=' + encodeURIComponent(ctx.interval))
        } catch (e) {
            note(e.message, true)
        }
        render()
    }

    async function loadMonitor() {
        try {
            monState = await api('strategy/monitor')
        } catch (e) {
            note(e.message, true)
        }
        render()
    }

    async function activate() {
        await ensureCatalog()
        render()
        if (tab === 'radar') await loadRadar()
        else if (tab === 'monitor') await loadMonitor()
    }

    async function runBacktest(sid = selectedId) {
        const ctx = getContext()
        selectedId = sid
        setBusy(true)
        note('正在執行策略回測（嚴格次根開盤成交＋盤中 ATR 止損止盈＋70/30 樣本外驗證）…')
        try {
            const payload = {
                strategy_id: selectedId,
                params: activeParams(),
                ...execCfg,
            }
            if (ctx.isVest) { payload.symbol = ctx.symbolId; payload.interval = ctx.interval }
            else {
                const f = (await api('data-files')).find(x => x.name === ctx.source)
                if (!f) throw Error('找不到本機行情檔。')
                payload.file_path = f.path
            }
            btRes = await api('strategy/backtest', payload)
            note()
        } catch (e) {
            note(e.message, true)
        } finally {
            setBusy(false)
        }
    }

    async function runArena() {
        const ctx = getContext()
        setBusy(true)
        note('正在同場回測全部 6 大量化策略…')
        try {
            const payload = {...execCfg}
            if (ctx.isVest) { payload.symbol = ctx.symbolId; payload.interval = ctx.interval }
            else {
                const f = (await api('data-files')).find(x => x.name === ctx.source)
                if (!f) throw Error('找不到本機行情檔。')
                payload.file_path = f.path
            }
            arenaRes = await api('strategy/arena', payload)
            note()
        } catch (e) {
            note(e.message, true)
        } finally {
            setBusy(false)
        }
    }

    async function runOptimize() {
        const ctx = getContext()
        setBusy(true)
        note('正在執行 70/30 樣本外參數網格搜尋（防止過擬合）…')
        try {
            const payload = {strategy_id: selectedId, params: activeParams(), ...execCfg}
            if (ctx.isVest) { payload.symbol = ctx.symbolId; payload.interval = ctx.interval }
            else {
                const f = (await api('data-files')).find(x => x.name === ctx.source)
                if (!f) throw Error('找不到本機行情檔。')
                payload.file_path = f.path
            }
            optRes = await api('strategy/optimize', payload)
            note()
        } catch (e) {
            note(e.message, true)
        } finally {
            setBusy(false)
        }
    }

    async function addRuleToMonitor(sid = selectedId, paramsOverride = null) {
        const ctx = getContext()
        if (!ctx.isVest) { note('即時策略監控目前僅支援 Vest 即時合約標的。', true); return }
        setBusy(true)
        try {
            monState = await api('strategy/monitor', {
                action: 'add',
                symbol: ctx.symbolId,
                interval: ctx.interval,
                strategy_id: sid,
                allow_short: execCfg.allow_short,
                risk_pct: execCfg.risk_pct,
                notify: true,
                params: paramsOverride || activeParams(),
            })
            note('已加入即時策略監控（每 30 秒檢查已收盤訊號，觸發時發送桌面通知並建立模擬單）。')
            setTimeout(() => { if (document.getElementById('note')?.textContent.includes('已加入即時策略監控')) note() }, 4500)
        } catch (e) {
            note(e.message, true)
        } finally {
            setBusy(false)
        }
    }

    const paramLabels = {
        fast_ema: '快線 EMA', slow_ema: '慢線 EMA', min_adx: '最低 ADX', max_adx: '最高 ADX',
        vol_mult: '量能倍數', channel: '突破通道根數', bb_len: '布林週期', bb_std: '布林倍數 σ',
        rsi_low: 'RSI 超賣線', rsi_high: 'RSI 超買線', kc_mult: 'Keltner 倍數', min_squeeze: '最少擠壓根數',
        orb_mins: '美盤開盤分鐘', sl_atr: '止損倍數 (ATR)', tp_atr: '止盈倍數 (ATR)',
        trail_atr: '移動止損 (ATR, 0=關)', max_hold: '最長持有根數',
    }

    function radarHtml() {
        const ctx = getContext()
        if (!radar) return `<div class="panel blank"><p>正在掃描 ${esc(ctx.symbolName)} 多週期市場結構與關鍵價位…</p></div>`
        const d = Math.max(radar.decimals ?? 2, 2)
        const reg = radar.regime
        const lv = radar.levels
        const regClass = reg.code === 'bull_trend' ? 'sig-bull' : reg.code === 'bear_trend' ? 'sig-bear' : 'sig-flat'
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>即時市場體制與多週期共振雷達</h1><span class="sub">${esc(radar.symbol_name)} · 更新於 ${dt(radar.updated)}</span></div>
            <div class="flex"><button id="radRefresh" class="border" ${stBusy ? 'disabled' : ''}>重新掃描</button></div>
          </div>
          <div class="regimebox">
            <div>
              <small>當前市場體制判讀</small>
              <strong class="${regClass}" style="font-size:20px;display:block;margin:2px 0">${esc(reg.label)}</strong>
              <span class="sub">${esc(reg.hint)}</span>
            </div>
            <div class="recbox">
              <small>推薦搭配策略</small>
              <div class="presetrow" style="margin:6px 0 0">${reg.recommended.map(id => {
                  const sp = catalog.find(x => x.id === id)
                  return sp ? `<button data-jump-bt="${id}">${esc(sp.name)} →</button>` : ''
              }).join('')}</div>
            </div>
          </div>
          <div class="mtfgrid">${radar.mtf.map(m => m.error
              ? `<div class="mtfcard"><strong>${esc(m.interval)}</strong><small>暫無資料</small></div>`
              : `<div class="mtfcard">
                  <div class="between"><strong>${esc(m.interval)} · ${esc(m.label)}</strong><span class="trendbadge ${m.trend === 'bearish' ? 'miss' : m.trend === 'neutral' ? 'flat' : ''}">${esc(m.trend_label)}</span></div>
                  <div class="mtfnums">
                    <span>ADX <b>${m.adx}</b></span>
                    <span>RSI <b>${m.rsi}</b></span>
                    <span>ATR <b>${m.atr_pct}%</b></span>
                    <span>VWAP <b class="${m.above_vwap ? 'sig-bull' : 'sig-bear'}">${m.vwap_diff_pct >= 0 ? '+' : ''}${m.vwap_diff_pct}%</b></span>
                  </div>
                  ${m.squeeze ? '<div class="sqtag">⚡ 布林擠壓中（變盤前夕）</div>' : ''}
                </div>`).join('')}
          </div>
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:10px"><div class="heading"><h2>關鍵機構流動性價位（${esc(radar.interval)}）</h2><span class="sub">現價 ${fmt(lv.price, d)} · ATR(14) = ${fmt(lv.atr14, d)}</span></div></div>
          <div class="levelgrid">
            <div><small>昨日高點 (PDH)</small><strong>${fmt(lv.pdh, d)}</strong></div>
            <div><small>昨日低點 (PDL)</small><strong>${fmt(lv.pdl, d)}</strong></div>
            <div><small>當日高點</small><strong>${fmt(lv.today_high, d)}</strong></div>
            <div><small>當日低點</small><strong>${fmt(lv.today_low, d)}</strong></div>
            <div><small>當日 VWAP</small><strong style="color:#4da9ff">${fmt(lv.vwap, d)}</strong></div>
            <div><small>成交量重心 (POC)</small><strong style="color:var(--amber)">${fmt(lv.poc, d)}</strong></div>
            <div><small>價值區上緣 (VAH)</small><strong>${fmt(lv.vah, d)}</strong></div>
            <div><small>價值區下緣 (VAL)</small><strong>${fmt(lv.val, d)}</strong></div>
          </div>
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>6 大策略即時訊號掃描（${esc(radar.symbol_name)} · ${esc(radar.interval)}）</h2><span class="sub">檢查最近 3 根已收盤 K 線；有訊號直接算出建議進場、止損與止盈</span></div></div>
          <div class="siggrid">${radar.signals.map(s => `
            <div class="sigcard ${s.status === 'active' ? 'active' : ''}">
              <div class="between"><strong>${esc(s.strategy_name)}</strong><span class="tfbadge">${esc(s.regime)}</span></div>
              ${s.status === 'active' ? `
                <div class="sigmain ${s.side === 'long' ? 'sig-bull' : 'sig-bear'}">${s.side === 'long' ? '做多訊號 ▲' : '做空訊號 ▼'} <small>（${s.bars_ago === 0 ? '剛收盤觸發' : s.bars_ago + ' 根前觸發'} · ${dt(s.signal_time)}）</small></div>
                <div class="siglevels">
                  <span>進場 <b>${fmt(s.entry, d)}</b></span>
                  <span>止損 <b class="sig-bear">${fmt(s.sl, d)}</b></span>
                  <span>止盈 <b class="sig-bull">${fmt(s.tp, d)}</b></span>
                  <span>風報比 <b>1 : ${s.rr}</b></span>
                </div>` : '<div class="sub" style="margin:12px 0">目前觀望（未達觸發條件）</div>'}
              <div class="sigactions">
                <button class="border" style="min-height:30px;padding:0 10px;font-size:12px" data-jump-bt="${s.strategy_id}">回測驗證</button>
                <button class="border accent" style="min-height:30px;padding:0 10px;font-size:12px" data-quick-mon="${s.strategy_id}">加入監控</button>
              </div>
            </div>`).join('')}
          </div>
        </section>`
    }

    function backtestHtml() {
        const ctx = getContext()
        const spec = curSpec()
        const p = activeParams()
        const r = btRes
        const s = r?.summary
        const oos = r?.oos
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>策略回測與風控配置</h1><span class="sub">${esc(ctx.symbolName)} · ${esc(ctx.interval)} · 嚴格次根開盤成交＋盤中 ATR 止損止盈</span></div>
          </div>
          <div class="stratpick">${catalog.map(st => `
            <button class="stratcard ${st.id === selectedId ? 'on' : ''}" data-pick-st="${st.id}">
              <div class="between" style="width:100%"><strong>${esc(st.name)}</strong><span class="tfbadge">${esc(st.regime)}</span></div>
              <small>${esc(st.desc)}</small>
            </button>`).join('')}
          </div>
          <div class="labform" style="border-top:1px solid var(--rule)">
            ${Object.entries(p).map(([k, v]) => `
              <label>${esc(paramLabels[k] || k)}<input type="number" data-sparam="${k}" step="${Number.isInteger(v) ? '1' : '0.1'}" value="${v}"></label>
            `).join('')}
            <label>單筆風險 (%)<input type="number" id="exRisk" min="0.1" max="10" step="0.1" value="${execCfg.risk_pct}"></label>
            <label>最高槓桿上限<input type="number" id="exLev" min="0.5" max="20" step="0.5" value="${execCfg.max_leverage}"></label>
            <label>來回手續費 (bps)<input type="number" id="exFee" min="0" max="100" step="1" value="${execCfg.fee_bps}"></label>
            <label>單邊滑價 (bps)<input type="number" id="exSlip" min="0" max="100" step="0.5" value="${execCfg.slippage_bps}"></label>
            <label>初始本金 (USD)<input type="number" id="exCap" min="100" max="10000000" step="500" value="${execCfg.initial_capital}"></label>
            <label class="chklabel"><input type="checkbox" id="exShort" ${execCfg.allow_short ? 'checked' : ''}> 允許做空　<input type="checkbox" id="exFresh" ${execCfg.fresh ? 'checked' : ''} style="margin-left:12px"> 回測前更新最新行情</label>
          </div>
          <div class="foot">
            <button id="stRunBtn" class="primary" ${stBusy ? 'disabled' : ''}>${stBusy ? '運算中…' : '執行策略回測'}</button>
            <button id="stOptBtn" class="border" ${stBusy ? 'disabled' : ''}>70/30 參數優化</button>
            <button id="stAddMon" class="border accent" ${stBusy ? 'disabled' : ''}>將此策略加入即時監控</button>
            <small>採用固定風險倉位（觸及止損即虧損本金之風險 %），同根 K 線同時碰止損與止盈時保守判為止損。</small>
          </div>
        </section>

        ${optRes ? `
        <section class="panel result">
          <div class="head" style="padding-bottom:10px"><div class="heading"><h2>70/30 樣本外參數網格優化（共測 ${optRes.tested} 組 · ${optRes.elapsed_ms}ms）</h2><span class="sub">前 70% 樣本內、後 30% 樣本外同步評分，避免過擬合</span></div></div>
          <div class="tablewrap"><table>
            <thead><tr><th>名次</th><th>止損 ATR</th><th>止盈 ATR</th><th>移動止損</th><th>樣本內筆數 / 報酬 / R</th><th>樣本外筆數 / 報酬 / R</th><th>樣本外 MDD</th><th>操作</th></tr></thead>
            <tbody>${optRes.top.map((row, idx) => `<tr>
              <td>${idx === 0 ? '🏆 #1' : '#' + (idx + 1)}</td>
              <td>${row.sl_atr}x</td><td>${row.tp_atr}x</td><td>${row.trail_atr ? row.trail_atr + 'x' : '關'}</td>
              <td>${row.is_trades} 筆 · ${row.is_return_pct >= 0 ? '+' : ''}${fmt(row.is_return_pct, 2)}% · ${row.is_expectancy_r >= 0 ? '+' : ''}${row.is_expectancy_r}R</td>
              <td class="${row.oos_expectancy_r >= 0 ? 'hit' : 'miss'}">${row.oos_trades} 筆 · ${row.oos_return_pct >= 0 ? '+' : ''}${fmt(row.oos_return_pct, 2)}% · ${row.oos_expectancy_r >= 0 ? '+' : ''}${row.oos_expectancy_r}R</td>
              <td>-${fmt(row.oos_mdd, 2)}%</td>
              <td><button class="linkbtn" data-apply-opt="${idx}">套用並回測</button></td>
            </tr>`).join('')}</tbody>
          </table></div>
        </section>` : ''}

        ${r ? `
        <section class="panel result">
          <div class="head"><div class="heading"><h2>${esc(r.strategy_name)} 回測報告（${esc(r.source)} · ${s.bars} 根 · ${r.elapsed_ms}ms）</h2>
            <span class="trendbadge ${s.expectancy_r > 0 ? '' : 'miss'}">${s.expectancy_r > 0 ? '正期望值 ✓' : '負期望值 ✕'}（平均每筆 ${s.expectancy_r >= 0 ? '+' : ''}${s.expectancy_r}R）</span></div>
            <div class="flex"><button id="stExportCsv" class="border" style="min-height:32px;padding:0 10px;font-size:12px">匯出交易 CSV</button></div>
          </div>
          <div class="metrics">
            <div><button type="button">策略淨報酬率</button><strong class="${s.total_return_pct >= 0 ? 'sig-bull' : 'sig-bear'}">${s.total_return_pct >= 0 ? '+' : ''}${fmt(s.total_return_pct, 2)}%</strong><span>買入持有 ${s.buy_hold_return_pct >= 0 ? '+' : ''}${fmt(s.buy_hold_return_pct, 2)}%（Alpha ${s.alpha_pct >= 0 ? '+' : ''}${fmt(s.alpha_pct, 2)}%）</span></div>
            <div><button type="button">期末帳戶淨值</button><strong>${fmt(s.final_equity, 2)}</strong><span>初始 ${fmt(s.initial_capital, 0)} USD</span></div>
            <div><button type="button">勝率 / 交易次數</button><strong>${fmt(s.win_rate_pct, 1)}%</strong><span>${s.win_trades} 勝 / ${s.loss_trades} 負（共 ${s.total_trades} 筆）</span></div>
            <div><button type="button">盈虧比 (PF) / 期望值</button><strong>${fmt(s.profit_factor, 2)}</strong><span>每筆期望 ${s.expectancy_r >= 0 ? '+' : ''}${s.expectancy_r}R</span></div>
            <div><button type="button">最大回撤 (MDD)</button><strong class="sig-bear">-${fmt(s.max_drawdown_pct, 2)}%</strong><span>最大連虧 ${s.max_consec_losses} 筆</span></div>
            <div><button type="button">年化夏普比率</button><strong>${fmt(s.sharpe, 2)}</strong><span>${Object.entries(s.exits || {}).map(([k, v]) => k + ' ' + v).join(' · ') || '無交易'}</span></div>
          </div>
          ${oos ? `<div class="oosbar">
            <div><strong>樣本內 (前 70%)：</strong>${oos.in_sample.total_trades} 筆 · 報酬 <b class="${oos.in_sample.total_return_pct >= 0 ? 'sig-bull' : 'sig-bear'}">${oos.in_sample.total_return_pct >= 0 ? '+' : ''}${fmt(oos.in_sample.total_return_pct, 2)}%</b> · 勝率 ${fmt(oos.in_sample.win_rate_pct, 1)}% · 期望 ${oos.in_sample.expectancy_r >= 0 ? '+' : ''}${oos.in_sample.expectancy_r}R</div>
            <div><strong>樣本外 (後 30% · ${dt(oos.split_time)} 起)：</strong>${oos.out_of_sample.total_trades} 筆 · 報酬 <b class="${oos.out_of_sample.total_return_pct >= 0 ? 'sig-bull' : 'sig-bear'}">${oos.out_of_sample.total_return_pct >= 0 ? '+' : ''}${fmt(oos.out_of_sample.total_return_pct, 2)}%</b> · 勝率 ${fmt(oos.out_of_sample.win_rate_pct, 1)}% · 期望 ${oos.out_of_sample.expectancy_r >= 0 ? '+' : ''}${oos.out_of_sample.expectancy_r}R</div>
          </div>` : ''}
          <div class="plotbox" style="height:290px;margin-bottom:10px"><canvas id="stEquityCanvas" aria-label="策略淨值與回撤曲線"></canvas></div>
          <div class="foot"><span class="sub">上方：策略淨值（實線）vs 買入持有（灰虛線）　｜　下方：水下回撤（Drawdown %）</span></div>
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>逐筆交易明細（共 ${r.trades.length} 筆）</h2></div></div>
          ${r.trades.length ? `<div class="tablewrap"><table>
            <thead><tr><th>#</th><th>方向</th><th>進場時間</th><th>出場時間</th><th>持有</th><th>進場價</th><th>出場價</th><th>止損 / 止盈</th><th>出場原因</th><th>R 倍數</th><th>淨損益</th><th>帳戶餘額</th></tr></thead>
            <tbody>${r.trades.slice(-60).reverse().map(t => `<tr>
              <td>${t.id}</td>
              <td class="${t.side === 'long' ? 'sig-bull' : 'sig-bear'}">${t.side === 'long' ? '做多 ▲' : '做空 ▼'}</td>
              <td>${dt(t.entry_time)}</td><td>${dt(t.exit_time)}</td><td>${t.bars_held} 根</td>
              <td>${fmt(t.entry_price, 2)}</td><td>${fmt(t.exit_price, 2)}</td>
              <td>${fmt(t.sl, 2)} / ${fmt(t.tp, 2)}</td>
              <td>${esc(t.exit_reason)}</td>
              <td class="${t.r_multiple >= 0 ? 'hit' : 'miss'}">${t.r_multiple >= 0 ? '+' : ''}${t.r_multiple}R</td>
              <td class="${t.pnl >= 0 ? 'hit' : 'miss'}">${t.pnl >= 0 ? '+' : ''}${fmt(t.pnl, 2)}</td>
              <td>${fmt(t.equity, 2)}</td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>在此行情區間內沒有觸發任何交易。可調整 ADX / 量能倍數或切換不同策略與週期再試。</p></div>'}
        </section>` : ''}`
    }

    function arenaHtml() {
        const ctx = getContext()
        const a = arenaRes
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>6 大量化策略競技場（All-Strategy Arena）</h1><span class="sub">一鍵在同一段 ${esc(ctx.symbolName)} (${esc(ctx.interval)}) 行情上橫向評比全部 6 種策略（含 70/30 樣本外檢驗）</span></div>
            <div class="flex"><button id="runArenaBtn" class="primary" ${stBusy ? 'disabled' : ''}>${stBusy ? '評比中…' : '一鍵跑完 6 大策略'}</button></div>
          </div>
          ${a ? `
          <div class="tablewrap" style="margin-top:12px"><table>
            <thead><tr><th>名次</th><th>策略名稱</th><th>適用體制</th><th>總報酬%</th><th>交易筆數</th><th>勝率</th><th>盈虧比 PF</th><th>每筆期望 R</th><th>最大回撤</th><th>樣本外 (後30%)</th><th>操作</th></tr></thead>
            <tbody>${a.ranking.map((r, i) => `<tr>
              <td>${i === 0 ? '🏆 #1' : '#' + (i + 1)}</td>
              <td><b>${esc(r.strategy_name)}</b></td>
              <td><span class="tfbadge">${esc(r.regime)}</span></td>
              <td class="${r.total_return_pct >= 0 ? 'hit' : 'miss'}">${r.total_return_pct >= 0 ? '+' : ''}${fmt(r.total_return_pct, 2)}%</td>
              <td>${r.total_trades}</td>
              <td>${fmt(r.win_rate_pct, 1)}%</td>
              <td>${fmt(r.profit_factor, 2)}</td>
              <td class="${r.expectancy_r > 0 ? 'hit' : 'miss'}">${r.expectancy_r >= 0 ? '+' : ''}${r.expectancy_r}R</td>
              <td class="sig-bear">-${fmt(r.max_drawdown_pct, 2)}%</td>
              <td class="${(r.oos_expectancy_r ?? 0) > 0 ? 'hit' : 'miss'}">${r.oos_return_pct != null ? (r.oos_return_pct >= 0 ? '+' : '') + fmt(r.oos_return_pct, 2) + '% (' + r.oos_trades + '筆)' : '—'}</td>
              <td><button class="linkbtn" data-jump-bt="${r.strategy_id}">詳細回測</button></td>
            </tr>`).join('')}</tbody>
          </table></div>
          <div class="foot"><small>資料來源：${esc(a.source)}（${a.bars} 根 · 耗時 ${a.elapsed_ms}ms）｜買入持有基準：${a.ranking[0]?.buy_hold_return_pct >= 0 ? '+' : ''}${fmt(a.ranking[0]?.buy_hold_return_pct, 2)}%</small></div>`
          : '<div class="blank"><p>點擊右上「一鍵跑完 6 大策略」，不到 0.5 秒就能看出哪套策略在目前商品與週期上真的有正期望值。</p></div>'}
        </section>`
    }

    function monitorHtml() {
        const m = monState
        const ctx = getContext()
        if (!m) return '<div class="panel blank"><p>正在讀取即時策略監控與模擬倉狀態…</p></div>'
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>即時策略監控與模擬倉（Paper Trading）</h1><span class="sub">每 30 秒自動掃描已收盤 K 線；觸發訊號自動發送 Windows 通知並追蹤止損／止盈</span></div>
            <div class="flex">
              <button id="monCheckNow" class="border" ${stBusy ? 'disabled' : ''}>立即掃描</button>
              <button id="monReset" class="border" ${stBusy ? 'disabled' : ''}>重設模擬帳戶</button>
            </div>
          </div>
          <div class="metrics">
            <div><button type="button">模擬總淨值</button><strong>${fmt(m.total_equity, 2)}</strong><span>USD（已實現 ${fmt(m.equity, 2)}）</span></div>
            <div><button type="button">未實現損益</button><strong class="${m.unrealized_pnl >= 0 ? 'sig-bull' : 'sig-bear'}">${m.unrealized_pnl >= 0 ? '+' : ''}${fmt(m.unrealized_pnl, 2)}</strong><span>持倉中 ${m.positions.length} 筆</span></div>
            <div><button type="button">模擬實戰勝率</button><strong>${m.win_rate_pct != null ? fmt(m.win_rate_pct, 1) + '%' : '—'}</strong><span>已結算 ${m.closed_count} 筆</span></div>
          </div>
          <div class="foot">
            <select id="monPickStrat">${catalog.map(s => `<option value="${s.id}" ${s.id === selectedId ? 'selected' : ''}>${esc(s.name)} (${esc(s.regime)})</option>`).join('')}</select>
            <button id="monAddBtn" class="primary" ${stBusy ? 'disabled' : ''}>監控 ${esc(ctx.symbolName)} ${esc(ctx.interval)}</button>
            <small>${m.last_check ? '上次掃描：' + dt(m.last_check) : '加入監控規則後即自動在背景巡檢'}</small>
          </div>
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:10px"><div class="heading"><h2>啟用中的策略監控規則（${m.rules.length}）</h2></div></div>
          ${m.rules.length ? `<div class="tablewrap"><table>
            <thead><tr><th>標的 / 週期</th><th>策略</th><th>風險 %</th><th>空單</th><th>桌面通知</th><th>建立時間</th><th>操作</th></tr></thead>
            <tbody>${m.rules.map(r => `<tr>
              <td><b>${esc(r.symbol_name)}</b> · ${esc(r.interval)}</td>
              <td>${esc(r.strategy_name)}</td><td>${r.risk_pct}%</td>
              <td>${r.allow_short ? '允許' : '僅多'}</td><td>${r.notify ? '開啟' : '關閉'}</td>
              <td>${dt(r.created)}</td>
              <td><button class="linkbtn" style="color:var(--rose)" data-rm-rule="${r.id}">移除</button></td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>尚未加入監控規則。選一個策略按上方按鈕即可開始全自動巡檢。</p></div>'}
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:10px"><div class="heading"><h2>持倉中的模擬單（${m.positions.length}）</h2></div></div>
          ${m.positions.length ? `<div class="tablewrap"><table>
            <thead><tr><th>標的</th><th>策略</th><th>方向</th><th>進場價</th><th>現價</th><th>止損 / 止盈</th><th>浮動損益</th><th>操作</th></tr></thead>
            <tbody>${m.positions.map(p => `<tr>
              <td>${esc(p.symbol_name)} (${esc(p.interval)})</td><td>${esc(p.strategy_name)}</td>
              <td class="${p.side === 'long' ? 'sig-bull' : 'sig-bear'}">${p.side === 'long' ? '做多 ▲' : '做空 ▼'}</td>
              <td>${fmt(p.entry_price, 2)}</td><td>${fmt(p.mark_price, 2)}</td>
              <td>${fmt(p.sl, 2)} / ${fmt(p.tp, 2)}</td>
              <td class="${p.unrealized_pnl >= 0 ? 'hit' : 'miss'}">${p.unrealized_pnl >= 0 ? '+' : ''}${fmt(p.unrealized_pnl, 2)}</td>
              <td><button class="linkbtn" data-close-pos="${p.id}">市價平倉</button></td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>目前無模擬持倉。</p></div>'}
        </section>

        ${m.closed.length ? `
        <section class="panel result">
          <div class="head" style="padding-bottom:10px"><div class="heading"><h2>已結算模擬交易（最近 ${m.closed.length} 筆）</h2></div></div>
          <div class="tablewrap"><table>
            <thead><tr><th>平倉時間</th><th>標的</th><th>策略</th><th>方向</th><th>進場 / 出場</th><th>原因</th><th>R 倍數</th><th>淨損益</th></tr></thead>
            <tbody>${m.closed.map(t => `<tr>
              <td>${dt(t.exit_time)}</td><td>${esc(t.symbol_name)} (${esc(t.interval)})</td><td>${esc(t.strategy_name)}</td>
              <td class="${t.side === 'long' ? 'sig-bull' : 'sig-bear'}">${t.side === 'long' ? '做多' : '做空'}</td>
              <td>${fmt(t.entry_price, 2)} → ${fmt(t.exit_price, 2)}</td><td>${esc(t.exit_reason)}</td>
              <td class="${t.r_multiple >= 0 ? 'hit' : 'miss'}">${t.r_multiple >= 0 ? '+' : ''}${t.r_multiple}R</td>
              <td class="${t.pnl >= 0 ? 'hit' : 'miss'}">${t.pnl >= 0 ? '+' : ''}${fmt(t.pnl, 2)}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </section>` : ''}`
    }

    function readFormIntoState() {
        const map = customParams[selectedId] || (customParams[selectedId] = {})
        q('[data-sparam]').forEach(inp => {
            const v = Number(inp.value)
            if (Number.isFinite(v)) map[inp.dataset.sparam] = v
        })
        if (byId('exRisk')) execCfg.risk_pct = Number(byId('exRisk').value) || 1.0
        if (byId('exLev')) execCfg.max_leverage = Number(byId('exLev').value) || 3.0
        if (byId('exFee')) execCfg.fee_bps = Number(byId('exFee').value) || 4.0
        if (byId('exSlip')) execCfg.slippage_bps = Number(byId('exSlip').value) || 1.0
        if (byId('exCap')) execCfg.initial_capital = Number(byId('exCap').value) || 10000
        if (byId('exShort')) execCfg.allow_short = byId('exShort').checked
        if (byId('exFresh')) execCfg.fresh = byId('exFresh').checked
    }

    function render() {
        root.innerHTML = `
        <div class="labtabs">
          <button data-stab="radar" class="${tab === 'radar' ? 'on' : ''}">即時市場雷達</button>
          <button data-stab="backtest" class="${tab === 'backtest' ? 'on' : ''}">策略回測與優化</button>
          <button data-stab="arena" class="${tab === 'arena' ? 'on' : ''}">6 大策略競技場</button>
          <button data-stab="monitor" class="${tab === 'monitor' ? 'on' : ''}">即時監控與模擬倉</button>
        </div>
        <div class="labbody">${
            tab === 'radar' ? radarHtml()
            : tab === 'backtest' ? backtestHtml()
            : tab === 'arena' ? arenaHtml()
            : monitorHtml()
        }</div>`

        q('[data-stab]').forEach(b => {
            b.onclick = () => {
                if (stBusy) return
                if (tab === 'backtest') readFormIntoState()
                tab = b.dataset.stab
                activate()
            }
        })

        // Radar handlers
        const radBtn = byId('radRefresh')
        if (radBtn) radBtn.onclick = async () => { setBusy(true); await loadRadar(); setBusy(false) }
        q('[data-jump-bt]').forEach(b => {
            b.onclick = () => {
                selectedId = b.dataset.jumpBt
                optRes = null
                tab = 'backtest'
                runBacktest(selectedId)
            }
        })
        q('[data-quick-mon]').forEach(b => {
            b.onclick = () => addRuleToMonitor(b.dataset.quickMon)
        })

        // Backtest handlers
        q('[data-pick-st]').forEach(b => {
            b.onclick = () => {
                if (stBusy) return
                readFormIntoState()
                selectedId = b.dataset.pickSt
                optRes = null
                render()
            }
        })
        const runBtn = byId('stRunBtn')
        if (runBtn) runBtn.onclick = () => { readFormIntoState(); runBacktest(selectedId) }
        const optBtn = byId('stOptBtn')
        if (optBtn) optBtn.onclick = () => { readFormIntoState(); runOptimize() }
        const addMonBtn = byId('stAddMon')
        if (addMonBtn) addMonBtn.onclick = () => { readFormIntoState(); addRuleToMonitor(selectedId) }
        q('[data-apply-opt]').forEach(b => {
            b.onclick = () => {
                const row = optRes?.top?.[Number(b.dataset.applyOpt)]
                if (!row) return
                customParams[selectedId] = {...row.params}
                runBacktest(selectedId)
            }
        })
        const csvBtn = byId('stExportCsv')
        if (csvBtn && btRes?.trades) {
            csvBtn.onclick = () => {
                const lines = ['編號,方向,進場時間,出場時間,持有根數,進場價,出場價,止損價,止盈價,出場原因,R倍數,淨報酬%,淨損益USD,帳戶餘額']
                btRes.trades.forEach(t => lines.push([t.id, t.side, t.entry_time, t.exit_time, t.bars_held, t.entry_price, t.exit_price, t.sl, t.tp, t.exit_reason, t.r_multiple, t.net_pct, t.pnl, t.equity].join(',')))
                const url = URL.createObjectURL(new Blob(['\ufeff' + lines.join('\r\n')], {type: 'text/csv;charset=utf-8'}))
                const a = document.createElement('a')
                a.href = url; a.download = `${btRes.symbol_id}_${btRes.interval}_${btRes.strategy_id}_回測.csv`; a.click()
                setTimeout(() => URL.revokeObjectURL(url), 1000)
            }
        }
        if (btRes?.curve) {
            requestAnimationFrame(() => drawDualCurve(byId('stEquityCanvas'), btRes.curve, btRes.summary.initial_capital))
        }

        // Arena handler
        const arenaBtn = byId('runArenaBtn')
        if (arenaBtn) arenaBtn.onclick = runArena

        // Monitor handlers
        const monAdd = byId('monAddBtn')
        if (monAdd) monAdd.onclick = () => addRuleToMonitor(byId('monPickStrat').value)
        const monCheck = byId('monCheckNow')
        if (monCheck) monCheck.onclick = async () => {
            setBusy(true)
            try { monState = await api('strategy/monitor', {action: 'check_now'}) }
            catch (e) { note(e.message, true) }
            finally { setBusy(false) }
        }
        const monReset = byId('monReset')
        if (monReset) monReset.onclick = async () => {
            setBusy(true)
            try { monState = await api('strategy/monitor', {action: 'reset', initial_equity: 10000}); note('模擬帳戶已重設為 10,000 USD。') }
            catch (e) { note(e.message, true) }
            finally { setBusy(false) }
        }
        q('[data-rm-rule]').forEach(b => {
            b.onclick = async () => {
                setBusy(true)
                try { monState = await api('strategy/monitor', {action: 'remove', rule_id: b.dataset.rmRule}) }
                catch (e) { note(e.message, true) }
                finally { setBusy(false) }
            }
        })
        q('[data-close-pos]').forEach(b => {
            b.onclick = async () => {
                setBusy(true)
                try { monState = await api('strategy/monitor', {action: 'close_position', position_id: b.dataset.closePos}) }
                catch (e) { note(e.message, true) }
                finally { setBusy(false) }
            }
        })
    }

    return {
        activate,
        render,
        onContextChange() {
            radar = null
            if (tab === 'radar') loadRadar()
            else render()
        },
    }
}
