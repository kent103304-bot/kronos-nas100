/* Kronos PropSim UI Controller:
 * - Black 1m K-Line (white up / grey down), Red/Green Volume, VWAP line
 * - Exact 10-step price-axis '+' inline order bar -> '⋯' menu -> draggable Entry/TP/SL tags
 * - Left-rail Long/Short Risk-Reward visual box with 4-decimal risk sizing
 * - Synthetic 28,057 (0.25 tick) generator + CSV import/replay (1x / 10x / 60x)
 * - Full localStorage persistence across reloads
 */
(function () {
  'use strict';

  const {
    TradingAccount,
    calcRiskSizing,
    classifyOrderCondition,
    validateBracketPrice,
    floor4,
    roundP,
    snapTick,
  } = window.SimEngine;

  const $ = id => document.getElementById(id);
  const STORAGE_KEY = 'kronos.propsim.v1';
  const TZ_SHIFT = -new Date().getTimezoneOffset() * 60;

  // ==================== Formatters & Toasts ====================
  const fmtP = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtUsd = v => {
    const n = Number(v);
    return (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const fmtSigned = v => {
    const n = Number(v);
    return (n >= 0 ? '+$' : '-$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const nowStr = () => new Date().toLocaleTimeString('zh-TW', { hour12: false });

  function toast(msg, kind = 'info') {
    const stack = $('toastStack');
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    stack.prepend(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .3s';
      setTimeout(() => el.remove(), 320);
    }, 3800);
  }

  // ==================== Persistent Account ====================
  function loadSavedAccount() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  const account = new TradingAccount(loadSavedAccount());
  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(account.toSnapshot()));
    } catch (_) {}
  }

  // ==================== App Runtime State ====================
  const ui = {
    tool: 'cursor',         // 'cursor' | 'long' | 'short'
    showVwap: true,
    paused: false,
    speed: 1,               // 1, 10, 60
    mode: 'random',         // 'random' | 'csv'
    dockTab: 'positions',
    bars: [],               // [{ time, open, high, low, close, volume }]
    csvQueue: [],           // remaining bars for CSV replay
    csvTotal: 0,
    csvName: '',
    tickInBar: 0,
    lastPrice: 28057.00,
    sessionOpen: 28057.00,
    vwapCumPV: 0,
    vwapCumV: 0,
    vwapDay: null,
    // Hover '+' state
    hoverPrice: null,
    hoverY: 0,
    // Step 2-5 inline draft order
    draft: null,            // { price, side, orderType, qty, moreOpen }
    // Draggable bracket state (Step 8-9)
    bracketDrag: null,      // { kind: 'tp'|'sl', price }
    // Long / Short visual box state
    rrBox: null,            // { side, t1, t2, entry, sl, tp }
    rrDrag: null,           // { handle, startY, startX, origEntry, origSl, origTp, origT1, origT2 }
    // Lightweight Charts PriceLine refs
    lines: { entry: null, tp: null, sl: null, orders: [] },
  };

  // ==================== Lightweight Charts Init ====================
  const chartWrap = $('chartWrap');
  const chartContainer = $('chartContainer');

  const chart = LightweightCharts.createChart(chartContainer, {
    width: chartWrap.clientWidth,
    height: chartWrap.clientHeight,
    layout: {
      background: { type: 'solid', color: '#06080c' },
      textColor: '#9aaac0',
      fontFamily: '"Segoe UI", "Microsoft JhengHei UI", sans-serif',
    },
    grid: {
      vertLines: { color: '#111722' },
      horzLines: { color: '#111722' },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: '#475569', style: LightweightCharts.LineStyle.Dashed },
      horzLine: { color: '#475569', style: LightweightCharts.LineStyle.Dashed },
    },
    rightPriceScale: {
      borderColor: '#1f2937',
      scaleMargins: { top: 0.08, bottom: 0.22 },
      autoScale: true,
    },
    timeScale: {
      borderColor: '#1f2937',
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 12,
      barSpacing: 9,
    },
  });

  // White up, Grey down candlesticks
  const candleSeries = chart.addCandlestickSeries({
    upColor: '#f1f5f9',
    downColor: '#6b7280',
    borderUpColor: '#f1f5f9',
    borderDownColor: '#6b7280',
    wickUpColor: '#e2e8f0',
    wickDownColor: '#9ca3af',
    priceFormat: { type: 'price', precision: 2, minMove: 0.25 },
  });

  // Red / Green Volume Histogram
  const volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: 'volume' },
    priceScaleId: '',
  });
  volumeSeries.priceScale().applyOptions({
    scaleMargins: { top: 0.81, bottom: 0 },
  });

  // VWAP Line
  const vwapSeries = chart.addLineSeries({
    color: '#38bdf8',
    lineWidth: 2,
    priceLineVisible: false,
    lastValueVisible: true,
    crosshairMarkerVisible: false,
  });

  const volCol = b => (b.close >= b.open ? 'rgba(34, 197, 94, 0.50)' : 'rgba(239, 68, 68, 0.50)');
  const dayKey = sec => Math.floor(sec / 86400);

  function computeVwapSeries(bars) {
    let cumPV = 0, cumV = 0, curDay = null;
    const out = [];
    for (const b of bars) {
      const dk = dayKey(b.time);
      if (dk !== curDay) { cumPV = 0; cumV = 0; curDay = dk; }
      const tp = (b.high + b.low + b.close) / 3;
      const v = Math.max(0.0001, Number(b.volume) || 1);
      cumPV += tp * v;
      cumV += v;
      out.push({ time: b.time, value: roundP(cumPV / cumV) });
    }
    ui.vwapCumPV = cumPV;
    ui.vwapCumV = cumV;
    ui.vwapDay = curDay;
    return out;
  }

  function updateVwapForLatestBar(bar, isNewBar) {
    const dk = dayKey(bar.time);
    if (isNewBar) {
      if (dk !== ui.vwapDay) { ui.vwapCumPV = 0; ui.vwapCumV = 0; ui.vwapDay = dk; }
      const tp = (bar.high + bar.low + bar.close) / 3;
      const v = Math.max(0.0001, Number(bar.volume) || 1);
      ui.vwapCumPV += tp * v;
      ui.vwapCumV += v;
    }
    // Recompute active bar's contribution accurately from previous cumulative total
    const prevBars = ui.bars;
    let pv = 0, vv = 0;
    for (let i = prevBars.length - 1; i >= 0; i--) {
      if (dayKey(prevBars[i].time) !== dk) break;
      const b = prevBars[i];
      const v = Math.max(0.0001, Number(b.volume) || 1);
      pv += ((b.high + b.low + b.close) / 3) * v;
      vv += v;
    }
    const vwap = roundP(pv / Math.max(vv, 0.0001));
    vwapSeries.update({ time: bar.time, value: vwap });
    $('vwapVal').textContent = fmtP(vwap);
  }

  // ==================== Synthetic 28,057 (0.25 tick) Generator ====================
  function generateSyntheticBars(count = 200, endPrice = 28057.00) {
    const nowSec = Math.floor(Date.now() / 1000) + TZ_SHIFT;
    const curMin = nowSec - (nowSec % 60);
    const startSec = curMin - (count - 1) * 60;
    const raw = [];
    let p = endPrice;
    for (let i = 0; i < count; i++) {
      const open = p;
      let high = open, low = open, cur = open;
      for (let s = 0; s < 10; s++) {
        const ticks = Math.round((Math.random() - 0.5) * 14);
        cur += ticks * 0.25;
        if (cur > high) high = cur;
        if (cur < low) low = cur;
      }
      const vol = Math.round(40 + Math.abs(cur - open) * 12 + Math.random() * 110);
      raw.push({ time: startSec + i * 60, open, high, low, close: cur, volume: vol });
      p = cur;
    }
    const shift = snapTick(endPrice - raw[raw.length - 1].close, 0.25);
    return raw.map(b => ({
      time: b.time,
      open: snapTick(b.open + shift, 0.25),
      high: snapTick(b.high + shift, 0.25),
      low: snapTick(b.low + shift, 0.25),
      close: snapTick(b.close + shift, 0.25),
      volume: b.volume,
    }));
  }

  function loadChartData(bars) {
    ui.bars = bars;
    ui.sessionOpen = bars[0].open;
    ui.lastPrice = bars[bars.length - 1].close;
    ui.tickInBar = 0;

    candleSeries.setData(bars.map(b => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })));
    volumeSeries.setData(bars.map(b => ({ time: b.time, value: b.volume, color: volCol(b) })));
    const vwaps = computeVwapSeries(bars);
    vwapSeries.setData(vwaps);
    $('vwapVal').textContent = vwaps.length ? fmtP(vwaps[vwaps.length - 1].value) : '—';

    const n = bars.length;
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 90), to: n + 12 });
    syncMarkers();
    syncPriceLines();
    updateOhlc(bars[n - 1]);
    renderAll();
  }

  function initRandomFeed() {
    ui.mode = 'random';
    ui.csvQueue = [];
    ui.csvTotal = 0;
    $('feedModeTag').textContent = 'SIM 1m';
    $('btnStep').hidden = true;
    $('btnRandom').hidden = true;
    $('replayInfo').textContent = '隨機行情 · 起始 28,057 · 最小跳動 0.25';
    loadChartData(generateSyntheticBars(200, 28057.00));
  }

  // ==================== CSV Parser & Replay ====================
  function parseCsvTime(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const num = Number(s);
      const sec = num > 1e12 ? Math.floor(num / 1000) : num;
      return sec + TZ_SHIFT;
    }
    const iso = s.includes('T') ? s : s.replace(' ', 'T');
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    return Math.floor(ms / 1000) + TZ_SHIFT;
  }

  function parseCsvBars(text) {
    const lines = text.replace(/\r/g, '').split('\n').filter(l => l.trim());
    if (lines.length < 2) throw new Error('CSV 資料不足（至少需標題列與資料列）。');
    const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
    const idxT = headers.findIndex(h => ['time', 'timestamp', 'timestamps', 'date', 'datetime'].includes(h));
    const idxO = headers.indexOf('open');
    const idxH = headers.indexOf('high');
    const idxL = headers.indexOf('low');
    const idxC = headers.indexOf('close');
    const idxV = headers.indexOf('volume');
    if (idxT < 0 || idxO < 0 || idxH < 0 || idxL < 0 || idxC < 0) {
      throw new Error('CSV 必須包含 time, open, high, low, close（以及選填 volume）欄位。');
    }
    const map = new Map();
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(',');
      if (cols.length < 5) continue;
      const t = parseCsvTime(cols[idxT]);
      const o = Number(cols[idxO]), h = Number(cols[idxH]), l = Number(cols[idxL]), c = Number(cols[idxC]);
      const v = idxV >= 0 ? Math.max(0, Number(cols[idxV]) || 0) : 100;
      if (t == null || ![o, h, l, c].every(Number.isFinite)) continue;
      map.set(t, { time: t, open: o, high: Math.max(h, o, c), low: Math.min(l, o, c), close: c, volume: v });
    }
    const bars = Array.from(map.values()).sort((a, b) => a.time - b.time);
    if (bars.length < 10) throw new Error('有效 K 線少於 10 根，請檢查 CSV 格式。');
    return bars;
  }

  function stepCsvBar() {
    if (!ui.csvQueue.length) {
      ui.paused = true;
      $('btnPause').textContent = '繼續';
      toast('CSV 歷史資料已重播完畢。', 'info');
      return;
    }
    const bar = ui.csvQueue.shift();
    ui.bars.push(bar);
    ui.lastPrice = bar.close;
    candleSeries.update({ time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close });
    volumeSeries.update({ time: bar.time, value: bar.volume, color: volCol(bar) });
    updateVwapForLatestBar(bar, true);

    const events = account.onBar(bar, nowStr());
    handleEngineEvents(events);
    $('replayInfo').textContent = `CSV 重播 (${ui.csvName}) · 剩餘 ${ui.csvQueue.length} / ${ui.csvTotal} 根`;
    renderAll();
  }

  // ==================== Random Tick Loop ====================
  function stepRandomTick() {
    if (!ui.bars.length) return;
    const cur = ui.bars[ui.bars.length - 1];
    ui.tickInBar += 1;

    // Step in exact 0.25 increments with mild mean-reversion around 28,057
    const driftTicks = (28057 - ui.lastPrice) * 0.001;
    const moveTicks = Math.round((Math.random() - 0.5) * 10 + driftTicks);
    const nextP = Math.max(100, snapTick(ui.lastPrice + moveTicks * 0.25, 0.25));
    const prevP = ui.lastPrice;
    ui.lastPrice = nextP;

    let barForEngine;
    if (ui.tickInBar >= 60) {
      ui.tickInBar = 0;
      const nb = {
        time: cur.time + 60,
        open: nextP,
        high: nextP,
        low: nextP,
        close: nextP,
        volume: Math.round(5 + Math.random() * 18),
      };
      ui.bars.push(nb);
      candleSeries.update({ time: nb.time, open: nb.open, high: nb.high, low: nb.low, close: nb.close });
      volumeSeries.update({ time: nb.time, value: nb.volume, color: volCol(nb) });
      updateVwapForLatestBar(nb, true);
      barForEngine = nb;
    } else {
      cur.close = nextP;
      if (nextP > cur.high) cur.high = nextP;
      if (nextP < cur.low) cur.low = nextP;
      cur.volume += Math.round(2 + Math.random() * 12);
      candleSeries.update({ time: cur.time, open: cur.open, high: cur.high, low: cur.low, close: cur.close });
      volumeSeries.update({ time: cur.time, value: cur.volume, color: volCol(cur) });
      updateVwapForLatestBar(cur, false);
      // Use micro-tick high/low so newly placed SL/TP isn't triggered by earlier bar extremes
      barForEngine = {
        time: cur.time,
        open: prevP,
        high: Math.max(prevP, nextP),
        low: Math.min(prevP, nextP),
        close: nextP,
      };
    }

    const events = account.onBar(barForEngine, nowStr());
    handleEngineEvents(events);
    renderAll();
  }

  let loopTimer = null;
  function restartLoop() {
    if (loopTimer) clearInterval(loopTimer);
    if (ui.mode === 'csv') {
      const intervalMs = Math.max(16, Math.round(1000 / ui.speed));
      loopTimer = setInterval(() => {
        if (!ui.paused) stepCsvBar();
      }, intervalMs);
    } else {
      // Random: 1x = 1 tick/sec, 10x = 10 ticks/sec, 60x = 60 ticks/sec (1 bar/sec)
      const ticksPerFrame = ui.speed === 60 ? 3 : 1;
      const intervalMs = ui.speed === 60 ? 50 : Math.round(1000 / ui.speed);
      loopTimer = setInterval(() => {
        if (ui.paused) return;
        for (let k = 0; k < ticksPerFrame; k++) stepRandomTick();
      }, intervalMs);
    }
  }

  // ==================== Engine Events & Chart Lines / Markers ====================
  function handleEngineEvents(events) {
    if (!events || !events.length) return;
    for (const ev of events) {
      if (ev.type === 'order_filled') {
        if (ev.kind === 'closed') {
          toast(`${ev.message}｜淨損益 ${fmtSigned(ev.trade.pnl)}`, ev.trade.pnl >= 0 ? 'ok' : 'info');
        } else {
          const p = ev.position;
          toast(`掛單成交：${p.side === 'long' ? '買入' : '賣出'} ${ev.qty.toFixed(4)} @ ${fmtP(ev.fillPrice)}`, 'ok');
        }
      } else if (ev.type === 'order_rejected') {
        toast(ev.error, 'err');
      } else if (ev.type === 'bracket_hit') {
        toast(`${ev.trade.reason} 觸發 @ ${fmtP(ev.trade.exitPrice)}｜損益 ${fmtSigned(ev.trade.pnl)}`, ev.trade.pnl >= 0 ? 'ok' : 'err');
      } else if (ev.type === 'blown') {
        toast(ev.message, 'err');
      } else if (ev.type === 'passed') {
        toast(ev.message, 'ok');
      }
    }
    persist();
    syncMarkers();
    syncPriceLines();
  }

  function syncMarkers() {
    if (!ui.bars.length) return;
    const minT = ui.bars[0].time;
    const maxT = ui.bars[ui.bars.length - 1].time;
    const ms = account.markers
      .filter(m => m.time >= minT && m.time <= maxT)
      .sort((a, b) => a.time - b.time)
      .map(m => ({
        time: m.time,
        position: m.side === 'long' ? 'belowBar' : 'aboveBar',
        color: m.side === 'long' ? '#34d399' : '#fb7185',
        shape: m.side === 'long' ? 'arrowUp' : 'arrowDown',
        text: m.text,
      }));
    candleSeries.setMarkers(ms);
  }

  function clearAllPriceLines() {
    for (const k of ['entry', 'tp', 'sl']) {
      if (ui.lines[k]) {
        try { candleSeries.removePriceLine(ui.lines[k]); } catch (_) {}
        ui.lines[k] = null;
      }
    }
    for (const l of ui.lines.orders) {
      try { candleSeries.removePriceLine(l); } catch (_) {}
    }
    ui.lines.orders = [];
  }

  function syncPriceLines() {
    clearAllPriceLines();
    const pos = account.position;
    if (pos) {
      ui.lines.entry = candleSeries.createPriceLine({
        price: pos.entryPrice,
        color: pos.side === 'long' ? '#34d399' : '#fb7185',
        lineWidth: 2,
        lineStyle: LightweightCharts.LineStyle.Solid,
        axisLabelVisible: true,
        title: '',
      });
      if (pos.tp != null) {
        ui.lines.tp = candleSeries.createPriceLine({
          price: pos.tp,
          color: '#22c55e',
          lineWidth: 1,
          lineStyle: LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true,
          title: '停利',
        });
      }
      if (pos.sl != null) {
        ui.lines.sl = candleSeries.createPriceLine({
          price: pos.sl,
          color: '#ef4444',
          lineWidth: 1,
          lineStyle: LightweightCharts.LineStyle.Dashed,
          axisLabelVisible: true,
          title: '停損',
        });
      }
    }
    for (const o of account.orders) {
      const lbl = (o.side === 'long' ? '買入' : '賣出') + (o.orderType === 'limit' ? '限價' : '停損') + ' ' + o.qty.toFixed(4);
      ui.lines.orders.push(candleSeries.createPriceLine({
        price: o.price,
        color: o.side === 'long' ? '#38bdf8' : '#f59e0b',
        lineWidth: 1,
        lineStyle: LightweightCharts.LineStyle.Dashed,
        axisLabelVisible: true,
        title: lbl,
      }));
    }
  }

  // ==================== Step 1–5: '+' Button, Inline Order Bar, '⋯' Menu ====================
  function getPsWidth() {
    try { const w = chart.priceScale('right').width(); if (w > 20) return w; } catch (_) {}
    return 76;
  }

  function closeDraft() {
    ui.draft = null;
    $('draftLine').hidden = true;
    $('inlineBar').hidden = true;
    $('morePanel').hidden = true;
  }

  function openDraftAt(price) {
    const p = snapTick(price, account.config.tickSize);
    const defaultSide = p >= ui.lastPrice ? 'short' : 'long';
    ui.draft = {
      price: p,
      side: defaultSide,
      orderType: 'limit',
      qty: Number($('ibQty').value) > 0 ? Number($('ibQty').value) : 0.5,
      moreOpen: false,
    };
    $('axisPlus').hidden = true;
    renderDraftUI();
  }

  function renderDraftUI() {
    const d = ui.draft;
    if (!d) { closeDraft(); return; }
    const psW = getPsWidth();
    const wrapW = chartWrap.clientWidth;
    const wrapH = chartWrap.clientHeight;
    const y = candleSeries.priceToCoordinate(d.price);

    if (y == null || y < 8 || y > wrapH - 28) {
      $('draftLine').hidden = true;
      $('inlineBar').hidden = true;
      $('morePanel').hidden = true;
      return;
    }

    const lineEl = $('draftLine');
    lineEl.style.top = Math.round(y) + 'px';
    lineEl.style.right = psW + 'px';
    lineEl.style.borderTopColor = d.side === 'long' ? '#34d399' : '#fb7185';
    lineEl.hidden = false;

    const bar = $('inlineBar');
    bar.style.top = Math.max(20, Math.min(wrapH - 42, y)) + 'px';
    bar.style.right = (psW + 10) + 'px';
    bar.hidden = false;

    $('ibPriceTag').textContent = fmtP(d.price);
    if (document.activeElement !== $('ibQty')) $('ibQty').value = d.qty;

    const cond = classifyOrderCondition(d.side, d.orderType, d.price, ui.lastPrice);
    const sideZh = d.side === 'long' ? '買入' : '賣出';
    const typeZh = d.orderType === 'limit' ? '限價' : '停損';
    const submitBtn = $('ibSubmit');
    submitBtn.className = 'ib-submit ' + (d.side === 'long' ? 'buy' : 'sell');
    submitBtn.textContent = cond.immediate ? `${sideZh}（立刻成交）` : `${sideZh}${typeZh}`;

    const mp = $('morePanel');
    mp.hidden = !d.moreOpen;
    if (d.moreOpen) {
      const mpH = 216;
      const topPx = (y + 24 + mpH < wrapH) ? (y + 20) : Math.max(8, y - mpH - 20);
      mp.style.top = topPx + 'px';
      mp.style.right = (psW + 10) + 'px';

      $('mpBuy').classList.toggle('on', d.side === 'long');
      $('mpSell').classList.toggle('on', d.side === 'short');
      $('mpLimit').classList.toggle('on', d.orderType === 'limit');
      $('mpStop').classList.toggle('on', d.orderType === 'stop');
      if (document.activeElement !== $('mpPrice')) $('mpPrice').value = d.price;
      $('mpTotal').textContent = fmtUsd((Number(d.qty) || 0) * d.price);

      const warn = $('mpWarn');
      warn.hidden = !cond.immediate;
      if (cond.immediate) warn.textContent = cond.message;
    }
  }

  function submitDraftOrder() {
    if (!ui.draft) return;
    const d = ui.draft;
    const curBar = ui.bars[ui.bars.length - 1];
    const res = account.placeOrder({
      side: d.side,
      orderType: d.orderType,
      qty: d.qty,
      price: d.price,
      marketPrice: ui.lastPrice,
      barTime: curBar ? curBar.time : null,
      timeStr: nowStr(),
    });
    if (!res.ok) {
      toast(res.error, 'err');
      return;
    }
    if (res.kind === 'order') {
      const o = res.order;
      toast(`已掛單：${o.side === 'long' ? '買入' : '賣出'}${o.orderType === 'limit' ? '限價' : '停損'} ${o.qty.toFixed(4)} @ ${fmtP(o.price)}`, 'info');
      ui.dockTab = 'orders';
    } else if (res.kind === 'closed') {
      toast(`${res.message}｜淨損益 ${fmtSigned(res.trade.pnl)}`, res.trade.pnl >= 0 ? 'ok' : 'info');
      ui.dockTab = 'history';
    } else {
      toast(`成交：${res.position.side === 'long' ? '買入' : '賣出'} ${res.qty.toFixed(4)} @ ${fmtP(res.fillPrice)}`, 'ok');
      ui.dockTab = 'positions';
    }
    const lockEvt = account.checkLimits(ui.lastPrice, curBar ? curBar.time : null, nowStr());
    if (lockEvt) handleEngineEvents([lockEvt]);
    closeDraft();
    persist();
    syncMarkers();
    syncPriceLines();
    renderAll();
  }

  // Drag inline bar price tag vertically to adjust draft price
  let draftDragging = false;
  $('ibPriceTag').addEventListener('pointerdown', e => {
    e.stopPropagation();
    draftDragging = true;
    $('ibPriceTag').setPointerCapture(e.pointerId);
  });
  $('ibPriceTag').addEventListener('pointermove', e => {
    if (!draftDragging || !ui.draft) return;
    const rect = chartWrap.getBoundingClientRect();
    const p = candleSeries.coordinateToPrice(e.clientY - rect.top);
    if (p != null && Number.isFinite(p)) {
      ui.draft.price = snapTick(p, account.config.tickSize);
      renderDraftUI();
    }
  });
  $('ibPriceTag').addEventListener('pointerup', () => { draftDragging = false; });

  $('ibClose').onclick = closeDraft;
  $('ibMore').onclick = () => { if (ui.draft) { ui.draft.moreOpen = !ui.draft.moreOpen; renderDraftUI(); } };
  $('ibQty').oninput = () => { if (ui.draft) { ui.draft.qty = Number($('ibQty').value) || 0; renderDraftUI(); } };
  $('ibSubmit').onclick = submitDraftOrder;

  $('mpBuy').onclick = () => { if (ui.draft) { ui.draft.side = 'long'; renderDraftUI(); } };
  $('mpSell').onclick = () => { if (ui.draft) { ui.draft.side = 'short'; renderDraftUI(); } };
  $('mpLimit').onclick = () => { if (ui.draft) { ui.draft.orderType = 'limit'; renderDraftUI(); } };
  $('mpStop').onclick = () => { if (ui.draft) { ui.draft.orderType = 'stop'; renderDraftUI(); } };
  $('mpPrice').oninput = () => {
    if (ui.draft) {
      const v = Number($('mpPrice').value);
      if (Number.isFinite(v) && v > 0) { ui.draft.price = v; renderDraftUI(); }
    }
  };
  document.querySelectorAll('[data-pct]').forEach(btn => {
    btn.onclick = () => {
      if (!ui.draft) return;
      const pct = Number(btn.dataset.pct) / 100;
      const maxQ = account.getMaxQty(ui.draft.price, ui.draft.side);
      ui.draft.qty = floor4(maxQ * pct);
      $('ibQty').value = ui.draft.qty;
      renderDraftUI();
    };
  });

  // Step 1: Hover chart -> show '+' next to price axis
  chartWrap.addEventListener('pointermove', e => {
    if (ui.bracketDrag || ui.rrDrag || ui.tool !== 'cursor' || ui.draft) {
      $('axisPlus').hidden = true;
      return;
    }
    const rect = chartWrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const psW = getPsWidth();
    if (x < 0 || x > rect.width || y < 14 || y > rect.height - 30) {
      $('axisPlus').hidden = true;
      return;
    }
    const p = candleSeries.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p)) {
      $('axisPlus').hidden = true;
      return;
    }
    ui.hoverPrice = snapTick(p, account.config.tickSize);
    ui.hoverY = y;
    const plus = $('axisPlus');
    plus.style.right = (psW + 4) + 'px';
    plus.style.top = y + 'px';
    plus.title = `在 ${fmtP(ui.hoverPrice)} 下單`;
    plus.hidden = false;
  });

  chartWrap.addEventListener('pointerleave', () => { $('axisPlus').hidden = true; });
  $('axisPlus').addEventListener('pointerdown', e => e.stopPropagation());
  $('axisPlus').onclick = e => {
    e.stopPropagation();
    if (ui.hoverPrice != null) openDraftAt(ui.hoverPrice);
  };

  // ==================== Step 7–10: Entry Tag, Draggable TP/SL Tags ====================
  function syncPositionTags() {
    const pos = account.position;
    const entryEl = $('entryTag');
    const tpEl = $('tpTag');
    const slEl = $('slTag');
    const wrapH = chartWrap.clientHeight;
    const psW = getPsWidth();

    if (!pos) {
      entryEl.hidden = true;
      tpEl.hidden = true;
      slEl.hidden = true;
      return;
    }

    const ey = candleSeries.priceToCoordinate(pos.entryPrice);
    if (ey == null || ey < 8 || ey > wrapH - 28) {
      entryEl.hidden = true;
    } else {
      const unreal = account.getUnrealizedPnl(ui.lastPrice);
      entryEl.className = 'pos-tag entry ' + (pos.side === 'short' ? 'short' : '');
      $('etSideQty').textContent = `${pos.side === 'long' ? '多' : '空'} ${pos.qty.toFixed(4)}`;
      $('etPnl').textContent = fmtSigned(unreal);
      $('etPnl').className = 'et-pnl ' + (unreal >= 0 ? 'up' : 'dn');
      entryEl.style.top = Math.round(ey) + 'px';
      entryEl.style.right = (psW + 10) + 'px';
      entryEl.hidden = false;
    }

    // TP tag
    if (pos.tp != null) {
      const ty = candleSeries.priceToCoordinate(pos.tp);
      if (ty == null || ty < 8 || ty > wrapH - 28) {
        tpEl.hidden = true;
      } else {
        const sign = pos.side === 'long' ? 1 : -1;
        const pts = (pos.tp - pos.entryPrice) * sign;
        const usd = pts * pos.qty;
        $('tpTagText').textContent = `停利 ${fmtP(pos.tp)} (${fmtSigned(usd)} · ${pts >= 0 ? '+' : ''}${pts.toFixed(2)}點)`;
        tpEl.style.top = Math.round(ty) + 'px';
        tpEl.style.right = (psW + 10) + 'px';
        tpEl.hidden = false;
      }
    } else {
      tpEl.hidden = true;
    }

    // SL tag
    if (pos.sl != null) {
      const sy = candleSeries.priceToCoordinate(pos.sl);
      if (sy == null || sy < 8 || sy > wrapH - 28) {
        slEl.hidden = true;
      } else {
        const sign = pos.side === 'long' ? 1 : -1;
        const pts = (pos.sl - pos.entryPrice) * sign;
        const usd = pts * pos.qty;
        $('slTagText').textContent = `停損 ${fmtP(pos.sl)} (${fmtSigned(usd)} · ${pts >= 0 ? '+' : ''}${pts.toFixed(2)}點)`;
        slEl.style.top = Math.round(sy) + 'px';
        slEl.style.right = (psW + 10) + 'px';
        slEl.hidden = false;
      }
    } else {
      slEl.hidden = true;
    }
  }

  function startBracketDrag(kind, e) {
    if (!account.position) return;
    e.stopPropagation();
    e.preventDefault();
    ui.bracketDrag = { kind, price: ui.lastPrice };
    updateBracketDrag(e.clientY);
  }

  function updateBracketDrag(clientY) {
    if (!ui.bracketDrag || !account.position) return;
    const pos = account.position;
    const rect = chartWrap.getBoundingClientRect();
    const y = Math.max(12, Math.min(rect.height - 30, clientY - rect.top));
    const p = candleSeries.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p)) return;
    const snapped = snapTick(p, account.config.tickSize);
    ui.bracketDrag.price = snapped;

    const check = validateBracketPrice(pos.side, ui.bracketDrag.kind, snapped, ui.lastPrice);
    const sign = pos.side === 'long' ? 1 : -1;
    const pts = (snapped - pos.entryPrice) * sign;
    const usd = pts * pos.qty;

    const guide = $('dragGuide');
    guide.style.top = Math.round(y) + 'px';
    guide.style.right = getPsWidth() + 'px';
    guide.className = 'drag-guide ' + (ui.bracketDrag.kind === 'sl' ? 'sl' : '') + (check.ok ? '' : ' bad');
    $('dragGuidePill').textContent = check.ok
      ? `${ui.bracketDrag.kind === 'tp' ? '放開設定停利' : '放開設定停損'} ${fmtP(snapped)} (${fmtSigned(usd)} · ${pts >= 0 ? '+' : ''}${pts.toFixed(2)}點)`
      : check.reason;
    guide.hidden = false;
  }

  function finishBracketDrag() {
    if (!ui.bracketDrag) return;
    const { kind, price } = ui.bracketDrag;
    ui.bracketDrag = null;
    $('dragGuide').hidden = true;
    const res = account.setBracket(kind, price, ui.lastPrice);
    if (!res.ok) {
      toast(res.error, 'err');
    } else {
      toast(`已設定${kind === 'tp' ? '停利' : '停損'} @ ${fmtP(price)}`, 'ok');
      persist();
      syncPriceLines();
      renderAll();
    }
  }

  $('etDragTp').addEventListener('pointerdown', e => startBracketDrag('tp', e));
  $('etDragSl').addEventListener('pointerdown', e => startBracketDrag('sl', e));
  $('tpTag').addEventListener('pointerdown', e => { if (e.target !== $('tpTagCancel')) startBracketDrag('tp', e); });
  $('slTag').addEventListener('pointerdown', e => { if (e.target !== $('slTagCancel')) startBracketDrag('sl', e); });

  $('tpTagCancel').onclick = e => {
    e.stopPropagation();
    account.setBracket('tp', null, ui.lastPrice);
    toast('已取消停利線。', 'info');
    persist(); syncPriceLines(); renderAll();
  };
  $('slTagCancel').onclick = e => {
    e.stopPropagation();
    account.setBracket('sl', null, ui.lastPrice);
    toast('已取消停損線。', 'info');
    persist(); syncPriceLines(); renderAll();
  };
  $('etClose').onclick = e => {
    e.stopPropagation();
    const curBar = ui.bars[ui.bars.length - 1];
    const res = account.closePosition({
      exitPrice: ui.lastPrice,
      reason: '市價平倉',
      barTime: curBar ? curBar.time : null,
      timeStr: nowStr(),
    });
    if (res.ok) {
      toast(`已市價平倉 @ ${fmtP(res.trade.exitPrice)}｜淨損益 ${fmtSigned(res.trade.pnl)}`, res.trade.pnl >= 0 ? 'ok' : 'info');
      const lockEvt = account.checkLimits(ui.lastPrice, curBar ? curBar.time : null, nowStr());
      if (lockEvt) handleEngineEvents([lockEvt]);
      ui.dockTab = 'history';
      persist(); syncMarkers(); syncPriceLines(); renderAll();
    }
  };

  window.addEventListener('pointermove', e => {
    if (ui.bracketDrag) updateBracketDrag(e.clientY);
    if (ui.rrDrag) updateRrDrag(e);
  });
  window.addEventListener('pointerup', () => {
    if (ui.bracketDrag) finishBracketDrag();
    if (ui.rrDrag) ui.rrDrag = null;
  });

  // ==================== Left Rail: Long / Short Risk-Reward Tool ====================
  function setTool(next) {
    ui.tool = next;
    document.querySelectorAll('.rail-btn[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === next));
    chartWrap.style.cursor = next === 'cursor' ? 'default' : 'crosshair';
    if (next !== 'cursor') closeDraft();
  }

  document.querySelectorAll('.rail-btn[data-tool]').forEach(btn => {
    btn.onclick = () => setTool(btn.dataset.tool);
  });

  $('btnToggleVwap').onclick = () => {
    ui.showVwap = !ui.showVwap;
    vwapSeries.applyOptions({ visible: ui.showVwap });
    $('btnToggleVwap').classList.toggle('on', ui.showVwap);
  };
  $('btnToggleVwap').classList.add('on');

  // Click chart while Long/Short tool is selected -> place Risk/Reward box
  chartWrap.addEventListener('pointerdown', e => {
    if (ui.tool !== 'long' && ui.tool !== 'short') return;
    const rect = chartWrap.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x > rect.width - getPsWidth() || y < 10 || y > rect.height - 30) return;

    const p = candleSeries.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p)) return;
    const entry = snapTick(p, account.config.tickSize);
    const pTop = candleSeries.coordinateToPrice(20) || (entry + 40);
    const pBot = candleSeries.coordinateToPrice(rect.height - 40) || (entry - 40);
    const span = Math.max(snapTick(Math.abs(pTop - pBot) * 0.14, 0.25), 5);
    const isLong = ui.tool === 'long';
    const sl = snapTick(isLong ? entry - span : entry + span, 0.25);
    const tp = snapTick(isLong ? entry + span * 2 : entry - span * 2, 0.25);

    const tStart = chart.timeScale().coordinateToTime(x) || ui.bars[ui.bars.length - 1].time;
    ui.rrBox = { side: ui.tool, t1: tStart, widthPx: 200, entry, sl, tp };
    setTool('cursor');
    renderRrTool(true);
  });

  function calcCurrentRr() {
    if (!ui.rrBox) return null;
    return calcRiskSizing({
      side: ui.rrBox.side,
      entry: ui.rrBox.entry,
      sl: ui.rrBox.sl,
      tp: ui.rrBox.tp,
      equity: account.getEquity(ui.lastPrice),
      riskValue: account.config.riskValue,
      riskUnit: account.config.riskUnit,
      maxLeverage: account.config.maxLeverage,
      feePerUnit: account.config.feePerUnit,
    });
  }

  function renderRrTool(syncInputs = false) {
    const box = ui.rrBox;
    const overlay = $('rrOverlay');
    const card = $('rrCard');
    if (!box) {
      overlay.hidden = true;
      card.hidden = true;
      return;
    }

    card.hidden = false;
    const isLong = box.side === 'long';
    $('rrCardTitle').textContent = isLong ? '多單風險規劃工具' : '空單風險規劃工具';
    $('rrMktBtn').className = 'act-btn mkt' + (isLong ? '' : ' short');
    $('rrUnitPct').classList.toggle('on', account.config.riskUnit === 'pct');
    $('rrUnitUsd').classList.toggle('on', account.config.riskUnit === 'usd');
    if (syncInputs || document.activeElement !== $('rrRiskVal')) $('rrRiskVal').value = account.config.riskValue;
    if (syncInputs || document.activeElement !== $('rrEntryInp')) $('rrEntryInp').value = box.entry;
    if (syncInputs || document.activeElement !== $('rrSlInp')) $('rrSlInp').value = box.sl;
    if (syncInputs || document.activeElement !== $('rrTpInp')) $('rrTpInp').value = box.tp;

    const s = calcCurrentRr();
    $('rrSlPts').textContent = s.slPts > 0 ? s.slPts.toFixed(2) + ' 點' : '無效';
    $('rrTpPts').textContent = s.tpPts > 0 ? s.tpPts.toFixed(2) + ' 點' : '無效';
    $('rrRatio').textContent = s.rr > 0 ? '1 : ' + s.rr.toFixed(2) : '—';
    $('rrQty').textContent = s.qty.toFixed(4);
    $('rrEstLoss').textContent = s.valid ? '-' + fmtUsd(s.estLoss) : '—';
    $('rrEstProfit').textContent = s.valid ? '+' + fmtUsd(s.estProfit) : '—';
    $('rrCapWarn').hidden = !s.cappedByLeverage;
    $('rrMktBtn').disabled = !s.valid || account.status !== 'active';
    $('rrOrdBtn').disabled = !s.valid || account.status !== 'active';

    // Position the visual green/red overlay on chart
    const yE = candleSeries.priceToCoordinate(box.entry);
    const yTp = candleSeries.priceToCoordinate(box.tp);
    const ySl = candleSeries.priceToCoordinate(box.sl);
    if (yE == null || yTp == null || ySl == null) {
      overlay.hidden = true;
      return;
    }

    const psW = getPsWidth();
    const maxRight = chartWrap.clientWidth - psW - 4;
    let x1 = chart.timeScale().timeToCoordinate(box.t1);
    if (x1 == null) x1 = Math.max(40, maxRight - box.widthPx - 30);
    const leftX = Math.max(6, Math.min(maxRight - 80, x1));
    const width = Math.max(90, Math.min(maxRight - leftX, box.widthPx));
    const topY = Math.min(yE, yTp, ySl);
    const botY = Math.max(yE, yTp, ySl);

    overlay.className = 'rr-overlay ' + (isLong ? 'long' : 'short');
    overlay.style.left = Math.round(leftX) + 'px';
    overlay.style.top = Math.round(topY) + 'px';
    overlay.style.width = Math.round(width) + 'px';
    overlay.style.height = Math.max(10, Math.round(botY - topY)) + 'px';
    overlay.hidden = false;

    const tpZone = $('rrTpZone');
    const slZone = $('rrSlZone');
    const tpTop = Math.min(yE, yTp) - topY;
    const tpH = Math.max(4, Math.abs(yTp - yE));
    const slTop = Math.min(yE, ySl) - topY;
    const slH = Math.max(4, Math.abs(ySl - yE));

    tpZone.style.top = Math.round(tpTop) + 'px';
    tpZone.style.height = Math.round(tpH) + 'px';
    slZone.style.top = Math.round(slTop) + 'px';
    slZone.style.height = Math.round(slH) + 'px';
    $('rrEntryLine').style.top = Math.round(yE - topY) + 'px';

    $('rrTpLabel').textContent = `停利 ${fmtP(box.tp)} (+${s.tpPts.toFixed(2)}點 / +${fmtUsd(s.estProfit)})`;
    $('rrSlLabel').textContent = `停損 ${fmtP(box.sl)} (-${s.slPts.toFixed(2)}點 / -${fmtUsd(s.estLoss)})`;
    $('rrEntryLabel').textContent = `${isLong ? '多' : '空'} ${s.qty.toFixed(4)} · R:R 1:${s.rr.toFixed(2)}`;
  }

  // Drag handlers for TP edge, SL edge, Entry line, body, and right width edge
  $('rrOverlay').addEventListener('pointerdown', e => {
    if (!ui.rrBox) return;
    e.stopPropagation();
    const handle = e.target.dataset.rrdrag || 'body';
    ui.rrDrag = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      origEntry: ui.rrBox.entry,
      origSl: ui.rrBox.sl,
      origTp: ui.rrBox.tp,
      origWidth: ui.rrBox.widthPx,
    };
  });

  function updateRrDrag(e) {
    const d = ui.rrDrag;
    const b = ui.rrBox;
    if (!d || !b) return;
    const rect = chartWrap.getBoundingClientRect();
    const y = Math.max(12, Math.min(rect.height - 30, e.clientY - rect.top));
    const p = candleSeries.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p)) return;
    const snapped = snapTick(p, account.config.tickSize);
    const isLong = b.side === 'long';
    const minGap = 0.25;

    if (d.handle === 'tp') {
      b.tp = isLong ? Math.max(b.entry + minGap, snapped) : Math.min(b.entry - minGap, snapped);
    } else if (d.handle === 'sl') {
      b.sl = isLong ? Math.min(b.entry - minGap, snapped) : Math.max(b.entry + minGap, snapped);
    } else if (d.handle === 'entry') {
      b.entry = isLong
        ? Math.max(b.sl + minGap, Math.min(b.tp - minGap, snapped))
        : Math.max(b.tp + minGap, Math.min(b.sl - minGap, snapped));
    } else if (d.handle === 'width') {
      b.widthPx = Math.max(100, d.origWidth + (e.clientX - d.startX));
    } else {
      const startP = candleSeries.coordinateToPrice(d.startY - rect.top);
      if (startP != null) {
        const dp = snapTick(p - startP, account.config.tickSize);
        b.entry = roundP(d.origEntry + dp);
        b.sl = roundP(d.origSl + dp);
        b.tp = roundP(d.origTp + dp);
      }
    }
    renderRrTool(true);
  }

  $('rrCloseBtn').onclick = () => { ui.rrBox = null; renderRrTool(); };
  $('rrUnitPct').onclick = () => { account.config.riskUnit = 'pct'; persist(); renderRrTool(true); };
  $('rrUnitUsd').onclick = () => { account.config.riskUnit = 'usd'; persist(); renderRrTool(true); };
  $('rrRiskVal').oninput = () => {
    const v = Number($('rrRiskVal').value);
    if (Number.isFinite(v) && v > 0) { account.config.riskValue = v; persist(); renderRrTool(false); }
  };
  $('rrEntryInp').oninput = () => { const v = Number($('rrEntryInp').value); if (ui.rrBox && v > 0) { ui.rrBox.entry = v; renderRrTool(false); } };
  $('rrSlInp').oninput = () => { const v = Number($('rrSlInp').value); if (ui.rrBox && v > 0) { ui.rrBox.sl = v; renderRrTool(false); } };
  $('rrTpInp').oninput = () => { const v = Number($('rrTpInp').value); if (ui.rrBox && v > 0) { ui.rrBox.tp = v; renderRrTool(false); } };

  function executeRrOrder(isMarket) {
    if (!ui.rrBox) return;
    const b = ui.rrBox;
    const curBar = ui.bars[ui.bars.length - 1];
    const effectiveEntry = isMarket ? ui.lastPrice : b.entry;
    const s = calcRiskSizing({
      side: b.side,
      entry: effectiveEntry,
      sl: b.sl,
      tp: b.tp,
      equity: account.getEquity(ui.lastPrice),
      riskValue: account.config.riskValue,
      riskUnit: account.config.riskUnit,
      maxLeverage: account.config.maxLeverage,
      feePerUnit: account.config.feePerUnit,
    });
    if (!s.valid) {
      toast('停損或停利價位不合法（多單需 停損 < 進場 < 停利；空單相反），請先調整。', 'err');
      return;
    }

    let orderType = 'market';
    if (!isMarket) {
      orderType = (b.side === 'long')
        ? (b.entry < ui.lastPrice ? 'limit' : 'stop')
        : (b.entry > ui.lastPrice ? 'limit' : 'stop');
    }

    const res = account.placeOrder({
      side: b.side,
      orderType,
      qty: s.qty,
      price: effectiveEntry,
      marketPrice: ui.lastPrice,
      barTime: curBar ? curBar.time : null,
      timeStr: nowStr(),
      sl: b.sl,
      tp: b.tp,
    });
    if (!res.ok) {
      toast(res.error, 'err');
      return;
    }
    if (res.kind === 'order') {
      toast(`已建立附帶停利／停損掛單：${b.side === 'long' ? '買入' : '賣出'} ${s.qty.toFixed(4)} @ ${fmtP(b.entry)}`, 'ok');
      ui.dockTab = 'orders';
    } else if (res.kind === 'filled') {
      toast(`市價進場成交：${b.side === 'long' ? '買入' : '賣出'} ${s.qty.toFixed(4)} @ ${fmtP(res.fillPrice)}（已自動帶停利／停損）`, 'ok');
      ui.dockTab = 'positions';
    } else if (res.kind === 'closed') {
      toast(`${res.message}｜淨損益 ${fmtSigned(res.trade.pnl)}`, res.trade.pnl >= 0 ? 'ok' : 'info');
      ui.dockTab = 'history';
    }
    ui.rrBox = null;
    const lockEvt = account.checkLimits(ui.lastPrice, curBar ? curBar.time : null, nowStr());
    if (lockEvt) handleEngineEvents([lockEvt]);
    persist();
    syncMarkers();
    syncPriceLines();
    renderRrTool();
    renderAll();
  }

  $('rrMktBtn').onclick = () => executeRrOrder(true);
  $('rrOrdBtn').onclick = () => executeRrOrder(false);

  // ==================== Rendering Account, Dock & Overlays ====================
  function updateOhlc(b) {
    if (!b) return;
    $('ohlcReadout').innerHTML =
      `<span>開<b>${fmtP(b.open)}</b></span>` +
      `<span>高<b>${fmtP(b.high)}</b></span>` +
      `<span>低<b>${fmtP(b.low)}</b></span>` +
      `<span>收<b>${fmtP(b.close)}</b></span>` +
      `<span>量<b>${Math.round(b.volume || 0)}</b></span>`;
  }

  function renderAccount() {
    const unreal = account.getUnrealizedPnl(ui.lastPrice);
    const eq = account.getEquity(ui.lastPrice);
    const remDD = account.getRemainingDrawdown(ui.lastPrice);
    const prog = account.getProfitProgress(ui.lastPrice);

    const chg = ui.lastPrice - ui.sessionOpen;
    const chgPct = ui.sessionOpen ? (chg / ui.sessionOpen) * 100 : 0;
    $('topPrice').textContent = fmtP(ui.lastPrice);
    $('topChg').textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)} (${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%)`;
    $('topChg').className = 'live-chg ' + (chg >= 0 ? 'up' : 'dn');

    $('kEquity').textContent = fmtUsd(eq);
    $('kEquity').className = eq >= account.config.initialBalance ? 'up' : 'dn';
    $('kBalance').textContent = fmtUsd(account.balance);
    $('kUnreal').textContent = fmtSigned(unreal);
    $('kUnreal').className = unreal > 0 ? 'up' : unreal < 0 ? 'dn' : '';
    $('kDrawdown').textContent = fmtUsd(remDD);
    $('kDrawdown').className = remDD <= account.config.maxDrawdown * 0.25 ? 'dn' : 'up';

    const ddPct = account.config.maxDrawdown > 0 ? Math.max(0, Math.min(100, (remDD / account.config.maxDrawdown) * 100)) : 0;
    const ddFill = $('ddFill');
    ddFill.style.width = ddPct.toFixed(1) + '%';
    ddFill.style.background = ddPct <= 25 ? '#fb7185' : ddPct <= 55 ? '#f59e0b' : '#34d399';

    $('kTargetGoal').textContent = fmtUsd(prog.target);
    $('kTargetRemain').textContent = prog.remain <= 0 ? '已達標！' : `剩餘 ${fmtUsd(prog.remain)}`;
    $('ptFill').style.width = prog.pct.toFixed(1) + '%';

    const stEl = $('acctStatus');
    const lockEl = $('lockBanner');
    if (account.status === 'active') {
      stEl.textContent = '交易中';
      stEl.className = 'pill ok';
      lockEl.hidden = true;
    } else if (account.status === 'passed') {
      stEl.textContent = '已達標通關';
      stEl.className = 'pill passed';
      lockEl.className = 'lock-banner passed';
      lockEl.textContent = account.lockReason || '已達成獲利目標，停止交易。';
      lockEl.hidden = false;
    } else {
      stEl.textContent = '達最大回撤';
      stEl.className = 'pill blown';
      lockEl.className = 'lock-banner blown';
      lockEl.textContent = account.lockReason || '已達最大回撤上限，停止交易。';
      lockEl.hidden = false;
    }
  }

  function renderDock() {
    $('cntPos').textContent = account.position ? 1 : 0;
    $('cntOrd').textContent = account.orders.length;
    $('cntHist').textContent = account.history.length;
    $('btnClearOrders').hidden = account.orders.length === 0;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === ui.dockTab));

    const body = $('dockBody');
    if (ui.dockTab === 'positions') {
      const p = account.position;
      if (!p) {
        body.innerHTML = '<div class="empty">目前沒有持倉。滑鼠移到圖表右側點「+」下單，或點左側「多單 / 空單」工具規劃進場。</div>';
        return;
      }
      const sign = p.side === 'long' ? 1 : -1;
      const pts = (ui.lastPrice - p.entryPrice) * sign;
      const unreal = account.getUnrealizedPnl(ui.lastPrice);
      const cls = unreal >= 0 ? 'up' : 'dn';
      body.innerHTML = `<table>
        <thead><tr><th>淨部位</th><th>數量</th><th>均價</th><th>市價</th><th>停利 (TP)</th><th>停損 (SL)</th><th>點數</th><th>未平倉損益</th><th>操作</th></tr></thead>
        <tbody><tr>
          <td><span class="sbadge ${p.side}">${p.side === 'long' ? '買入多單' : '賣出空單'}</span></td>
          <td>${p.qty.toFixed(4)}</td>
          <td>${fmtP(p.entryPrice)}</td>
          <td>${fmtP(ui.lastPrice)}</td>
          <td class="up">${p.tp != null ? fmtP(p.tp) : '—'}</td>
          <td class="dn">${p.sl != null ? fmtP(p.sl) : '—'}</td>
          <td class="${cls}">${pts >= 0 ? '+' : ''}${pts.toFixed(2)}</td>
          <td class="${cls}"><b>${fmtSigned(unreal)}</b></td>
          <td><button type="button" id="dockClosePos" class="mini-btn" style="border-color:#7c2a38;color:#ffb3be">市價平倉</button></td>
        </tr></tbody>
      </table>`;
      $('dockClosePos').onclick = () => $('etClose').click();
      return;
    }

    if (ui.dockTab === 'orders') {
      if (!account.orders.length) {
        body.innerHTML = '<div class="empty">目前沒有掛單。</div>';
        return;
      }
      body.innerHTML = `<table>
        <thead><tr><th>委託類型</th><th>數量</th><th>委託價</th><th>預設停利</th><th>預設停損</th><th>時間</th><th>操作</th></tr></thead>
        <tbody>${account.orders.map(o => `<tr>
          <td><span class="sbadge ${o.side}">${o.side === 'long' ? '買入' : '賣出'}${o.orderType === 'limit' ? '限價' : '停損'}</span></td>
          <td>${o.qty.toFixed(4)}</td>
          <td><b>${fmtP(o.price)}</b></td>
          <td class="up">${o.tp != null ? fmtP(o.tp) : '—'}</td>
          <td class="dn">${o.sl != null ? fmtP(o.sl) : '—'}</td>
          <td>${o.createdTime || '—'}</td>
          <td><button type="button" class="mini-btn" data-cancel-ord="${o.id}">撤單</button></td>
        </tr>`).join('')}</tbody>
      </table>`;
      body.querySelectorAll('[data-cancel-ord]').forEach(btn => {
        btn.onclick = () => {
          account.cancelOrder(Number(btn.dataset.cancelOrd));
          toast('已撤銷掛單。', 'info');
          persist(); syncPriceLines(); renderAll();
        };
      });
      return;
    }

    if (!account.history.length) {
      body.innerHTML = '<div class="empty">尚無歷史成交紀錄。</div>';
      return;
    }
    body.innerHTML = `<table>
      <thead><tr><th>方向</th><th>數量</th><th>進場價</th><th>出場價</th><th>點數</th><th>手續費</th><th>淨損益</th><th>原因</th><th>平倉時間</th></tr></thead>
      <tbody>${account.history.map(h => {
        const cls = h.pnl >= 0 ? 'up' : 'dn';
        return `<tr>
          <td><span class="sbadge ${h.side}">${h.side === 'long' ? '多單' : '空單'}</span></td>
          <td>${h.qty.toFixed(4)}</td>
          <td>${fmtP(h.entryPrice)}</td>
          <td>${fmtP(h.exitPrice)}</td>
          <td class="${cls}">${h.pts >= 0 ? '+' : ''}${h.pts.toFixed(2)}</td>
          <td>${fmtUsd(h.fee)}</td>
          <td class="${cls}"><b>${fmtSigned(h.pnl)}</b></td>
          <td>${h.reason}</td>
          <td>${h.exitTime || '—'}</td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  }

  function syncChartOverlays() {
    if (ui.draft) renderDraftUI();
    syncPositionTags();
    if (ui.rrBox) renderRrTool(false);
  }

  function renderAll() {
    renderAccount();
    renderDock();
    syncChartOverlays();
  }

  // Keep tags locked to chart coordinates during pan / zoom / resize
  chart.timeScale().subscribeVisibleLogicalRangeChange(syncChartOverlays);
  new ResizeObserver(() => {
    chart.applyOptions({ width: chartWrap.clientWidth, height: chartWrap.clientHeight });
    syncChartOverlays();
  }).observe(chartWrap);
  // Subtle RAF sync while chart price axis auto-scales or user drags Y-axis
  (function rafSync() {
    syncChartOverlays();
    requestAnimationFrame(rafSync);
  })();

  chart.subscribeCrosshairMove(param => {
    if (!param || !param.time) {
      if (ui.bars.length) updateOhlc(ui.bars[ui.bars.length - 1]);
      return;
    }
    const bar = param.seriesData.get(candleSeries);
    const vol = param.seriesData.get(volumeSeries);
    if (bar) updateOhlc({ ...bar, volume: vol ? vol.value : 0 });
  });

  // ==================== Controls & Settings Bindings ====================
  function hydrateCfgInputs() {
    const c = account.config;
    $('cfgInit').value = c.initialBalance;
    $('cfgRisk').value = c.riskValue;
    $('cfgLev').value = c.maxLeverage;
    $('cfgMaxDD').value = c.maxDrawdown;
    $('cfgTarget').value = c.profitTarget;
    $('cfgDDMode').value = c.drawdownMode;
    $('cfgFee').value = c.feePerUnit;
    $('cfgSlip').value = c.slippagePts;
  }

  $('btnSaveCfg').onclick = () => {
    account.updateConfig({
      initialBalance: Math.max(10, Number($('cfgInit').value) || 1000),
      riskValue: Math.max(0.01, Number($('cfgRisk').value) || 1),
      maxLeverage: Math.max(1, Number($('cfgLev').value) || 50),
      maxDrawdown: Math.max(1, Number($('cfgMaxDD').value) || 60),
      profitTarget: Math.max(1, Number($('cfgTarget').value) || 200),
      drawdownMode: $('cfgDDMode').value === 'initial' ? 'initial' : 'peak',
      feePerUnit: Math.max(0, Number($('cfgFee').value) || 0),
      slippagePts: Math.max(0, Number($('cfgSlip').value) || 0),
    });
    const lockEvt = account.checkLimits(ui.lastPrice, ui.bars[ui.bars.length - 1]?.time, nowStr());
    if (lockEvt) handleEngineEvents([lockEvt]);
    persist();
    syncMarkers();
    syncPriceLines();
    renderAll();
    toast('規則與帳戶設定已套用並保存。', 'ok');
  };

  $('btnReset').onclick = () => {
    account.reset(account.config.initialBalance);
    closeDraft();
    ui.rrBox = null;
    persist();
    syncMarkers();
    syncPriceLines();
    renderRrTool();
    renderAll();
    toast(`帳戶已重置：資金 ${fmtUsd(account.balance)}，所有紀錄已清空。`, 'ok');
  };

  $('btnPause').onclick = () => {
    ui.paused = !ui.paused;
    $('btnPause').textContent = ui.paused ? '繼續' : '暫停';
  };

  document.querySelectorAll('.spd').forEach(btn => {
    btn.onclick = () => {
      ui.speed = Number(btn.dataset.spd);
      document.querySelectorAll('.spd').forEach(b => b.classList.toggle('on', b === btn));
      restartLoop();
    };
  });

  $('btnStep').onclick = () => { if (ui.mode === 'csv') stepCsvBar(); };
  $('btnRandom').onclick = () => { initRandomFeed(); restartLoop(); toast('已切回 28,057 隨機行情。', 'info'); };

  $('csvInput').onchange = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const txt = await file.text();
      const allBars = parseCsvBars(txt);
      const initCount = Math.min(80, Math.max(10, Math.floor(allBars.length * 0.25)));
      ui.mode = 'csv';
      ui.csvName = file.name;
      ui.csvTotal = allBars.length - initCount;
      ui.csvQueue = allBars.slice(initCount);
      $('feedModeTag').textContent = 'CSV 重播';
      $('btnStep').hidden = false;
      $('btnRandom').hidden = false;
      $('replayInfo').textContent = `CSV 重播 (${file.name}) · 剩餘 ${ui.csvQueue.length} / ${ui.csvTotal} 根`;
      loadChartData(allBars.slice(0, initCount));
      restartLoop();
      toast(`已載入 ${file.name}（共 ${allBars.length} 根，開始重播剩餘 ${ui.csvQueue.length} 根）。`, 'ok');
    } catch (err) {
      toast(err.message || 'CSV 解析失敗。', 'err');
    }
  };

  $('btnFit').onclick = () => {
    const n = ui.bars.length;
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 90), to: n + 12 });
    chart.priceScale('right').applyOptions({ autoScale: true });
  };

  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => { ui.dockTab = btn.dataset.tab; renderDock(); };
  });

  $('btnClearOrders').onclick = () => {
    account.orders = [];
    toast('已撤銷全部掛單。', 'info');
    persist(); syncPriceLines(); renderAll();
  };

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeDraft();
      setTool('cursor');
    }
  });

  // ==================== Boot ====================
  hydrateCfgInputs();
  initRandomFeed();
  restartLoop();
})();
