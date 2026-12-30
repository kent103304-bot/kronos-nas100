"""Manual Paper Trading Engine for Kronos Live Desk.

Supports Market / Limit / Stop orders across all Vest Markets perpetual symbols,
configurable leverage (1x-50x), isolated margin, realistic taker/maker fees &
slippage, automatic SL / TP / Liquidation & pending-order execution from live
market ticks, partial close, reverse, breakeven SL, equity curve & trade stats.
All state is persisted atomically in webui/manual_paper_account.json.
"""
from datetime import datetime
import json
import math
import os
import threading
import time
import uuid
from pathlib import Path

from flask import jsonify, request

import buy_alert
import vest_nas100

ROOT = Path(__file__).resolve().parent
STATE_FILE = ROOT / 'webui' / 'manual_paper_account.json'

DEFAULT_INITIAL_BALANCE = 10000.0
DEFAULT_TAKER_FEE_BPS = 4.0     # 0.04% per side
DEFAULT_MAKER_FEE_BPS = 2.0     # 0.02% per side
DEFAULT_SLIPPAGE_BPS = 1.0      # 0.01% market slippage
MAX_LEVERAGE = 50.0
MAINT_MARGIN_RATIO = 0.10       # liquidate when loss reaches 90% of position margin
MAX_HISTORY = 500


def _now_iso():
    return datetime.now().isoformat(timespec='seconds')


def _round_price(symbol_id, price):
    dec = vest_nas100.SYMBOLS.get(symbol_id, {}).get('decimals', 2)
    return round(float(price), max(dec, 2) + 1 if dec <= 2 else dec)


def _calc_liq_price(side, entry_price, leverage):
    # Liquidation occurs when unrealized loss reaches (1 - MAINT_MARGIN_RATIO) * margin
    move = (1.0 - MAINT_MARGIN_RATIO) / max(1.0, float(leverage))
    if side == 'long':
        return max(entry_price * (1.0 - move), 1e-8)
    return entry_price * (1.0 + move)


def _unrealized_pnl(side, entry_price, mark_price, notional):
    if entry_price <= 0:
        return 0.0
    sign = 1.0 if side == 'long' else -1.0
    return notional * ((mark_price - entry_price) / entry_price) * sign


def _clean_optional_price(val, label):
    if val is None or val == '':
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        raise ValueError(f'{label}必須為有效數字。')
    if not math.isfinite(num) or num <= 0:
        raise ValueError(f'{label}必須大於 0。')
    return num


def _validate_sl_tp(side, ref_price, sl, tp):
    if side == 'long':
        if sl is not None and sl >= ref_price:
            raise ValueError('做多時，止損價（SL）必須低於進場價。')
        if tp is not None and tp <= ref_price:
            raise ValueError('做多時，止盈價（TP）必須高於進場價。')
    else:
        if sl is not None and sl <= ref_price:
            raise ValueError('做空時，止損價（SL）必須高於進場價。')
        if tp is not None and tp >= ref_price:
            raise ValueError('做空時，止盈價（TP）必須低於進場價。')


class ManualPaperAccount:
    def __init__(self, state_file=STATE_FILE, notify_fn=None):
        self.state_file = Path(state_file)
        self._notify_fn = notify_fn or buy_alert.notify
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None

        self.initial_balance = DEFAULT_INITIAL_BALANCE
        self.balance = DEFAULT_INITIAL_BALANCE
        self.taker_fee_bps = DEFAULT_TAKER_FEE_BPS
        self.maker_fee_bps = DEFAULT_MAKER_FEE_BPS
        self.slippage_bps = DEFAULT_SLIPPAGE_BPS
        self.notify_enabled = True
        self.positions = []
        self.orders = []
        self.history = []
        self.last_prices = {}      # symbol_id -> {'price', 'ts', 'received'}
        self.last_tick_at = None

        self._load()

    # -------------------- Persistence --------------------
    def _load(self):
        if not self.state_file.is_file():
            return
        try:
            data = json.loads(self.state_file.read_text(encoding='utf-8'))
            self.initial_balance = float(data.get('initial_balance', DEFAULT_INITIAL_BALANCE))
            self.balance = float(data.get('balance', self.initial_balance))
            self.taker_fee_bps = float(data.get('taker_fee_bps', DEFAULT_TAKER_FEE_BPS))
            self.maker_fee_bps = float(data.get('maker_fee_bps', DEFAULT_MAKER_FEE_BPS))
            self.slippage_bps = float(data.get('slippage_bps', DEFAULT_SLIPPAGE_BPS))
            self.notify_enabled = bool(data.get('notify_enabled', True))
            self.positions = list(data.get('positions') or [])
            self.orders = list(data.get('orders') or [])
            self.history = list(data.get('history') or [])[:MAX_HISTORY]
        except (OSError, ValueError, TypeError):
            pass

    def _save(self):
        self.state_file.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            'initial_balance': round(self.initial_balance, 2),
            'balance': round(self.balance, 4),
            'taker_fee_bps': self.taker_fee_bps,
            'maker_fee_bps': self.maker_fee_bps,
            'slippage_bps': self.slippage_bps,
            'notify_enabled': self.notify_enabled,
            'positions': self.positions,
            'orders': self.orders,
            'history': self.history[:MAX_HISTORY],
        }
        tmp = self.state_file.with_suffix('.json.part')
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(tmp, self.state_file)

    def _safe_notify(self, title, body):
        if not self.notify_enabled or not self._notify_fn:
            return
        try:
            self._notify_fn(title, body)
        except Exception:
            pass

    # -------------------- Pricing Helpers --------------------
    def _used_margin(self):
        pos_margin = sum(float(p['margin']) for p in self.positions)
        ord_margin = sum(float(o['margin']) for o in self.orders)
        return pos_margin + ord_margin

    def _free_margin(self):
        return max(0.0, self.balance - self._used_margin())

    def _fetch_live_price(self, symbol_id, force=False):
        sym = vest_nas100.normalize_symbol(symbol_id)
        if not force:
            cached = self.last_prices.get(sym)
            if cached and (time.time() * 1000 - cached['received']) < 4000:
                return float(cached['price'])
        data = vest_nas100.pull('1m', force=force, symbol=sym)
        last_bar = data['bars'][-1]
        price = float(last_bar[4])
        self.last_prices[sym] = {
            'price': price,
            'high': float(last_bar[2]),
            'low': float(last_bar[3]),
            'ts': int(last_bar[0]),
            'received': int(data['received']),
        }
        return price

    def _apply_slippage(self, side, price, is_entry=True):
        slip = self.slippage_bps / 10000.0
        # Buying pays slightly higher; selling receives slightly lower.
        is_buy = (side == 'long' and is_entry) or (side == 'short' and not is_entry)
        return price * (1.0 + slip) if is_buy else price * (1.0 - slip)

    # -------------------- Orders & Positions --------------------
    def place_order(
        self,
        symbol,
        side,
        order_type='market',
        margin=None,
        notional=None,
        leverage=5.0,
        price=None,
        sl=None,
        tp=None,
        note='',
        live_price=None,
    ):
        sym = vest_nas100.normalize_symbol(symbol)
        sym_spec = vest_nas100.SYMBOLS[sym]
        side = str(side or '').strip().lower()
        if side not in ('long', 'short'):
            raise ValueError('方向必須為做多（long）或做空（short）。')
        order_type = str(order_type or 'market').strip().lower()
        if order_type not in ('market', 'limit', 'stop'):
            raise ValueError('下單類型必須為 market、limit 或 stop。')

        try:
            lev = float(leverage)
        except (TypeError, ValueError):
            raise ValueError('槓桿倍數必須為有效數字。')
        if not math.isfinite(lev) or lev < 1.0 or lev > MAX_LEVERAGE:
            raise ValueError(f'槓桿倍數需介於 1x 至 {int(MAX_LEVERAGE)}x 之間。')

        if margin is not None and margin != '':
            try:
                margin_val = float(margin)
            except (TypeError, ValueError):
                raise ValueError('保證金金額無效。')
            notional_val = margin_val * lev
        elif notional is not None and notional != '':
            try:
                notional_val = float(notional)
            except (TypeError, ValueError):
                raise ValueError('倉位名目價值無效。')
            margin_val = notional_val / lev
        else:
            raise ValueError('請輸入保證金金額。')

        if not math.isfinite(margin_val) or margin_val < 10.0:
            raise ValueError('單筆保證金至少需要 10 USD。')

        sl_val = _clean_optional_price(sl, '止損價')
        tp_val = _clean_optional_price(tp, '止盈價')
        note_str = str(note or '').strip()[:80]

        mkt_price = float(live_price) if (live_price is not None and math.isfinite(float(live_price)) and float(live_price) > 0) else self._fetch_live_price(sym, force=False)

        if order_type == 'market':
            fill_price = _round_price(sym, self._apply_slippage(side, mkt_price, is_entry=True))
            _validate_sl_tp(side, fill_price, sl_val, tp_val)
            open_fee = notional_val * (self.taker_fee_bps / 10000.0)
            with self._lock:
                free = self._free_margin()
                if margin_val + open_fee > free + 1e-6:
                    raise ValueError(f'可用保證金不足（需要 {margin_val + open_fee:.2f} USD，可用 {free:.2f} USD）。')
                self.balance = max(0.0, self.balance - open_fee)
                pos = self._build_position(
                    sym=sym,
                    sym_name=sym_spec['name'],
                    side=side,
                    entry_price=fill_price,
                    mark_price=mkt_price,
                    margin=margin_val,
                    leverage=lev,
                    notional=notional_val,
                    open_fee=open_fee,
                    sl=sl_val,
                    tp=tp_val,
                    note=note_str,
                    source='市價單',
                )
                self.positions.insert(0, pos)
                self._save()
                return {'kind': 'position', 'position': pos}

        # Pending Limit or Stop order
        trig_price = _clean_optional_price(price, '委託價格')
        if trig_price is None:
            raise ValueError('限價單或條件單必須填寫委託價格。')
        trig_price = _round_price(sym, trig_price)

        if order_type == 'limit':
            if side == 'long' and trig_price >= mkt_price:
                raise ValueError(f'限價做多委託價須低於目前市價（{mkt_price}），若要立即成交請用市價單。')
            if side == 'short' and trig_price <= mkt_price:
                raise ValueError(f'限價做空委託價須高於目前市價（{mkt_price}），若要立即成交請用市價單。')
        elif order_type == 'stop':
            if side == 'long' and trig_price <= mkt_price:
                raise ValueError(f'突破追多條件價須高於目前市價（{mkt_price}）。')
            if side == 'short' and trig_price >= mkt_price:
                raise ValueError(f'跌破追空條件價須低於目前市價（{mkt_price}）。')

        _validate_sl_tp(side, trig_price, sl_val, tp_val)
        fee_bps = self.maker_fee_bps if order_type == 'limit' else self.taker_fee_bps
        est_fee = notional_val * (fee_bps / 10000.0)

        with self._lock:
            free = self._free_margin()
            if margin_val + est_fee > free + 1e-6:
                raise ValueError(f'可用保證金不足（掛單凍結 {margin_val + est_fee:.2f} USD，可用 {free:.2f} USD）。')
            order = {
                'id': uuid.uuid4().hex[:10],
                'symbol_id': sym,
                'symbol_name': sym_spec['name'],
                'side': side,
                'order_type': order_type,
                'trigger_price': trig_price,
                'margin': round(margin_val, 2),
                'leverage': round(lev, 2),
                'notional': round(notional_val, 2),
                'sl': _round_price(sym, sl_val) if sl_val is not None else None,
                'tp': _round_price(sym, tp_val) if tp_val is not None else None,
                'note': note_str,
                'created_at': _now_iso(),
                'created_ms': int(time.time() * 1000),
            }
            self.orders.insert(0, order)
            self._save()
            return {'kind': 'order', 'order': order}

    def _build_position(
        self, sym, sym_name, side, entry_price, mark_price,
        margin, leverage, notional, open_fee, sl, tp, note, source
    ):
        qty = notional / entry_price
        liq = _round_price(sym, _calc_liq_price(side, entry_price, leverage))
        unreal = _unrealized_pnl(side, entry_price, mark_price, notional)
        roe = (unreal / margin * 100.0) if margin > 0 else 0.0
        return {
            'id': uuid.uuid4().hex[:10],
            'symbol_id': sym,
            'symbol_name': sym_name,
            'side': side,
            'entry_price': entry_price,
            'mark_price': _round_price(sym, mark_price),
            'qty': round(qty, 6),
            'margin': round(margin, 2),
            'leverage': round(leverage, 2),
            'notional': round(notional, 2),
            'liq_price': liq,
            'sl': _round_price(sym, sl) if sl is not None else None,
            'tp': _round_price(sym, tp) if tp is not None else None,
            'open_fee': round(open_fee, 4),
            'unrealized_pnl': round(unreal, 2),
            'roe_pct': round(roe, 2),
            'note': note,
            'source': source,
            'open_time': _now_iso(),
            'open_ms': int(time.time() * 1000),
        }

    def cancel_order(self, order_id):
        with self._lock:
            before = len(self.orders)
            self.orders = [o for o in self.orders if o['id'] != order_id]
            if len(self.orders) == before:
                raise ValueError('找不到指定的掛單或該掛單已成交。')
            self._save()
        return True

    def modify_position(self, pos_id, sl=None, tp=None, breakeven=False, keep_unset=False):
        with self._lock:
            pos = next((p for p in self.positions if p['id'] == pos_id), None)
            if not pos:
                raise ValueError('找不到該筆持倉。')
            sym = pos['symbol_id']
            if breakeven:
                # Set SL slightly past entry to cover round-trip taker fees
                fee_pad = (self.taker_fee_bps * 2.0) / 10000.0
                be_price = pos['entry_price'] * (1.0 + fee_pad if pos['side'] == 'long' else 1.0 - fee_pad)
                be_price = _round_price(sym, be_price)
                mark = float(pos['mark_price'])
                if pos['side'] == 'long' and mark <= be_price:
                    raise ValueError('目前市價尚未高於保本價，無法移至保本止損。')
                if pos['side'] == 'short' and mark >= be_price:
                    raise ValueError('目前市價尚未低於保本價，無法移至保本止損。')
                pos['sl'] = be_price
                self._save()
                return dict(pos)

            new_sl = pos['sl'] if (keep_unset and sl is None) else _clean_optional_price(sl, '止損價')
            new_tp = pos['tp'] if (keep_unset and tp is None) else _clean_optional_price(tp, '止盈價')
            mark = float(pos['mark_price'])
            # Validate relative to current mark price so it doesn't immediately violate side
            if pos['side'] == 'long':
                if new_sl is not None and new_sl >= mark:
                    raise ValueError('多單止損價（SL）必須低於目前市價。')
                if new_tp is not None and new_tp <= mark:
                    raise ValueError('多單止盈價（TP）必須高於目前市價。')
            else:
                if new_sl is not None and new_sl <= mark:
                    raise ValueError('空單止損價（SL）必須高於目前市價。')
                if new_tp is not None and new_tp >= mark:
                    raise ValueError('空單止盈價（TP）必須低於目前市價。')

            pos['sl'] = _round_price(sym, new_sl) if new_sl is not None else None
            pos['tp'] = _round_price(sym, new_tp) if new_tp is not None else None
            self._save()
            return dict(pos)

    def _settle_locked(self, pos_id, exit_price, reason, ratio=1.0, fee_bps=None):
        pos = next((p for p in self.positions if p['id'] == pos_id), None)
        if not pos:
            return None
        ratio = max(0.05, min(1.0, float(ratio)))
        is_full = ratio >= 0.999
        close_notional = float(pos['notional']) * (1.0 if is_full else ratio)
        close_margin = float(pos['margin']) * (1.0 if is_full else ratio)
        close_open_fee = float(pos.get('open_fee', 0.0)) * (1.0 if is_full else ratio)
        eff_fee_bps = self.taker_fee_bps if fee_bps is None else float(fee_bps)
        close_fee = close_notional * (eff_fee_bps / 10000.0)

        gross_pnl = _unrealized_pnl(pos['side'], float(pos['entry_price']), float(exit_price), close_notional)
        # Prevent single isolated position loss from exceeding its margin + close_fee?
        # On liquidation, cap loss at margin.
        if reason == '強制平倉 (強平)':
            gross_pnl = max(gross_pnl, -close_margin)
        net_after_close_fee = gross_pnl - close_fee
        # Note: open_fee was already deducted from self.balance at open time.
        self.balance = max(0.0, self.balance + net_after_close_fee)
        # Total trade PnL (inclusive of both open + close fee) for reporting:
        total_pnl = net_after_close_fee - close_open_fee
        roe_pct = (total_pnl / close_margin * 100.0) if close_margin > 0 else 0.0
        now_ms = int(time.time() * 1000)
        hold_sec = max(0, int((now_ms - int(pos.get('open_ms', now_ms))) / 1000))

        # Equity snapshot after settlement
        unreal_rem = sum(
            float(p.get('unrealized_pnl', 0.0))
            for p in self.positions
            if p['id'] != pos_id
        )
        trade = {
            'id': uuid.uuid4().hex[:10],
            'pos_id': pos['id'],
            'symbol_id': pos['symbol_id'],
            'symbol_name': pos['symbol_name'],
            'side': pos['side'],
            'entry_price': pos['entry_price'],
            'exit_price': _round_price(pos['symbol_id'], exit_price),
            'leverage': pos['leverage'],
            'margin': round(close_margin, 2),
            'notional': round(close_notional, 2),
            'gross_pnl': round(gross_pnl, 2),
            'fee': round(close_open_fee + close_fee, 2),
            'pnl': round(total_pnl, 2),
            'roe_pct': round(roe_pct, 2),
            'exit_reason': reason,
            'note': pos.get('note', ''),
            'open_time': pos.get('open_time'),
            'exit_time': _now_iso(),
            'hold_sec': hold_sec,
            'equity_after': round(self.balance + unreal_rem, 2),
        }

        if is_full:
            self.positions = [p for p in self.positions if p['id'] != pos_id]
        else:
            rem_ratio = 1.0 - ratio
            pos['margin'] = round(float(pos['margin']) * rem_ratio, 2)
            pos['notional'] = round(float(pos['notional']) * rem_ratio, 2)
            pos['qty'] = round(float(pos['qty']) * rem_ratio, 6)
            pos['open_fee'] = round(float(pos.get('open_fee', 0.0)) * rem_ratio, 4)
            pos['unrealized_pnl'] = round(
                _unrealized_pnl(pos['side'], float(pos['entry_price']), float(pos['mark_price']), float(pos['notional'])),
                2,
            )
            pos['roe_pct'] = round(pos['unrealized_pnl'] / pos['margin'] * 100.0, 2) if pos['margin'] > 0 else 0.0

        self.history.insert(0, trade)
        self.history = self.history[:MAX_HISTORY]
        self._save()
        return trade

    def close_position(self, pos_id, ratio=1.0, reverse=False, live_price=None):
        with self._lock:
            pos = next((p for p in self.positions if p['id'] == pos_id), None)
            if not pos:
                raise ValueError('找不到該筆持倉，可能已觸發止損或止盈平倉。')
            sym = pos['symbol_id']
            orig_side = pos['side']
            orig_margin = float(pos['margin'])
            orig_lev = float(pos['leverage'])
            orig_note = pos.get('note', '')

        mkt_price = float(live_price) if (live_price is not None and math.isfinite(float(live_price)) and float(live_price) > 0) else self._fetch_live_price(sym, force=False)
        exit_price = _round_price(sym, self._apply_slippage(orig_side, mkt_price, is_entry=False))
        reason = '反手平倉' if reverse else ('部分平倉' if float(ratio) < 0.999 else '手動平倉')

        with self._lock:
            trade = self._settle_locked(pos_id, exit_price, reason, ratio=1.0 if reverse else ratio)
            if not trade:
                raise ValueError('找不到該筆持倉。')

        new_pos = None
        if reverse:
            opp_side = 'short' if orig_side == 'long' else 'long'
            with self._lock:
                free = self._free_margin()
            rev_margin = min(orig_margin, max(10.0, free * 0.98))
            if rev_margin >= 10.0 and free >= 10.0:
                res = self.place_order(
                    symbol=sym,
                    side=opp_side,
                    order_type='market',
                    margin=round(rev_margin, 2),
                    leverage=orig_lev,
                    note=orig_note or '一鍵反手',
                    live_price=mkt_price,
                )
                new_pos = res.get('position')
        return {'trade': trade, 'reversed_position': new_pos}

    def close_all(self, symbol=None):
        with self._lock:
            targets = [
                dict(p) for p in self.positions
                if not symbol or p['symbol_id'] == vest_nas100.normalize_symbol(symbol)
            ]
        closed = []
        for p in targets:
            try:
                res = self.close_position(p['id'], ratio=1.0, reverse=False)
                closed.append(res['trade'])
            except ValueError:
                continue
        return closed

    def reset_account(self, initial_balance=DEFAULT_INITIAL_BALANCE, taker_fee_bps=None, maker_fee_bps=None, slippage_bps=None):
        try:
            init_bal = float(initial_balance)
        except (TypeError, ValueError):
            raise ValueError('初始資金必須為有效數字。')
        if not math.isfinite(init_bal) or init_bal < 100.0 or init_bal > 10_000_000.0:
            raise ValueError('初始資金需介於 100 至 10,000,000 USD 之間。')
        with self._lock:
            self.initial_balance = round(init_bal, 2)
            self.balance = round(init_bal, 2)
            if taker_fee_bps is not None:
                self.taker_fee_bps = max(0.0, min(50.0, float(taker_fee_bps)))
            if maker_fee_bps is not None:
                self.maker_fee_bps = max(0.0, min(50.0, float(maker_fee_bps)))
            if slippage_bps is not None:
                self.slippage_bps = max(0.0, min(50.0, float(slippage_bps)))
            self.positions = []
            self.orders = []
            self.history = []
            self._save()

    def deposit(self, amount):
        try:
            delta = float(amount)
        except (TypeError, ValueError):
            raise ValueError('金額必須為有效數字。')
        if not math.isfinite(delta) or delta == 0:
            raise ValueError('請輸入非零金額。')
        with self._lock:
            if delta < 0 and abs(delta) > self._free_margin():
                raise ValueError('提領金額不可超過可用保證金。')
            self.balance = max(0.0, self.balance + delta)
            self.initial_balance = max(100.0, self.initial_balance + delta)
            self._save()

    # -------------------- Live Tick & Order / SL / TP Evaluation --------------------
    def process_tick(self, symbol_id, close_price, high_price=None, low_price=None, bar_ms=None, received_ms=None):
        """Evaluate pending orders, SL/TP/Liq, and mark-to-market unrealized PnL for a symbol."""
        sym = vest_nas100.normalize_symbol(symbol_id)
        c = float(close_price)
        h = float(high_price) if high_price is not None else c
        l = float(low_price) if low_price is not None else c
        h = max(h, c)
        l = min(l, c)
        now_ms = int(received_ms or time.time() * 1000)

        self.last_prices[sym] = {
            'price': c,
            'high': h,
            'low': l,
            'ts': int(bar_ms or now_ms),
            'received': now_ms,
        }
        self.last_tick_at = _now_iso()

        notifications = []
        changed = False

        with self._lock:
            # 1. Check pending Limit / Stop orders
            remaining_orders = []
            for o in self.orders:
                if o['symbol_id'] != sym:
                    remaining_orders.append(o)
                    continue
                trig = float(o['trigger_price'])
                # Only evaluate high/low against bars AFTER order creation, else use spot close c
                bar_after = (bar_ms is not None and bar_ms >= int(o.get('created_ms', 0)))
                hi_chk = h if bar_after else c
                lo_chk = l if bar_after else c

                hit = False
                if o['order_type'] == 'limit':
                    hit = (lo_chk <= trig) if o['side'] == 'long' else (hi_chk >= trig)
                elif o['order_type'] == 'stop':
                    hit = (hi_chk >= trig) if o['side'] == 'long' else (lo_chk <= trig)

                if not hit:
                    remaining_orders.append(o)
                    continue

                is_limit = o['order_type'] == 'limit'
                fill = trig if is_limit else _round_price(sym, self._apply_slippage(o['side'], trig, is_entry=True))
                fee_bps = self.maker_fee_bps if is_limit else self.taker_fee_bps
                open_fee = float(o['notional']) * (fee_bps / 10000.0)
                self.balance = max(0.0, self.balance - open_fee)
                pos = self._build_position(
                    sym=sym,
                    sym_name=o['symbol_name'],
                    side=o['side'],
                    entry_price=fill,
                    mark_price=c,
                    margin=float(o['margin']),
                    leverage=float(o['leverage']),
                    notional=float(o['notional']),
                    open_fee=open_fee,
                    sl=o.get('sl'),
                    tp=o.get('tp'),
                    note=o.get('note', ''),
                    source='限價單' if is_limit else '條件單',
                )
                self.positions.insert(0, pos)
                changed = True
                side_zh = '做多 ▲' if o['side'] == 'long' else '做空 ▼'
                notifications.append((
                    f"Kronos 模擬盤掛單成交 · {o['symbol_name']}",
                    f"{pos['source']} {side_zh} @ {fill}（保證金 ${o['margin']} · {o['leverage']}x）",
                ))
            self.orders = remaining_orders

            # 2. Check open positions for Liq / SL / TP & mark-to-market
            sym_positions = [p for p in self.positions if p['symbol_id'] == sym]
            for p in sym_positions:
                bar_after = (bar_ms is not None and bar_ms >= int(p.get('open_ms', 0)))
                hi_chk = h if bar_after else c
                lo_chk = l if bar_after else c

                hit_reason = None
                hit_price = None
                fee_bps = self.taker_fee_bps
                liq = float(p['liq_price'])
                sl = p.get('sl')
                tp = p.get('tp')

                if p['side'] == 'long':
                    if lo_chk <= liq:
                        hit_price, hit_reason = liq, '強制平倉 (強平)'
                    elif sl is not None and lo_chk <= float(sl):
                        hit_price, hit_reason = float(sl), '止損 (SL)'
                    elif tp is not None and hi_chk >= float(tp):
                        hit_price, hit_reason, fee_bps = float(tp), '止盈 (TP)', self.maker_fee_bps
                else:
                    if hi_chk >= liq:
                        hit_price, hit_reason = liq, '強制平倉 (強平)'
                    elif sl is not None and hi_chk >= float(sl):
                        hit_price, hit_reason = float(sl), '止損 (SL)'
                    elif tp is not None and lo_chk <= float(tp):
                        hit_price, hit_reason, fee_bps = float(tp), '止盈 (TP)', self.maker_fee_bps

                if hit_reason:
                    trade = self._settle_locked(p['id'], hit_price, hit_reason, ratio=1.0, fee_bps=fee_bps)
                    changed = True
                    if trade:
                        notifications.append((
                            f"Kronos 模擬盤平倉 · {p['symbol_name']}",
                            f"{hit_reason} @ {hit_price}｜損益 {trade['pnl']:+.2f} USD ({trade['roe_pct']:+.1f}%)",
                        ))
                else:
                    p['mark_price'] = _round_price(sym, c)
                    unreal = _unrealized_pnl(p['side'], float(p['entry_price']), c, float(p['notional']))
                    p['unrealized_pnl'] = round(unreal, 2)
                    p['roe_pct'] = round(unreal / float(p['margin']) * 100.0, 2) if float(p['margin']) > 0 else 0.0

            if changed:
                self._save()

        for title, body in notifications:
            self._safe_notify(title, body)

    def on_live_bars(self, data):
        """Hook called whenever vest_nas100 fetches fresh bars for any symbol."""
        if not data or not data.get('bars'):
            return
        sym = data.get('symbol_id')
        if not sym:
            return
        last_b = data['bars'][-1]
        self.process_tick(
            sym,
            close_price=last_b[4],
            high_price=last_b[2],
            low_price=last_b[3],
            bar_ms=last_b[0],
            received_ms=data.get('received'),
        )

    def poll_once(self):
        with self._lock:
            active_syms = {p['symbol_id'] for p in self.positions} | {o['symbol_id'] for o in self.orders}
        for sym in active_syms:
            try:
                data = vest_nas100.pull('1m', force=False, symbol=sym)
                self.on_live_bars(data)
            except Exception:
                continue

    def _loop(self):
        if self._stop.wait(6):
            return
        while not self._stop.is_set():
            try:
                self.poll_once()
            except Exception:
                pass
            if self._stop.wait(6):
                break

    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._loop, name='manual-paper-watcher', daemon=True)
        self._thread.start()

    # -------------------- State & Analytics --------------------
    def _compute_stats(self):
        hist = self.history
        n = len(hist)
        realized = sum(float(t['pnl']) for t in hist)
        fees = sum(float(t.get('fee', 0.0)) for t in hist)
        wins = [float(t['pnl']) for t in hist if float(t['pnl']) > 0]
        losses = [float(t['pnl']) for t in hist if float(t['pnl']) <= 0]
        gross_win = sum(wins)
        gross_loss = abs(sum(losses))
        pf = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.9 if gross_win > 0 else None)

        # Build chronological equity curve
        curve = [{'t': '起始', 'equity': round(self.initial_balance, 2)}]
        peak = self.initial_balance
        max_dd = 0.0
        for t in reversed(hist):
            eq = float(t.get('equity_after', self.initial_balance))
            curve.append({'t': t.get('exit_time', ''), 'equity': round(eq, 2)})
            if eq > peak:
                peak = eq
            dd = (peak - eq) / peak * 100.0 if peak > 0 else 0.0
            if dd > max_dd:
                max_dd = dd

        # Current win/loss streak
        streak = 0
        if hist:
            first_win = float(hist[0]['pnl']) > 0
            for t in hist:
                if (float(t['pnl']) > 0) == first_win:
                    streak += 1 if first_win else -1
                else:
                    break

        return {
            'total_trades': n,
            'win_trades': len(wins),
            'loss_trades': len(losses),
            'win_rate_pct': round(len(wins) / n * 100.0, 1) if n else None,
            'realized_pnl': round(realized, 2),
            'total_fees': round(fees, 2),
            'profit_factor': pf,
            'avg_win': round(sum(wins) / len(wins), 2) if wins else None,
            'avg_loss': round(sum(losses) / len(losses), 2) if losses else None,
            'best_trade': round(max(wins), 2) if wins else None,
            'worst_trade': round(min(losses), 2) if losses else None,
            'max_drawdown_pct': round(max_dd, 2),
            'streak': streak,
            'equity_curve': curve[-120:],
        }

    def state(self):
        with self._lock:
            used_pos = sum(float(p['margin']) for p in self.positions)
            used_ord = sum(float(o['margin']) for o in self.orders)
            used = used_pos + used_ord
            unreal = sum(float(p.get('unrealized_pnl', 0.0)) for p in self.positions)
            equity = self.balance + unreal
            free = max(0.0, self.balance - used)
            total_ret_pct = ((equity - self.initial_balance) / self.initial_balance * 100.0) if self.initial_balance > 0 else 0.0
            stats = self._compute_stats()
            return {
                'initial_balance': round(self.initial_balance, 2),
                'balance': round(self.balance, 2),
                'equity': round(equity, 2),
                'unrealized_pnl': round(unreal, 2),
                'used_margin': round(used, 2),
                'free_margin': round(free, 2),
                'total_return_pct': round(total_ret_pct, 2),
                'taker_fee_bps': self.taker_fee_bps,
                'maker_fee_bps': self.maker_fee_bps,
                'slippage_bps': self.slippage_bps,
                'notify_enabled': self.notify_enabled,
                'positions': [dict(p) for p in self.positions],
                'orders': [dict(o) for o in self.orders],
                'history': [dict(t) for t in self.history[:100]],
                'stats': stats,
                'last_tick_at': self.last_tick_at,
            }


paper_account = ManualPaperAccount()


def install(app):
    paper_account.start()

    @app.get('/api/paper/state')
    def paper_state():
        return jsonify(paper_account.state())

    @app.post('/api/paper/order')
    def paper_order():
        body = request.get_json(silent=True) or {}
        try:
            res = paper_account.place_order(
                symbol=body.get('symbol', vest_nas100.DEFAULT_SYMBOL),
                side=body.get('side'),
                order_type=body.get('order_type', 'market'),
                margin=body.get('margin'),
                notional=body.get('notional'),
                leverage=body.get('leverage', 5),
                price=body.get('price'),
                sl=body.get('sl'),
                tp=body.get('tp'),
                note=body.get('note', ''),
                live_price=body.get('live_price'),
            )
            return jsonify(ok=True, **res, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'模擬下單失敗：{e}'), 503

    @app.post('/api/paper/position/close')
    def paper_close():
        body = request.get_json(silent=True) or {}
        try:
            res = paper_account.close_position(
                pos_id=body.get('pos_id'),
                ratio=float(body.get('ratio', 1.0)),
                reverse=bool(body.get('reverse', False)),
                live_price=body.get('live_price'),
            )
            return jsonify(ok=True, **res, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'平倉失敗：{e}'), 503

    @app.post('/api/paper/position/modify')
    def paper_modify():
        body = request.get_json(silent=True) or {}
        try:
            pos = paper_account.modify_position(
                pos_id=body.get('pos_id'),
                sl=body.get('sl'),
                tp=body.get('tp'),
                breakeven=bool(body.get('breakeven', False)),
                keep_unset=bool(body.get('keep_unset', False)),
            )
            return jsonify(ok=True, position=pos, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400

    @app.post('/api/paper/position/close-all')
    def paper_close_all():
        body = request.get_json(silent=True) or {}
        try:
            trades = paper_account.close_all(symbol=body.get('symbol'))
            return jsonify(ok=True, closed_count=len(trades), trades=trades, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400
        except Exception as e:
            return jsonify(error=f'全部平倉失敗：{e}'), 503

    @app.post('/api/paper/order/cancel')
    def paper_cancel_order():
        body = request.get_json(silent=True) or {}
        try:
            paper_account.cancel_order(body.get('order_id'))
            return jsonify(ok=True, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400

    @app.post('/api/paper/reset')
    def paper_reset():
        body = request.get_json(silent=True) or {}
        try:
            paper_account.reset_account(
                initial_balance=body.get('initial_balance', DEFAULT_INITIAL_BALANCE),
                taker_fee_bps=body.get('taker_fee_bps'),
                maker_fee_bps=body.get('maker_fee_bps'),
                slippage_bps=body.get('slippage_bps'),
            )
            return jsonify(ok=True, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400

    @app.post('/api/paper/deposit')
    def paper_deposit():
        body = request.get_json(silent=True) or {}
        try:
            paper_account.deposit(body.get('amount'))
            return jsonify(ok=True, state=paper_account.state())
        except ValueError as e:
            return jsonify(error=str(e)), 400
