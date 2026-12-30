// Analytics Lab module: Forecast Scorecard, Strategy PnL Simulator, Multi-Model Benchmark,
// Background Auto-Collector & Fine-tune Config Generator.

export function createLab({root, api, note, esc, fmt, dt, getContext, ensureModel, openForecastById, onBusyChange}) {
    let tab = 'scorecard'
    let scorecard = null
    let strategyRes = null
    const reports = new Map()
    let collectorState = null
    let ftStatus = null
    let labBusy = false

    const setBusy = v => {
        labBusy = Boolean(v)
        onBusyChange?.(labBusy)
        root.setAttribute('aria-busy', String(labBusy))
        if (labBusy) {
            // Keep the submitted controls in place until their values have been read.
            q('button, input, select').forEach(el => { el.disabled = true })
        } else render()
    }

    const q = sel => Array.from(root.querySelectorAll(sel))
    const byId = id => root.querySelector('#' + id)

    // Only retain explicit edits. A late response may still populate untouched fields.
    const edits = new Map()
    const controlKey = el => el.id || el.name + ':' + el.value
    let lastSource = null
    root.addEventListener('input', ({target}) => {
        if (target.matches('input,select')) {
            edits.set(controlKey(target), target.type === 'checkbox' ? target.checked : target.value)
        }
    })

    function validNumbers(button) {
        return [...button.closest('section').querySelectorAll('input[type=number]')].every(el => {
            el.required = true
            return el.reportValidity()
        })
    }

    function drawEquityChart(canvas, curve, initialCap) {
        if (!canvas || !curve || curve.length < 2) return
        const g = canvas.getContext('2d')
        const w = canvas.clientWidth, h = canvas.clientHeight
        if (!w || !h) return
        const dpi = window.devicePixelRatio || 1
        canvas.width = Math.round(w * dpi)
        canvas.height = Math.round(h * dpi)
        g.setTransform(dpi, 0, 0, dpi, 0, 0)
        g.clearRect(0, 0, w, h)

        const left = 10, right = w - 76, top = 16, bottom = h - 28
        const vals = curve.flatMap(p => [p.equity, p.bh_equity, initialCap])
        const lo = Math.min(...vals), hi = Math.max(...vals)
        const span = hi - lo || initialCap * 0.01 || 1
        const lower = lo - span * 0.1, upper = hi + span * 0.1
        const xx = i => left + (right - left) * (i / Math.max(1, curve.length - 1))
        const yy = v => top + (bottom - top) * (upper - v) / (upper - lower)

        g.font = '11px "Segoe UI","Microsoft JhengHei",sans-serif'
        g.textBaseline = 'middle'

        // Horizontal grid
        for (let k = 0; k <= 4; k++) {
            const val = lower + (upper - lower) * (k / 4)
            const y = Math.round(yy(val)) + 0.5
            g.strokeStyle = '#222d3b'; g.lineWidth = 1
            g.beginPath(); g.moveTo(left, y); g.lineTo(right, y); g.stroke()
            g.fillStyle = '#8d9db4'; g.textAlign = 'right'
            g.fillText(fmt(val, 0), w - 6, y)
        }

        // Initial capital reference line
        const y0 = Math.round(yy(initialCap)) + 0.5
        g.setLineDash([4, 4]); g.strokeStyle = '#64748b88'
        g.beginPath(); g.moveTo(left, y0); g.lineTo(right, y0); g.stroke()
        g.setLineDash([])

        // Buy & Hold dashed line
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), yy(p.bh_equity)) : g.moveTo(xx(i), yy(p.bh_equity)))
        g.strokeStyle = '#94a3b8'; g.lineWidth = 1.5; g.setLineDash([5, 4]); g.stroke(); g.setLineDash([])

        // Strategy Equity line + gradient fill
        const lastEq = curve.at(-1).equity
        const col = lastEq >= initialCap ? '#4ddfc1' : '#ff8997'
        g.beginPath()
        curve.forEach((p, i) => i ? g.lineTo(xx(i), yy(p.equity)) : g.moveTo(xx(i), yy(p.equity)))
        g.strokeStyle = col; g.lineWidth = 2.2; g.stroke()

        g.lineTo(xx(curve.length - 1), bottom); g.lineTo(xx(0), bottom); g.closePath()
        const grad = g.createLinearGradient(0, top, 0, bottom)
        grad.addColorStop(0, col + '2e'); grad.addColorStop(1, col + '02')
        g.fillStyle = grad; g.fill()

        // X-axis start & end timestamps
        g.fillStyle = '#91a0b6'
        g.textAlign = 'left'; g.fillText(dt(curve[0].timestamp), left, h - 11)
        g.textAlign = 'right'; g.fillText(dt(curve.at(-1).timestamp), right, h - 11)

        // End badges
        const badge = (y, txt, c) => {
            g.fillStyle = c + '24'; g.beginPath(); g.roundRect(right + 4, y - 9, w - right - 8, 18, 4); g.fill()
            g.fillStyle = c; g.textAlign = 'right'; g.fillText(txt, w - 7, y)
        }
        badge(yy(lastEq), fmt(lastEq, 0), col)
    }

    async function loadScorecard(refresh = false) {
        try {
            if (refresh) note('正在抓取最新真實行情並更新所有預測的實戰成績…')
            scorecard = await api('forecast-scorecard' + (refresh ? '?refresh=1' : ''))
            if (refresh) note()
        } catch (e) {
            note(e.message, true)
        }
        render()
    }

    async function loadBenchmarks() {
        try {
            const res = await api('benchmarks')
            for (const report of res.benchmarks || []) {
                if (!reports.has(report.symbol_id)) reports.set(report.symbol_id, report)
            }
        } catch (e) { note(e.message, true) }
        render()
    }

    async function loadCollectorAndFt() {
        try {
            const [c, f] = await Promise.all([api('collector'), api('finetune-status')])
            collectorState = c
            ftStatus = f
        } catch (e) {
            note(e.message, true)
        }
        render()
    }

    async function activate() {
        render()
        if (tab === 'scorecard') await loadScorecard(false)
        else if (tab === 'benchmark') await loadBenchmarks()
        else if (tab === 'data') await loadCollectorAndFt()
    }

    function scorecardHtml() {
        if (!scorecard) return '<div class="panel blank"><p>正在載入預測實戰戰績…</p></div>'
        const s = scorecard.summary
        const bd = scorecard.breakdown || []
        const recs = scorecard.records || []
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>實戰預測戰績總覽</h1><span class="sub">彙整所有已保存的未來行情預測與事後真實驗證結果</span></div>
            <div class="flex"><button id="scRefresh" class="border" ${labBusy ? 'disabled' : ''}>重新對照最新真實行情</button></div>
          </div>
          <div class="metrics">
            <div><button type="button">累積未來預測</button><strong>${s.total_forecasts}</strong><span>筆（已驗證 ${s.verified_forecasts} / 待驗證 ${s.pending_forecasts}）</span></div>
            <div><button type="button">實戰驗證總根數</button><strong>${s.total_verified_bars}</strong><span>根已收盤 K 線</span></div>
            <div><button type="button">實戰平均誤差率</button><strong>${s.avg_mape != null ? fmt(s.avg_mape, 3) : '—'}</strong><span>%</span></div>
            <div><button type="button">信賴區間帶命中</button><strong>${s.avg_in_band_pct != null ? fmt(s.avg_in_band_pct, 1) : '—'}</strong><span>%（真實價落於帶內）</span></div>
            <div><button type="button">逐根方向勝率</button><strong>${s.avg_dir_acc != null ? fmt(s.avg_dir_acc, 1) : '—'}</strong><span>%</span></div>
            <div><button type="button">整體趨勢命中</button><strong>${s.trend_win_rate != null ? fmt(s.trend_win_rate, 1) : '—'}</strong><span>%（${s.trend_hits}/${s.trend_total}）</span></div>
          </div>
        </section>
        ${bd.length ? `
        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>各模型 × 標的 × 週期實戰表現</h2></div></div>
          <div class="tablewrap"><table>
            <thead><tr><th>組合</th><th>筆數</th><th>已驗證根數</th><th>平均誤差率</th><th>帶內命中率</th><th>逐根方向</th><th>整體趨勢命中</th></tr></thead>
            <tbody>${bd.map(g => `<tr>
              <td>${esc(g.group)}</td><td>${g.count}</td><td>${g.bars}</td>
              <td>${g.avg_mape != null ? fmt(g.avg_mape, 3) + '%' : '—'}</td>
              <td class="mint">${g.avg_in_band != null ? fmt(g.avg_in_band, 1) + '%' : '—'}</td>
              <td>${g.avg_dir_acc != null ? fmt(g.avg_dir_acc, 1) + '%' : '—'}</td>
              <td>${g.trend_win_rate != null ? fmt(g.trend_win_rate, 0) + '% (' + g.trend_hits + '/' + g.trend_total + ')' : '—'}</td>
            </tr>`).join('')}</tbody>
          </table></div>
        </section>` : ''}
        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>全部未來預測追蹤表</h2><span class="sub">點擊時間可直接跳轉檢視對照圖表</span></div></div>
          ${recs.length ? `<div class="tablewrap"><table>
            <thead><tr><th>建立時間</th><th>標的 / 週期</th><th>模型</th><th>訊號 / 預期</th><th>進度</th><th>實戰 MAE</th><th>帶內命中</th><th>方向</th></tr></thead>
            <tbody>${recs.map((r, i) => `<tr>
              <td><button class="linkbtn" data-openfc="${esc(r.id)}">${dt(r.created)}</button></td>
              <td>${esc(r.symbol_id)} · ${esc(r.interval)}</td>
              <td>${esc(r.model || '—')}</td>
              <td>${!r.signal_reliable ? '<span class="sub">無可靠訊號</span>' : r.signal === 'bullish' ? '<span class="sig-bull">偏多 ▲</span>' : r.signal === 'bearish' ? '<span class="sig-bear">偏空 ▼</span>' : '盤整'} ${r.expected_pct != null ? (r.expected_pct >= 0 ? '+' : '') + fmt(r.expected_pct, 2) + '%' : ''}</td>
              <td>${r.matched}/${r.total}</td>
              <td>${r.mae != null ? fmt(r.mae, 2) : '待驗證'}</td>
              <td class="mint">${r.in_band_pct != null ? fmt(r.in_band_pct, 0) + '%' : '—'}</td>
              <td class="${r.trend_hit === true ? 'hit' : r.trend_hit === false ? 'miss' : ''}">${r.trend_hit === true ? '命中 ✓' : r.trend_hit === false ? '相反 ✕' : '—'}</td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>尚無未來預測紀錄。請先切到「行情預測」頁執行一次未來預測。</p></div>'}
        </section>`
    }

    function strategyHtml() {
        const ctx = getContext()
        const r = strategyRes?.source === ctx.source ? strategyRes : null
        const s = r?.summary
        const decimals = ctx.isVest ? ctx.symbols.find(sym => sym.id === ctx.symbolId)?.decimals ?? 2 : 4
        return `
        <section class="panel">
          <div class="head"><div class="heading"><h1>策略損益回測</h1><span class="sub">${esc(ctx.isVest ? ctx.symbolName + ' · ' + ctx.interval : ctx.source)} · ${esc(ctx.settings.model)}</span></div></div>
          <div class="labform">
            <label>輸入根數<input type="number" id="stLb" min="40" max="512" value="${r?.params?.lookback ?? 180}"></label>
            <label>單筆持有根數<input type="number" id="stHor" min="4" max="60" value="${r?.params?.horizon ?? 12}"></label>
            <label>滾動交易窗口數<input type="number" id="stSteps" min="3" max="25" value="${r?.params?.steps ?? 12}"></label>
            <label>取樣路徑數<select id="stSam">${[3, 5, 7].map(n => `<option value="${n}" ${(r?.params?.sample_count ?? 5) === n ? 'selected' : ''}>${n} 條路徑</option>`).join('')}</select></label>
            <label>進場路徑共識門檻<select id="stCons">${[[0.6, '≥ 60%'], [0.75, '≥ 75%'], [0.8, '≥ 80%'], [1.0, '100% 一致']].map(([v, l]) => `<option value="${v}" ${(r?.params?.min_consensus ?? 0.6) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
            <label>最低預期漲跌幅 (%)<input type="number" id="stMinPct" min="0" max="5" step="0.01" value="${r?.params?.min_expected_pct ?? 0.05}"></label>
            <label>來回手續費（基點）<input type="number" id="stFee" min="0" max="100" step="0.1" value="${r?.params?.fee_bps ?? 4}"></label>
            <label>單邊滑價（基點）<input type="number" id="stSlip" min="0" max="100" step="0.1" value="${r?.params?.slippage_bps ?? 1}"></label>
            <label>初始本金 (USD)<input type="number" id="stCap" min="100" max="10000000" step="0.01" value="${r?.params?.initial_capital ?? 10000}"></label>
            <label>槓桿倍數<select id="stLev">${[1, 2, 3, 5].map(v => `<option value="${v}" ${(r?.params?.leverage ?? 1) === v ? 'selected' : ''}>${v}x</option>`).join('')}</select></label>
            <label class="chklabel"><input type="checkbox" id="stShort" ${(r?.params?.allow_short ?? true) ? 'checked' : ''}> 允許順勢做空</label>
          </div>
          <div class="foot">
            <button id="runStrategy" class="primary" ${labBusy ? 'disabled' : ''}>${labBusy ? '模擬回測推論中…' : '執行策略損益回測'}</button>
            <small>收盤後判斷訊號，下一根開盤進場，持有期末收盤出場。進出各計一次滑價，手續費來回計一次。1 基點 = 0.01%。</small>
          </div>
        </section>
        ${r ? `
        <section class="panel result">
          <div class="head"><div class="heading"><h2>模擬績效 · ${esc(r.source)}</h2><span class="sub">${esc(r.model)} · ${r.params.steps} 段 · 來回手續費 ${r.params.fee_bps} 基點 · 單邊滑價 ${r.params.slippage_bps} 基點 · 耗時 ${r.elapsed_sec} 秒</span></div></div>
          <div class="metrics">
            <div><button type="button">策略總報酬率</button><strong class="${s.total_return_pct >= 0 ? 'sig-bull' : 'sig-bear'}">${s.total_return_pct >= 0 ? '+' : ''}${fmt(s.total_return_pct, 2)}%</strong><span>買入持有 ${s.buy_hold_return_pct >= 0 ? '+' : ''}${fmt(s.buy_hold_return_pct, 2)}%</span></div>
            <div><button type="button">期末帳戶淨值</button><strong>${fmt(s.final_equity, 2)}</strong><span>初始 ${fmt(s.initial_capital, 0)}</span></div>
            <div><button type="button">交易勝率</button><strong>${s.win_rate_pct != null ? fmt(s.win_rate_pct, 1) + '%' : '—'}</strong><span>${s.win_trades} 勝 / ${s.loss_trades} 負（觀望 ${s.skipped_windows}）</span></div>
            <div><button type="button">獲利因子 (PF)</button><strong>${fmt(s.profit_factor, 2)}</strong><span>${s.profit_factor == null ? '無虧損可供計算' : '平均獲利 ' + (s.avg_win_pct != null ? '+' + fmt(s.avg_win_pct, 2) + '%' : '—')}</span></div>
            <div><button type="button">最大回撤 (MDD)</button><strong class="sig-bear">${fmt(-s.max_drawdown_pct || 0, 2)}%</strong><span>平均虧損 ${s.avg_loss_pct != null ? fmt(s.avg_loss_pct, 2) + '%' : '—'}</span></div>
            <div><button type="button">風險調整報酬</button><strong>${s.sharpe_like != null ? fmt(s.sharpe_like, 2) : '—'}</strong><span>共 ${s.total_trades} 筆實際進場</span></div>
          </div>
          <div class="plotbox" style="height:240px;margin-bottom:10px"><canvas id="equityCanvas" aria-label="策略資金曲線對照買入持有"></canvas></div>
          <div class="foot"><span class="sub">實線為策略淨值，灰虛線為 1 倍買入持有。兩者均計入手續費與滑價。</span></div>
        </section>
        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>模擬交易明細</h2><span class="sub">時間為各根 K 線的起點。成交價已計入滑價。</span></div></div>
          ${r.trades.length ? `<div class="tablewrap"><table>
            <thead><tr><th>#</th><th>進場 K 線</th><th>出場 K 線</th><th>方向</th><th>路徑共識</th><th>預期</th><th>訊號收盤</th><th>進場開盤</th><th>進場成交</th><th>出場成交</th><th>淨損益%</th><th>損益金額</th><th>帳戶餘額</th></tr></thead>
            <tbody>${r.trades.map(t => `<tr>
              <td>${t.step}</td><td>${dt(t.entry_time)}</td><td>${dt(t.exit_time)}</td>
              <td class="${t.side === 'long' ? 'sig-bull' : 'sig-bear'}">${t.side === 'long' ? '做多 ▲' : '做空 ▼'}</td>
              <td>${fmt(t.consensus_pct, 0)}%</td>
              <td>${t.expected_pct >= 0 ? '+' : ''}${fmt(t.expected_pct, 2)}%</td>
              <td>${fmt(t.signal_price, decimals)}</td><td>${fmt(t.entry_open, decimals)}</td>
              <td>${fmt(t.entry_price, decimals)}</td><td>${fmt(t.exit_price, decimals)}</td>
              <td class="${t.net_pct >= 0 ? 'hit' : 'miss'}">${t.net_pct >= 0 ? '+' : ''}${fmt(t.net_pct, 2)}%</td>
              <td class="${t.pnl >= 0 ? 'hit' : 'miss'}">${t.pnl >= 0 ? '+' : ''}${fmt(t.pnl, 2)}</td>
              <td>${fmt(t.equity, 2)}</td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>所有窗口皆未達進場門檻（全數觀望）。可嘗試降低「路徑共識門檻」或「最低預期漲跌幅」再試。</p></div>'}
        </section>` : ''}`
    }

    function benchmarkHtml() {
        const ctx = getContext()
        const rep = reports.get(ctx.symbolId)
        return `
        <section class="panel">
          <div class="head"><div class="heading"><h1>多模型基準評測</h1><span class="sub">${esc(ctx.symbolName)} · 同一週期的模型會比對相同時段</span></div></div>
          <div class="labform">
            <div class="checkgroup"><span>評測模型</span>
              <label><input type="checkbox" name="bmModel" value="kronos-mini" checked> Kronos-mini (4.1M)</label>
              <label><input type="checkbox" name="bmModel" value="kronos-small" checked> Kronos-small (24.7M)</label>
              <label><input type="checkbox" name="bmModel" value="kronos-base" checked> Kronos-base (102.3M)</label>
            </div>
            <div class="checkgroup"><span>評測週期</span>
              ${['1m', '5m', '15m', '30m', '1h', '4h', '1d'].map(iv => `<label><input type="checkbox" name="bmIv" value="${iv}" ${['5m', '15m', '1h'].includes(iv) ? 'checked' : ''}> ${iv}</label>`).join('')}
            </div>
            <label>輸入根數<input type="number" id="bmLb" min="60" max="512" value="300"></label>
            <label>每段比對根數<input type="number" id="bmPl" min="12" max="120" value="48"></label>
            <label>評測區間數<input type="number" id="bmWindows" min="2" max="10" value="3"></label>
            <label>取樣路徑數<select id="bmSam"><option value="1">1 條</option><option value="3" selected>3 條</option><option value="5">5 條</option></select></label>
            <label class="chklabel"><input type="checkbox" id="bmFresh" checked> 評測前更新行情</label>
          </div>
          <div class="foot">
            <button id="runBench" class="primary" ${labBusy ? 'disabled' : ''}>${labBusy ? '評測執行中（切換模型需稍候）…' : '開始一鍵評測'}</button>
            <small id="bmHint"></small>
          </div>
        </section>
        ${rep ? `
        <section class="panel result">
          <div class="head" style="padding-bottom:12px">
            <div class="heading"><h2>${esc(rep.symbol_name)} 評測排名</h2>
            <span class="sub">${dt(rep.created)} · 輸入 ${rep.lookback} 根 · ${rep.window_count ? rep.window_count + ' 段 × ' + rep.pred_len + ' 根' : '舊版單段評測'} · ${rep.sample_count} 條路徑</span></div>
          </div>
          <div class="tablewrap"><table>
            <thead><tr><th>排名</th><th>模型</th><th>週期</th><th>平均誤差率</th><th>各段範圍</th><th>標準差</th><th>逐根方向</th><th>趨勢命中</th><th>帶內命中</th><th>MAE</th><th>RMSE</th><th>耗時</th></tr></thead>
            <tbody>${rep.results.map((r, i) => r.error
                ? `<tr><td>—</td><td>${esc(r.model_name)}</td><td>${esc(r.interval)}</td><td colspan="9" class="miss">${esc(r.error)}</td></tr>`
                : `<tr>
                  <td>#${i + 1}</td>
                  <td>${esc(r.model_name)}</td><td>${esc(r.interval)}</td>
                  <td class="mint">${fmt(r.mape, 3)}%</td>
                  <td>${r.windows ? fmt(r.mape_min, 3) + '–' + fmt(r.mape_max, 3) + '%' : '—'}</td>
                  <td>${r.windows ? fmt(r.mape_std, 3) + ' 個百分點' : '—'}</td>
                  <td>${fmt(r.dir_acc, 1)}%</td>
                  <td>${r.windows ? r.trend_hits + ' / ' + r.windows.length : r.trend_hit ? '命中' : '相反'}</td>
                  <td>${fmt(r.in_band_pct, 1)}%</td>
                  <td>${fmt(r.mae, 2)}</td><td>${fmt(r.rmse, 2)}</td><td>${r.elapsed_sec} 秒</td>
                </tr>`).join('')}</tbody>
          </table></div>
          ${rep.window_count && rep.best ? `
          <div class="foot"><small>按平均誤差率（MAPE）由低到高排序。標準差越小，各段誤差越接近。不同 K 線週期涵蓋的時間長度不同。</small></div>
          <details class="bench-details"><summary>查看各段時間與誤差</summary>
            <div class="tablewrap"><table>
              <thead><tr><th>模型</th><th>週期</th><th>比對區間</th><th>誤差率</th><th>逐根方向</th><th>趨勢</th></tr></thead>
              <tbody>${rep.results.flatMap(r => (r.windows || []).map(w => `<tr>
                <td>${esc(r.model_name)}</td><td>${esc(r.interval)}</td><td>${dt(w.from_time)} – ${dt(w.to_time)}</td>
                <td>${fmt(w.mape, 3)}%</td><td>${fmt(w.dir_acc, 1)}%</td><td>${w.trend_hit ? '命中' : '未命中'}</td>
              </tr>`)).join('')}</tbody>
            </table></div>
          </details>` : ''}
        </section>` : ''}`
    }

    function dataAndFinetuneHtml() {
        const c = collectorState
        const inv = c?.inventory || ftStatus?.inventory || []
        const ctx = getContext()
        const syms = ctx.symbols || []
        return `
        <section class="panel">
          <div class="head">
            <div class="heading"><h1>背景自動收盤資料收集器</h1><span class="trendbadge ${c?.enabled ? '' : 'miss'}">${c?.enabled ? '背景運行中' : '已暫停'}</span></div>
            <div class="flex"><button id="colSyncNow" class="primary" ${labBusy ? 'disabled' : ''}>立即同步全部</button></div>
          </div>
          <div class="labform">
            <label class="chklabel"><input type="checkbox" id="colEnabled" ${c?.enabled ? 'checked' : ''}> 啟用背景定時收集（服務開著就自動合併累積歷史）</label>
            <label>收集間隔<select id="colMin">${[10, 15, 30, 60].map(m => `<option value="${m}" ${(c?.every_minutes ?? 15) === m ? 'selected' : ''}>每 ${m} 分鐘</option>`).join('')}</select></label>
            <div class="checkgroup"><span>追蹤標的</span>
              ${syms.map(s => `<label><input type="checkbox" name="colSym" value="${s.id}" ${(c?.symbols || ['NAS100']).includes(s.id) ? 'checked' : ''}> ${esc(s.name)}</label>`).join('')}
            </div>
            <div class="checkgroup"><span>追蹤週期</span>
              ${['1m', '5m', '15m', '30m', '1h', '4h', '1d'].map(iv => `<label><input type="checkbox" name="colIv" value="${iv}" ${(c?.intervals || ['1m', '5m', '15m', '1h']).includes(iv) ? 'checked' : ''}> ${iv}</label>`).join('')}
            </div>
          </div>
          <div class="foot">
            <button id="colSave" class="border" ${labBusy ? 'disabled' : ''}>儲存收集設定</button>
            <small>${c?.last_run ? '上次自動同步：' + dt(c.last_run) + '（' + (c.last_results?.filter(x => x.ok).length || 0) + ' 個檔案成功）' : '服務啟動後約 12 秒會自動執行首次背景同步。單檔上限 25,000 根。'}</small>
          </div>
        </section>

        <section class="panel result">
          <div class="head" style="padding-bottom:12px"><div class="heading"><h2>本機歷史資料庫（data/）</h2><span class="sub">共 ${inv.length} 個累積檔案</span></div></div>
          ${inv.length ? `<div class="tablewrap"><table>
            <thead><tr><th>檔案名稱</th><th>標的</th><th>週期</th><th>累積根數</th><th>時間範圍</th><th>檔案大小</th></tr></thead>
            <tbody>${inv.map(x => `<tr>
              <td>${esc(x.file_name)}</td><td>${esc(x.symbol_name)}</td><td>${esc(x.interval)}</td>
              <td class="${x.rows >= ftStatus?.recommended_min_rows ? 'hit' : ''}">${x.rows.toLocaleString('en-US')} 根</td>
              <td>${dt(x.start_date)} – ${dt(x.end_date)}</td><td>${x.size_kb} KB</td>
            </tr>`).join('')}</tbody>
          </table></div>` : '<div class="blank"><p>尚無累積檔案，點上方「立即同步全部」即可開始建立。</p></div>'}
        </section>

        <section class="panel result">
          <div class="head"><div class="heading"><h2>專屬微調資料集與設定檔產生器（finetune_csv）</h2><span class="sub">一鍵產出含 amount 欄位的 CSV、本機離線路徑 YAML 與雙擊訓練啟動檔</span></div></div>
          <div class="labform">
            <label>訓練標的<select id="ftSym">${syms.map(s => `<option value="${s.id}" ${s.id === ctx.symbolId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
            <label>K 線週期<select id="ftIv">${['1m', '5m', '15m', '30m', '1h', '4h', '1d'].map(iv => `<option value="${iv}" ${iv === ctx.interval ? 'selected' : ''}>${iv}</option>`).join('')}</select></label>
            <label>基礎模型<select id="ftModel">
              <option value="kronos-small">Kronos-small (24.7M · 推薦)</option>
              <option value="kronos-base">Kronos-base (102.3M)</option>
              <option value="kronos-mini">Kronos-mini (4.1M)</option>
            </select></label>
            <label>輸入根數<input type="number" id="ftLb" min="60" max="512" value="256"></label>
            <label>預測根數<input type="number" id="ftPl" min="12" max="120" value="48"></label>
            <label>編碼器訓練輪數<input type="number" id="ftTokEp" min="1" max="100" value="15"></label>
            <label>基礎模型訓練輪數<input type="number" id="ftModEp" min="1" max="100" value="10"></label>
          </div>
          <div class="foot">
            <button id="ftPrepare" class="primary" ${labBusy ? 'disabled' : ''}>產生微調設定與啟動檔</button>
            <small id="ftHint"></small>
            <button id="ftShort" class="border" hidden>改用 60 / 12 根</button>
          </div>
          <div id="ftResultBox" class="ftresult" hidden></div>
        </section>`
    }

    function updateHints() {
        if (tab === 'benchmark') {
            const n = Number(byId('bmWindows').value)
            const required = Number(byId('bmLb').value) + n * Number(byId('bmPl').value)
            byId('bmHint').textContent = `每個週期需 ${fmt(required, 0)} 根 K 線，比對最近 ${n} 段互不重疊的行情。` +
                (byId('bmFresh').checked ? '' : '優先使用本機檔案，缺檔時才同步行情。')
        } else if (tab === 'data') {
            const inv = collectorState?.inventory || ftStatus?.inventory || []
            const rows = inv.find(x => x.symbol_id === byId('ftSym').value && x.interval === byId('ftIv').value)?.rows ?? 0
            // The validation set is the final 15% and must exceed one complete window.
            const required = Math.floor((Number(byId('ftLb').value) + Number(byId('ftPl').value) + 1) * 100 / 15) + 1
            byId('ftHint').textContent = `目前有 ${fmt(rows, 0)} 根，訓練與驗證至少需要 ${fmt(required, 0)} 根。` +
                (rows < required ? '可繼續收集行情或縮短輸入與預測長度。' : '產生檔案後，雙擊 .bat 開始訓練。')
            byId('ftShort').hidden = rows < 487 || rows >= required
        }
    }
    root.addEventListener('input', updateHints)

    function render() {
        const source = getContext().source
        if (source !== lastSource) {
            edits.delete('ftSym')
            edits.delete('ftIv')
            lastSource = source
        }
        root.innerHTML = `
        <div class="labtabs">
          <button data-ltab="scorecard" class="${tab === 'scorecard' ? 'on' : ''}">實戰戰績表</button>
          <button data-ltab="strategy" class="${tab === 'strategy' ? 'on' : ''}">策略損益回測</button>
          <button data-ltab="benchmark" class="${tab === 'benchmark' ? 'on' : ''}">多模型基準評測</button>
          <button data-ltab="data" class="${tab === 'data' ? 'on' : ''}">資料收集與微調</button>
        </div>
        <div class="labbody">${
            tab === 'scorecard' ? scorecardHtml()
            : tab === 'strategy' ? strategyHtml()
            : tab === 'benchmark' ? benchmarkHtml()
            : dataAndFinetuneHtml()
        }</div>`

        for (const el of q('input,select')) {
            const key = controlKey(el)
            if (!edits.has(key)) continue
            if (el.type === 'checkbox') el.checked = edits.get(key)
            else el.value = edits.get(key)
        }
        updateHints()
        if (labBusy) q('button, input, select').forEach(el => { el.disabled = true })
        q('[data-ltab]').forEach(b => {
            b.onclick = () => {
                if (labBusy) return
                tab = b.dataset.ltab
                activate()
            }
        })

        // Wire Scorecard actions
        const scBtn = byId('scRefresh')
        if (scBtn) scBtn.onclick = async () => { setBusy(true); await loadScorecard(true); setBusy(false) }
        q('[data-openfc]').forEach(b => {
            b.onclick = () => openForecastById(b.dataset.openfc)
        })

        // Wire Strategy actions
        if (strategyRes?.curve) {
            requestAnimationFrame(() => drawEquityChart(byId('equityCanvas'), strategyRes.curve, strategyRes.summary.initial_capital))
        }
        const stBtn = byId('runStrategy')
        if (stBtn) stBtn.onclick = async () => {
            if (!validNumbers(stBtn)) return
            const ctx = getContext()
            setBusy(true)
            note('正在執行滾動策略損益回測（依窗口數需數秒至十數秒）…')
            try {
                const payload = {
                    lookback: Number(byId('stLb').value),
                    horizon: Number(byId('stHor').value),
                    steps: Number(byId('stSteps').value),
                    sample_count: Number(byId('stSam').value),
                    min_consensus: Number(byId('stCons').value),
                    min_expected_pct: Number(byId('stMinPct').value),
                    fee_bps: Number(byId('stFee').value),
                    slippage_bps: Number(byId('stSlip').value),
                    expected_model: ctx.settings.model,
                    expected_device: ctx.settings.device,
                    initial_capital: Number(byId('stCap').value),
                    leverage: Number(byId('stLev').value),
                    allow_short: byId('stShort').checked,
                    temperature: ctx.settings.temperature,
                    top_p: ctx.settings.top_p,
                    fresh: false,
                }
                if (ctx.isVest) { payload.symbol = ctx.symbolId; payload.interval = ctx.interval }
                else {
                    const f = (await api('data-files')).find(x => x.name === ctx.source)
                    if (!f) throw Error('找不到本機行情檔。')
                    payload.file_path = f.path
                }
                await ensureModel()
                strategyRes = await api('strategy-backtest', payload)
                note()
            } catch (e) {
                note(e.message, true)
            } finally {
                setBusy(false)
            }
        }

        // Wire Benchmark actions
        const bmBtn = byId('runBench')
        if (bmBtn) bmBtn.onclick = async () => {
            if (!validNumbers(bmBtn)) return
            const ctx = getContext()
            const models = q('input[name="bmModel"]:checked').map(el => el.value)
            const intervals = q('input[name="bmIv"]:checked').map(el => el.value)
            if (!models.length || !intervals.length) { note('請至少勾選一個模型與一個週期。', true); return }
            setBusy(true)
            const windows = Number(byId('bmWindows').value)
            note(`正在評測 ${models.length * intervals.length} 組模型與週期，每組比對 ${windows} 段行情…`)
            try {
                const report = await api('benchmark', {
                    symbol: ctx.symbolId,
                    models,
                    intervals,
                    lookback: Number(byId('bmLb').value),
                    pred_len: Number(byId('bmPl').value),
                    window_count: windows,
                    sample_count: Number(byId('bmSam').value),
                    device: ctx.settings.device,
                    fresh: byId('bmFresh').checked,
                })
                reports.set(report.symbol_id, report)
                note()
            } catch (e) {
                note(e.message, true)
            } finally {
                setBusy(false)
            }
        }

        // Wire Collector & Fine-tune actions
        const saveCol = async (action = null) => {
            const syms = q('input[name="colSym"]:checked').map(el => el.value)
            const ivs = q('input[name="colIv"]:checked').map(el => el.value)
            if (!syms.length || !ivs.length) { note('請至少勾選一個追蹤標的與週期。', true); return }
            setBusy(true)
            if (action === 'sync_now') note('正在同步所有追蹤標的與週期至本機歷史檔…')
            try {
                collectorState = await api('collector', {
                    enabled: byId('colEnabled').checked,
                    every_minutes: Number(byId('colMin').value),
                    symbols: syms,
                    intervals: ivs,
                    ...(action ? {action} : {}),
                })
                note(action === 'sync_now' ? '同步完成！本機歷史資料已更新合併。' : '背景收集器設定已儲存。')
                setTimeout(() => { if (document.getElementById('note')?.textContent.includes('完成') || document.getElementById('note')?.textContent.includes('已儲存')) note() }, 3500)
            } catch (e) {
                note(e.message, true)
            } finally {
                setBusy(false)
            }
        }
        const colSave = byId('colSave'), colSync = byId('colSyncNow')
        if (colSave) colSave.onclick = () => saveCol(null)
        if (colSync) colSync.onclick = () => saveCol('sync_now')

        const short = byId('ftShort')
        if (short) short.onclick = () => {
            for (const [id, value] of [['ftLb', '60'], ['ftPl', '12']]) {
                byId(id).value = value
                edits.set(id, value)
            }
            updateHints()
        }
        const ftBtn = byId('ftPrepare')
        if (ftBtn) ftBtn.onclick = async () => {
            if (!validNumbers(ftBtn)) return
            setBusy(true)
            note('正在準備微調資料集與設定檔…')
            try {
                const res = await api('finetune-prepare', {
                    symbol: byId('ftSym').value,
                    interval: byId('ftIv').value,
                    model_key: byId('ftModel').value,
                    lookback: Number(byId('ftLb').value),
                    pred_len: Number(byId('ftPl').value),
                    tokenizer_epochs: Number(byId('ftTokEp').value),
                    basemodel_epochs: Number(byId('ftModEp').value),
                })
                note()
                setBusy(false)
                const box = byId('ftResultBox')
                if (box) {
                    box.hidden = false
                    box.innerHTML = `<div class="previewbox">
                      <div><strong>✅ 微調檔案已就緒（共 ${res.rows.toLocaleString('en-US')} 根，離線模型快取：${res.offline_ready ? '已就緒' : '需連網下載'}）</strong></div>
                      <div>訓練資料：<code>${esc(res.dataset_path)}</code></div>
                      <div>YAML 設定：<code>${esc(res.config_path)}</code></div>
                      <div>一鍵訓練檔：<code>${esc(res.launcher_path)}</code></div>
                      ${res.warning ? `<div style="color:var(--amber);margin-top:4px">⚠ ${esc(res.warning)}</div>` : ''}
                    </div>`
                }
            } catch (e) {
                note(e.message, true)
                setBusy(false)
            }
        }
    }

    return {activate, render, setTab(t) { tab = t; activate() }}
}
