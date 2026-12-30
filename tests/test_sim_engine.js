// Automated acceptance & rules test suite for Kronos PropSim (kronos_sim/sim_engine.js)
const assert = require('node:assert/strict');
const {
  TradingAccount,
  calcRiskSizing,
  classifyOrderCondition,
} = require('../kronos_sim/sim_engine.js');

const results = [];
function runTest(name, fn) {
  fn();
  results.push('PASS: ' + name);
}

// 1. Acceptance Test 1: Market 28057, Buy Limit 28060.75 -> immediately fills at 28057
runTest('市價 28057 掛買入限價 28060.75 立刻用 28057 成交', () => {
  const acc = new TradingAccount();
  const cond = classifyOrderCondition('long', 'limit', 28060.75, 28057);
  assert.equal(cond.immediate, true);
  assert.match(cond.message, /高於市價，會立刻成交/);

  const res = acc.placeOrder({
    side: 'long',
    orderType: 'limit',
    qty: 0.5,
    price: 28060.75,
    marketPrice: 28057,
    barTime: 1000,
    timeStr: '12:00:00',
  });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'filled');
  assert.equal(res.fillPrice, 28057);
  assert.equal(acc.position.entryPrice, 28057);
  assert.equal(acc.orders.length, 0);
});

// 2. Acceptance Test 2: Balance 1000, Risk 1%, Entry 27812.9, SL 27794.7, TP 27850.8
runTest('風險算倉驗收：數量 0.5494、停損約虧 10.00、停利約賺 20.82', () => {
  const s = calcRiskSizing({
    side: 'long',
    entry: 27812.9,
    sl: 27794.7,
    tp: 27850.8,
    equity: 1000,
    riskValue: 1,
    riskUnit: 'pct',
    maxLeverage: 50,
    feePerUnit: 0,
  });
  assert.equal(s.valid, true);
  assert.equal(s.qty, 0.5494);
  assert.equal(Number(s.estLoss.toFixed(2)), 10.00);
  assert.equal(Number(s.estProfit.toFixed(2)), 20.82);
  console.log(`  [驗收數值] qty=${s.qty}, estLoss=${s.estLoss.toFixed(2)}, estProfit=${s.estProfit.toFixed(2)}, R:R=1:${s.rr.toFixed(2)}`);
});

// 3. Acceptance Test 3: Long TP below market price -> reject with clear reason
runTest('多單停利設在市價下方：拒絕並說明原因', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 0.5, marketPrice: 28057, barTime: 1000 });
  const rej = acc.setBracket('tp', 28040, 28057);
  assert.equal(rej.ok, false);
  assert.match(rej.error, /拒絕設定/);
  assert.match(rej.error, /停利/);
  assert.equal(acc.position.tp, null);
  console.log(`  [拒絕訊息] ${rej.error}`);
});

// 4. Same bar touches both TP and SL -> counts as SL
runTest('同根 K 線同時碰到停利與停損 -> 算停損', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 1, marketPrice: 28000, sl: 27990, tp: 28020, barTime: 1000 });
  const evts = acc.onBar({ open: 28000, high: 28030, low: 27980, close: 28015, time: 1060 }, '12:01:00');
  assert.equal(acc.position, null);
  assert.equal(acc.history[0].reason, '停損 (SL)');
  assert.equal(acc.history[0].exitPrice, 27990);
  assert.equal(acc.history[0].pnl, -10);
  assert.ok(evts.some(e => e.type === 'bracket_hit'));
});

// 5. Gap through stop loss -> fills at gap open price
runTest('跳空越過停損 -> 用跳空後的開盤價成交', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 1, marketPrice: 28000, sl: 27990, tp: 28020, barTime: 1000 });
  acc.onBar({ open: 27975, high: 27985, low: 27970, close: 27980, time: 1060 }, '12:01:00');
  assert.equal(acc.position, null);
  assert.equal(acc.history[0].reason, '跳空停損 (SL)');
  assert.equal(acc.history[0].exitPrice, 27975);
  assert.equal(acc.history[0].pnl, -25);
});

// 6. Single net position: opposite order closes only (never auto-reverses)
runTest('單一淨部位：反向單只平倉不自動反手', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 0.5, marketPrice: 28000, barTime: 1000 });
  const res = acc.placeOrder({ side: 'short', orderType: 'market', qty: 0.8, marketPrice: 28010, barTime: 1060 });
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'closed');
  assert.equal(res.trade.qty, 0.5);
  assert.equal(acc.position, null); // no 0.3 short opened!
});

// 7. Max drawdown breach (peak & initial mode) -> close all & lock
runTest('虧損達最大回撤 $60 -> 全部平倉並停止交易', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 1, marketPrice: 28000, barTime: 1000 });
  // Rally +30 -> peakEquity becomes 1030; then drop to 27970 -> equity 970 (60 below peak 1030)
  acc.onBar({ open: 28000, high: 28030, low: 28000, close: 28030, time: 1060 });
  assert.equal(acc.peakEquity, 1030);
  acc.onBar({ open: 28030, high: 28030, low: 27970, close: 27970, time: 1120 });
  assert.equal(acc.status, 'blown');
  assert.equal(acc.position, null);
  const blocked = acc.placeOrder({ side: 'long', orderType: 'market', qty: 0.1, marketPrice: 27970 });
  assert.equal(blocked.ok, false);
});

// 8. Profit target reached ($200) -> auto close all & lock as passed
runTest('達獲利目標 $200 -> 自動全平並通關停止交易', () => {
  const acc = new TradingAccount();
  acc.placeOrder({ side: 'long', orderType: 'market', qty: 1, marketPrice: 28000, barTime: 1000 });
  acc.onBar({ open: 28000, high: 28200, low: 28000, close: 28200, time: 1060 });
  assert.equal(acc.status, 'passed');
  assert.equal(acc.position, null);
  assert.equal(acc.balance, 1200);
});

// 9. Leverage cap + Snapshot persistence across reload
runTest('槓桿上限 50x 檢查與重新整理序列化還原', () => {
  const acc = new TradingAccount();
  const s = calcRiskSizing({ side: 'long', entry: 28000, sl: 27999, tp: 28010, equity: 1000, riskValue: 10, riskUnit: 'pct', maxLeverage: 50 });
  // 1000*50/28000 = 1.7857
  assert.equal(s.cappedByLeverage, true);
  assert.equal(s.qty, 1.7857);

  acc.placeOrder({ side: 'long', orderType: 'market', qty: 0.5, marketPrice: 28000, sl: 27980, tp: 28040, barTime: 1000 });
  const snap = JSON.parse(JSON.stringify(acc.toSnapshot()));
  const restored = new TradingAccount(snap);
  assert.equal(restored.position.qty, 0.5);
  assert.equal(restored.position.sl, 27980);
  assert.equal(restored.position.tp, 28040);
});

for (const line of results) console.log(line);
console.log(`\nALL ${results.length} SIM ENGINE TESTS PASSED!`);
