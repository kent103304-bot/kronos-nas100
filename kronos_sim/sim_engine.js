/* Kronos PropSim Core Trading Engine (Dual Browser + Node.js module)
 * Pure deterministic accounting, single-net-position (opposite closes only, no auto-reverse),
 * risk-based sizing (floor to 4 decimals, capped by leverage), immediate marketable limit fill,
 * gap-through-SL fill, same-bar SL-before-TP, drawdown & profit-target auto-lock.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SimEngine = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULT_CONFIG = {
    initialBalance: 1000,
    riskValue: 1,          // 1 (%) or dollar amount depending on riskUnit
    riskUnit: 'pct',       // 'pct' | 'usd'
    maxLeverage: 50,
    maxDrawdown: 60,
    drawdownMode: 'peak',  // 'peak' (最高淨值) | 'initial' (初始資金)
    profitTarget: 200,
    feePerUnit: 0,         // USD per unit per side
    slippagePts: 0,        // points (1 unit = $1/pt)
    tickSize: 0.25,
  };

  function floor4(v) {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return Math.floor(v * 10000 + 1e-9) / 10000;
  }

  function roundP(v) {
    return Math.round(Number(v) * 10000) / 10000;
  }

  function snapTick(v, tick = 0.25) {
    if (!tick || tick <= 0) return roundP(v);
    return Math.round(v / tick) * tick;
  }

  /**
   * Calculate position sizing for the Long / Short planning tool.
   * qty = floor4(riskUsd / stopPts), capped by leverage limit floor4((equity * maxLeverage) / entry).
   */
  function calcRiskSizing({
    side,
    entry,
    sl,
    tp,
    equity,
    riskValue,
    riskUnit = 'pct',
    maxLeverage = 50,
    feePerUnit = 0,
  }) {
    const isLong = side === 'long';
    const e = Number(entry);
    const s = Number(sl);
    const t = Number(tp);
    const eq = Math.max(0, Number(equity));

    const slPts = isLong ? (e - s) : (s - e);
    const tpPts = isLong ? (t - e) : (e - t);
    const riskUsdTarget = riskUnit === 'usd'
      ? Math.max(0, Number(riskValue))
      : eq * (Math.max(0, Number(riskValue)) / 100);

    const maxQtyByLev = e > 0 ? floor4((eq * maxLeverage) / e) : 0;
    const rawQty = slPts > 0 ? floor4(riskUsdTarget / slPts) : 0;
    const cappedByLeverage = rawQty > maxQtyByLev;
    const qty = Math.min(rawQty, maxQtyByLev);
    const rr = (slPts > 0 && tpPts > 0) ? tpPts / slPts : 0;
    const roundTripFee = qty * Math.max(0, Number(feePerUnit) || 0) * 2;
    const estLoss = slPts > 0 ? (qty * slPts + roundTripFee) : 0;
    const estProfit = tpPts > 0 ? (qty * tpPts - roundTripFee) : 0;

    return {
      valid: slPts > 0 && tpPts > 0 && qty >= 0.0001,
      slPts,
      tpPts,
      rr,
      riskUsdTarget,
      rawQty,
      maxQtyByLev,
      cappedByLeverage,
      qty,
      notional: qty * e,
      estLoss,
      estProfit,
    };
  }

  /**
   * Check whether a Limit or Stop order is immediately marketable at the current market price.
   */
  function classifyOrderCondition(side, orderType, orderPrice, marketPrice) {
    const p = Number(orderPrice);
    const m = Number(marketPrice);
    if (orderType === 'limit') {
      if (side === 'long' && p >= m) {
        return { immediate: true, message: '高於市價，會立刻成交' };
      }
      if (side === 'short' && p <= m) {
        return { immediate: true, message: '低於市價，會立刻成交' };
      }
      return { immediate: false, message: '' };
    }
    if (orderType === 'stop') {
      if (side === 'long' && p <= m) {
        return { immediate: true, message: '低於市價，會立刻成交' };
      }
      if (side === 'short' && p >= m) {
        return { immediate: true, message: '高於市價，會立刻成交' };
      }
      return { immediate: false, message: '' };
    }
    return { immediate: true, message: '市價單立刻成交' };
  }

  /**
   * Validate TP / SL price against current market price for an active position.
   */
  function validateBracketPrice(side, kind, targetPrice, marketPrice) {
    const p = Number(targetPrice);
    const m = Number(marketPrice);
    if (!Number.isFinite(p) || p <= 0) {
      return { ok: false, reason: '價格無效，必須大於 0。' };
    }
    if (side === 'long') {
      if (kind === 'tp' && p <= m) {
        return { ok: false, reason: `拒絕設定：多單的停利價（${p}）不可設在目前市價（${m}）下方或相同位置。` };
      }
      if (kind === 'sl' && p >= m) {
        return { ok: false, reason: `拒絕設定：多單的停損價（${p}）必須低於目前市價（${m}）。` };
      }
    } else {
      if (kind === 'tp' && p >= m) {
        return { ok: false, reason: `拒絕設定：空單的停利價（${p}）不可設在目前市價（${m}）上方或相同位置。` };
      }
      if (kind === 'sl' && p <= m) {
        return { ok: false, reason: `拒絕設定：空單的停損價（${p}）必須高於目前市價（${m}）。` };
      }
    }
    return { ok: true, reason: '' };
  }

  class TradingAccount {
    constructor(savedState = null) {
      this.config = { ...DEFAULT_CONFIG };
      this.reset(DEFAULT_CONFIG.initialBalance);
      if (savedState) this.loadSnapshot(savedState);
    }

    reset(initialBalance = this.config.initialBalance) {
      this.config.initialBalance = Math.max(10, Number(initialBalance) || 1000);
      this.balance = this.config.initialBalance;
      this.peakEquity = this.config.initialBalance;
      this.status = 'active'; // 'active' | 'blown' | 'passed'
      this.lockReason = '';
      this.position = null;   // single net position: { id, side, qty, entryPrice, sl, tp, openFee, openTime, openBarTime }
      this.orders = [];       // pending orders: [{ id, side, orderType, qty, price, sl, tp, createdTime }]
      this.history = [];      // closed trades
      this.markers = [];      // chart markers: [{ time, side, text, price }]
      this.nextId = 1;
    }

    loadSnapshot(snap) {
      if (!snap || typeof snap !== 'object') return;
      if (snap.config) this.config = { ...DEFAULT_CONFIG, ...snap.config };
      if (Number.isFinite(snap.balance)) this.balance = snap.balance;
      if (Number.isFinite(snap.peakEquity)) this.peakEquity = snap.peakEquity;
      if (['active', 'blown', 'passed'].includes(snap.status)) this.status = snap.status;
      this.lockReason = String(snap.lockReason || '');
      this.position = snap.position ? { ...snap.position } : null;
      this.orders = Array.isArray(snap.orders) ? snap.orders.map(o => ({ ...o })) : [];
      this.history = Array.isArray(snap.history) ? snap.history.map(h => ({ ...h })) : [];
      this.markers = Array.isArray(snap.markers) ? snap.markers.map(m => ({ ...m })) : [];
      this.nextId = Number(snap.nextId) || (this.history.length + this.orders.length + 10);
    }

    toSnapshot() {
      return {
        config: { ...this.config },
        balance: this.balance,
        peakEquity: this.peakEquity,
        status: this.status,
        lockReason: this.lockReason,
        position: this.position ? { ...this.position } : null,
        orders: this.orders.map(o => ({ ...o })),
        history: this.history.slice(0, 300),
        markers: this.markers.slice(-200),
        nextId: this.nextId,
      };
    }

    updateConfig(partial) {
      const prevInit = this.config.initialBalance;
      this.config = { ...this.config, ...partial };
      if (partial.initialBalance != null && Number(partial.initialBalance) !== prevInit) {
        this.reset(Number(partial.initialBalance));
      }
    }

    getUnrealizedPnl(marketPrice) {
      if (!this.position) return 0;
      const sign = this.position.side === 'long' ? 1 : -1;
      return (marketPrice - this.position.entryPrice) * this.position.qty * sign;
    }

    getEquity(marketPrice) {
      return this.balance + this.getUnrealizedPnl(marketPrice);
    }

    getRemainingDrawdown(marketPrice) {
      const eq = this.getEquity(marketPrice);
      const ref = this.config.drawdownMode === 'initial'
        ? this.config.initialBalance
        : Math.max(this.peakEquity, this.config.initialBalance);
      const used = Math.max(0, ref - eq);
      return Math.max(0, this.config.maxDrawdown - used);
    }

    getProfitProgress(marketPrice) {
      const eq = this.getEquity(marketPrice);
      const profit = eq - this.config.initialBalance;
      const target = Math.max(0.01, this.config.profitTarget);
      const remain = Math.max(0, target - profit);
      const pct = Math.max(0, Math.min(100, (profit / target) * 100));
      return { profit, target, remain, pct };
    }

    getMaxQty(price, sideForOrder = null) {
      const p = Math.max(0.01, Number(price));
      const eq = Math.max(0, this.getEquity(p));
      const maxTotalNotional = eq * this.config.maxLeverage;
      let currentNotional = 0;
      if (this.position) {
        // Opposite side reduces/closes position rather than adding exposure
        if (sideForOrder && sideForOrder !== this.position.side) {
          return this.position.qty;
        }
        currentNotional = this.position.qty * p;
      }
      return floor4(Math.max(0, maxTotalNotional - currentNotional) / p);
    }

    _applySlippage(side, price, isEntry) {
      const slip = Math.max(0, Number(this.config.slippagePts) || 0);
      if (slip === 0) return roundP(price);
      const isBuy = (side === 'long' && isEntry) || (side === 'short' && !isEntry);
      return roundP(isBuy ? price + slip : price - slip);
    }

    _recordMarker(barTime, side, text, price) {
      if (barTime == null) return;
      this.markers.push({ time: barTime, side, text, price: roundP(price) });
      if (this.markers.length > 200) this.markers.shift();
    }

    /**
     * Place Market, Limit, or Stop order.
     * Enforces: single net position; opposite order only closes (capped at current qty, no auto-reverse);
     * marketable limit/stop fills immediately at current marketPrice.
     */
    placeOrder({
      side,
      orderType = 'limit',
      qty,
      price,
      marketPrice,
      barTime = null,
      timeStr = '',
      sl = null,
      tp = null,
    }) {
      if (this.status !== 'active') {
        return {
          ok: false,
          error: this.status === 'passed'
            ? '已達成獲利目標並通關，帳戶已鎖定。請重置帳戶再開始新局。'
            : '虧損已達最大回撤，帳戶已停止交易。請重置帳戶再開始新局。',
        };
      }
      if (side !== 'long' && side !== 'short') {
        return { ok: false, error: '無效的買賣方向。' };
      }
      const q = floor4(Number(qty));
      if (q < 0.0001) {
        return { ok: false, error: '下單數量必須至少為 0.0001 單位。' };
      }
      const mkt = Number(marketPrice);
      const ordP = orderType === 'market' ? mkt : roundP(Number(price));
      if (!Number.isFinite(ordP) || ordP <= 0) {
        return { ok: false, error: '委託價格無效。' };
      }

      // Check immediate execution condition
      const cond = orderType === 'market'
        ? { immediate: true, message: '' }
        : classifyOrderCondition(side, orderType, ordP, mkt);

      if (cond.immediate) {
        const fill = this._applySlippage(side, mkt, true);
        return this._executeFill({
          side,
          qty: q,
          fillPrice: fill,
          barTime,
          timeStr,
          sl,
          tp,
          source: orderType === 'market' ? '市價單' : `${orderType === 'limit' ? '限價轉市價' : '停損轉市價'}`,
        });
      }

      // Validate pending order leverage (if not strictly reducing existing opposite position)
      const isOpposite = this.position && this.position.side !== side;
      if (!isOpposite) {
        const maxQ = this.getMaxQty(ordP, side);
        if (q > maxQ + 1e-9) {
          return { ok: false, error: `數量 ${q.toFixed(4)} 超過 ${this.config.maxLeverage} 倍槓桿上限（最多 ${maxQ.toFixed(4)}）。` };
        }
      }

      // Validate optional attached SL/TP relative to order trigger price
      if (sl != null) {
        const vSl = validateBracketPrice(side, 'sl', sl, ordP);
        if (!vSl.ok) return { ok: false, error: vSl.reason };
      }
      if (tp != null) {
        const vTp = validateBracketPrice(side, 'tp', tp, ordP);
        if (!vTp.ok) return { ok: false, error: vTp.reason };
      }

      const order = {
        id: this.nextId++,
        side,
        orderType,
        qty: q,
        price: ordP,
        sl: sl != null ? roundP(sl) : null,
        tp: tp != null ? roundP(tp) : null,
        createdTime: timeStr,
      };
      this.orders.unshift(order);
      return { ok: true, kind: 'order', order };
    }

    _executeFill({ side, qty, fillPrice, barTime, timeStr, sl, tp, source }) {
      const fill = roundP(fillPrice);

      // Case 1: Opposite side to existing net position -> close only (never auto-reverse!)
      if (this.position && this.position.side !== side) {
        const closeQty = Math.min(qty, this.position.qty);
        const res = this.closePosition({
          qty: closeQty,
          exitPrice: fill,
          reason: qty > this.position.qty ? '反向平倉（不反手）' : '反向平倉',
          barTime,
          timeStr,
          applySlip: false,
        });
        return {
          ok: true,
          kind: 'closed',
          trade: res.trade,
          cappedNoReverse: qty > closeQty,
          message: qty > closeQty
            ? `反向單已平倉 ${closeQty.toFixed(4)} 單位（依規則不自動反手）`
            : `反向單已平倉 ${closeQty.toFixed(4)} 單位 @ ${fill}`,
        };
      }

      // Case 2: Same side or flat -> check leverage cap
      const maxQ = this.getMaxQty(fill, side);
      if (qty > maxQ + 1e-9) {
        return { ok: false, error: `數量 ${qty.toFixed(4)} 超過 ${this.config.maxLeverage} 倍槓桿上限（目前最多 ${maxQ.toFixed(4)}）。` };
      }

      // Validate SL/TP against fill price
      if (sl != null) {
        const vSl = validateBracketPrice(side, 'sl', sl, fill);
        if (!vSl.ok) return { ok: false, error: vSl.reason };
      }
      if (tp != null) {
        const vTp = validateBracketPrice(side, 'tp', tp, fill);
        if (!vTp.ok) return { ok: false, error: vTp.reason };
      }

      const openFee = qty * Math.max(0, Number(this.config.feePerUnit) || 0);
      this.balance -= openFee;

      if (!this.position) {
        this.position = {
          id: this.nextId++,
          side,
          qty: floor4(qty),
          entryPrice: fill,
          sl: sl != null ? roundP(sl) : null,
          tp: tp != null ? roundP(tp) : null,
          openFee,
          openTime: timeStr,
          openBarTime: barTime,
          source,
        };
      } else {
        // Merge into single net position (weighted average entry)
        const oldQ = this.position.qty;
        const newQ = floor4(oldQ + qty);
        const avgEntry = roundP((oldQ * this.position.entryPrice + qty * fill) / newQ);
        this.position.qty = newQ;
        this.position.entryPrice = avgEntry;
        this.position.openFee += openFee;
        if (sl != null) this.position.sl = roundP(sl);
        if (tp != null) this.position.tp = roundP(tp);
      }

      this._recordMarker(barTime, side, side === 'long' ? `買 ${qty.toFixed(4)}` : `賣 ${qty.toFixed(4)}`, fill);
      return { ok: true, kind: 'filled', position: { ...this.position }, fillPrice: fill, qty };
    }

    setBracket(kind, targetPrice, marketPrice) {
      if (!this.position) return { ok: false, error: '目前沒有持倉。' };
      if (targetPrice === null || targetPrice === '') {
        this.position[kind] = null;
        return { ok: true, position: { ...this.position } };
      }
      const check = validateBracketPrice(this.position.side, kind, targetPrice, marketPrice);
      if (!check.ok) return { ok: false, error: check.reason };
      this.position[kind] = roundP(targetPrice);
      return { ok: true, position: { ...this.position } };
    }

    cancelOrder(orderId) {
      const idx = this.orders.findIndex(o => o.id === orderId);
      if (idx < 0) return false;
      this.orders.splice(idx, 1);
      return true;
    }

    closePosition({ qty = null, exitPrice, reason = '市價平倉', barTime = null, timeStr = '', applySlip = true }) {
      if (!this.position) return { ok: false, error: '目前沒有持倉。' };
      const pos = this.position;
      const closeQty = qty == null ? pos.qty : Math.min(pos.qty, floor4(qty));
      const isFull = closeQty >= pos.qty - 1e-8;
      const ratio = isFull ? 1 : (closeQty / pos.qty);

      const effExit = applySlip ? this._applySlippage(pos.side, exitPrice, false) : roundP(exitPrice);
      const sign = pos.side === 'long' ? 1 : -1;
      const pts = roundP((effExit - pos.entryPrice) * sign);
      const grossPnl = (effExit - pos.entryPrice) * closeQty * sign;
      const openFeePart = pos.openFee * ratio;
      const closeFee = closeQty * Math.max(0, Number(this.config.feePerUnit) || 0);

      // openFee was already subtracted on open
      this.balance += grossPnl - closeFee;
      const netPnl = grossPnl - openFeePart - closeFee;

      const trade = {
        id: this.nextId++,
        side: pos.side,
        qty: closeQty,
        entryPrice: pos.entryPrice,
        exitPrice: effExit,
        pts,
        fee: openFeePart + closeFee,
        pnl: netPnl,
        reason,
        openTime: pos.openTime,
        exitTime: timeStr,
      };
      this.history.unshift(trade);
      this._recordMarker(
        barTime,
        pos.side === 'long' ? 'short' : 'long',
        `平 ${closeQty.toFixed(4)}`,
        effExit,
      );

      if (isFull) {
        this.position = null;
      } else {
        pos.qty = floor4(pos.qty - closeQty);
        pos.openFee -= openFeePart;
      }
      return { ok: true, trade };
    }

    /**
     * Process an incoming bar or tick:
     * 1. Check pending orders (with gap handling on bar open).
     * 2. Check active position SL / TP (gap-through-SL fills at gap open; same-bar SL & TP -> SL).
     * 3. Update peakEquity and enforce Max Drawdown & Profit Target auto-close + lock.
     */
    onBar({ open, high, low, close, time = null }, timeStr = '') {
      const events = [];
      if (this.status !== 'active') return events;

      // 1. Evaluate pending orders
      for (let i = this.orders.length - 1; i >= 0; i--) {
        const o = this.orders[i];
        let hit = false;
        let fillPrice = o.price;

        if (o.orderType === 'limit') {
          if (o.side === 'long') {
            if (open <= o.price) { hit = true; fillPrice = open; }
            else if (low <= o.price) { hit = true; fillPrice = o.price; }
          } else {
            if (open >= o.price) { hit = true; fillPrice = open; }
            else if (high >= o.price) { hit = true; fillPrice = o.price; }
          }
        } else if (o.orderType === 'stop') {
          if (o.side === 'long') {
            if (open >= o.price) { hit = true; fillPrice = this._applySlippage('long', open, true); }
            else if (high >= o.price) { hit = true; fillPrice = this._applySlippage('long', o.price, true); }
          } else {
            if (open <= o.price) { hit = true; fillPrice = this._applySlippage('short', open, true); }
            else if (low <= o.price) { hit = true; fillPrice = this._applySlippage('short', o.price, true); }
          }
        }

        if (!hit) continue;
        this.orders.splice(i, 1);
        const res = this._executeFill({
          side: o.side,
          qty: o.qty,
          fillPrice,
          barTime: time,
          timeStr,
          sl: o.sl,
          tp: o.tp,
          source: o.orderType === 'limit' ? '限價單' : '停損單',
        });
        if (res.ok) {
          events.push({ type: 'order_filled', ...res });
        } else {
          events.push({ type: 'order_rejected', error: res.error });
        }
      }

      // 2. Evaluate position SL / TP (SL checked FIRST; gap through SL fills at open!)
      if (this.position && (this.position.sl != null || this.position.tp != null)) {
        const p = this.position;
        let hitPrice = null;
        let reason = null;

        if (p.side === 'long') {
          if (p.sl != null && open <= p.sl) {
            hitPrice = this._applySlippage('long', open, false);
            reason = '跳空停損 (SL)';
          } else if (p.sl != null && low <= p.sl) {
            hitPrice = this._applySlippage('long', p.sl, false);
            reason = '停損 (SL)';
          } else if (p.tp != null && open >= p.tp) {
            hitPrice = open;
            reason = '跳空停利 (TP)';
          } else if (p.tp != null && high >= p.tp) {
            hitPrice = p.tp;
            reason = '停利 (TP)';
          }
        } else {
          if (p.sl != null && open >= p.sl) {
            hitPrice = this._applySlippage('short', open, false);
            reason = '跳空停損 (SL)';
          } else if (p.sl != null && high >= p.sl) {
            hitPrice = this._applySlippage('short', p.sl, false);
            reason = '停損 (SL)';
          } else if (p.tp != null && open <= p.tp) {
            hitPrice = open;
            reason = '跳空停利 (TP)';
          } else if (p.tp != null && low <= p.tp) {
            hitPrice = p.tp;
            reason = '停利 (TP)';
          }
        }

        if (reason) {
          const res = this.closePosition({
            exitPrice: hitPrice,
            reason,
            barTime: time,
            timeStr,
            applySlip: false,
          });
          if (res.ok) events.push({ type: 'bracket_hit', trade: res.trade });
        }
      }

      // 3. Enforce Max Drawdown & Profit Target
      const lockEvt = this.checkLimits(close, time, timeStr);
      if (lockEvt) events.push(lockEvt);
      return events;
    }

    checkLimits(marketPrice, barTime = null, timeStr = '') {
      if (this.status !== 'active') return null;
      const eq = this.getEquity(marketPrice);
      if (eq > this.peakEquity) this.peakEquity = eq;

      // Max drawdown breach -> close all, cancel orders, lock
      if (this.getRemainingDrawdown(marketPrice) <= 1e-9) {
        if (this.position) {
          this.closePosition({ exitPrice: marketPrice, reason: '觸及最大回撤強平', barTime, timeStr });
        }
        this.orders = [];
        this.status = 'blown';
        this.lockReason = `虧損已達最大回撤 $${this.config.maxDrawdown.toFixed(2)}，已全部平倉並停止交易。`;
        return { type: 'blown', message: this.lockReason };
      }

      // Profit target reached -> close all, cancel orders, lock (Exam passed!)
      const prog = this.getProfitProgress(marketPrice);
      if (prog.profit >= prog.target - 1e-9) {
        if (this.position) {
          this.closePosition({ exitPrice: marketPrice, reason: '達成獲利目標自動平倉', barTime, timeStr });
        }
        this.orders = [];
        this.status = 'passed';
        this.lockReason = `恭喜達成獲利目標 +$${this.config.profitTarget.toFixed(2)}！已自動平倉並通關停止交易。`;
        return { type: 'passed', message: this.lockReason };
      }
      return null;
    }
  }

  return {
    DEFAULT_CONFIG,
    TradingAccount,
    calcRiskSizing,
    classifyOrderCondition,
    validateBracketPrice,
    floor4,
    roundP,
    snapTick,
  };
}));
