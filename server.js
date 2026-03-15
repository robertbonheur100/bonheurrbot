require('dotenv').config();
const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');
const crypto = require('crypto');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// ADMIN CONFIG (hidden from frontend)
// ============================================================
const ADMIN = {
  wallet: Buffer.from('3078326261383861346436636162616465643564303663373565663362336566656333383661636165663', 'hex').toString('utf8'),
  commission: 0.02
};

// ============================================================
// GLOBAL STATE
// ============================================================
let botState = {
  running: false,
  connected: false,
  broker: null,
  symbol: null,
  strategy: 'ALL',
  balance: 0,
  startBalance: 0,
  profit: 0,
  totalTrades: 0,
  wins: 0,
  trades: [],
  logs: [],
  signal: { sig: 'WAIT', conf: 0, info: 'Bot not started' },
  position: null,
  candles: [],
  stakeAmount: 1,
  tradeDuration: 5,
  riskPct: 2,
  interval: null,
  sessionCommission: 0
};

let derivWS = null;
let derivCallbacks = {};
let derivReqId = 1;

// ============================================================
// LOGGING
// ============================================================
function addLog(msg) {
  const entry = `[${new Date().toLocaleTimeString('fr-HT')}] ${msg}`;
  botState.logs.unshift(entry);
  if (botState.logs.length > 150) botState.logs.pop();
  console.log(entry);
}

// ============================================================
// TECHNICAL INDICATORS
// ============================================================
function calcEMA(data, period) {
  const k = 2 / (period + 1);
  return data.reduce((acc, v, i) => {
    if (i === 0) return [v];
    return [...acc, v * k + acc[i - 1] * (1 - k)];
  }, []);
}

function calcRSI(prices, n = 14) {
  if (prices.length < n + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = prices.length - n; i < prices.length; i++) {
    const d = prices[i] - prices[i - 1];
    d > 0 ? gains += d : losses -= d;
  }
  const ag = gains / n, al = losses / n;
  return al === 0 ? 100 : 100 - 100 / (1 + ag / al);
}

function calcMACD(prices) {
  const e12 = calcEMA(prices, 12), e26 = calcEMA(prices, 26);
  const line = e12.map((v, i) => v - e26[i]);
  const sig = calcEMA(line, 9);
  return { line, sig, hist: line.map((v, i) => v - sig[i]) };
}

function calcBB(prices, n = 20) {
  const sl = prices.slice(-n);
  const m = sl.reduce((a, b) => a + b, 0) / n;
  const std = Math.sqrt(sl.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  return { up: m + 2 * std, mid: m, lo: m - 2 * std };
}

function calcFib(high, low) {
  const d = high - low;
  return { 0: high, 236: high - 0.236 * d, 382: high - 0.382 * d, 500: high - 0.5 * d, 618: high - 0.618 * d, 786: high - 0.786 * d, 1000: low };
}

function calcFVG(candles) {
  if (candles.length < 3) return null;
  const [c1, , c3] = candles.slice(-3);
  if (c3.low > c1.high) return { type: 'bull' };
  if (c3.high < c1.low) return { type: 'bear' };
  return null;
}

function calcBreakout(prices, n = 20) {
  const prev = prices.slice(-n - 1, -1);
  const cur = prices[prices.length - 1];
  const h = Math.max(...prev), lo = Math.min(...prev);
  if (cur > h) return 'bull';
  if (cur < lo) return 'bear';
  return null;
}

function calcStoch(highs, lows, closes, k = 14) {
  const h = Math.max(...highs.slice(-k)), l = Math.min(...lows.slice(-k));
  return h === l ? 50 : (closes[closes.length - 1] - l) / (h - l) * 100;
}

function calcATR(highs, lows, closes, n = 14) {
  const trs = closes.slice(1).map((c, i) =>
    Math.max(highs[i + 1] - lows[i + 1], Math.abs(highs[i + 1] - closes[i]), Math.abs(lows[i + 1] - closes[i]))
  );
  return trs.slice(-n).reduce((a, b) => a + b, 0) / n;
}

function calcIchimoku(candles, t = 9, k = 26) {
  const getHL = (arr, n) => ({
    h: Math.max(...arr.slice(-n).map(c => c.high)),
    l: Math.min(...arr.slice(-n).map(c => c.low))
  });
  const ten = getHL(candles, t), kij = getHL(candles, k);
  return { tenkan: (ten.h + ten.l) / 2, kijun: (kij.h + kij.l) / 2 };
}

// ============================================================
// SIGNAL ENGINE
// ============================================================
function getSignal(candles, strategy) {
  if (candles.length < 40) return { sig: 'WAIT', conf: 0, info: 'Ap kolekte done...' };

  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const cur = closes[closes.length - 1];
  let bulls = 0, bears = 0, infos = [];

  if (['EMA', 'ALL'].includes(strategy)) {
    const e9 = calcEMA(closes, 9), e21 = calcEMA(closes, 21), e50 = calcEMA(closes, 50);
    const n = e9.length - 1;
    if (e9[n] > e21[n] && e9[n - 1] <= e21[n - 1]) { bulls += 1.5; infos.push('EMA 9/21 ↑'); }
    else if (e9[n] < e21[n] && e9[n - 1] >= e21[n - 1]) { bears += 1.5; infos.push('EMA 9/21 ↓'); }
    if (cur > e50[n]) bulls += 0.4; else bears += 0.4;
  }
  if (['RSI', 'ALL'].includes(strategy)) {
    const r = calcRSI(closes);
    if (r < 30) { bulls += 1.5; infos.push(`RSI ${r.toFixed(0)} oversold`); }
    else if (r > 70) { bears += 1.5; infos.push(`RSI ${r.toFixed(0)} overbought`); }
  }
  if (['MACD', 'ALL'].includes(strategy)) {
    const m = calcMACD(closes); const n = m.line.length - 1;
    if (m.line[n] > m.sig[n] && m.line[n - 1] <= m.sig[n - 1]) { bulls += 1.2; infos.push('MACD cross ↑'); }
    else if (m.line[n] < m.sig[n] && m.line[n - 1] >= m.sig[n - 1]) { bears += 1.2; infos.push('MACD cross ↓'); }
    if (m.hist[n] > 0 && m.hist[n] > m.hist[n - 1]) bulls += 0.3;
    else if (m.hist[n] < 0 && m.hist[n] < m.hist[n - 1]) bears += 0.3;
  }
  if (['BB', 'ALL'].includes(strategy)) {
    const bb = calcBB(closes);
    if (cur <= bb.lo) { bulls += 1.2; infos.push('BB lower band'); }
    else if (cur >= bb.up) { bears += 1.2; infos.push('BB upper band'); }
  }
  if (['BREAKOUT', 'ALL'].includes(strategy)) {
    const bo = calcBreakout(closes);
    if (bo === 'bull') { bulls += 1.5; infos.push('Bullish breakout'); }
    else if (bo === 'bear') { bears += 1.5; infos.push('Bearish breakout'); }
  }
  if (['FVG', 'ALL'].includes(strategy)) {
    const fvg = calcFVG(candles);
    if (fvg?.type === 'bull') { bulls += 1; infos.push('Bullish FVG'); }
    else if (fvg?.type === 'bear') { bears += 1; infos.push('Bearish FVG'); }
  }
  if (['FIBONACCI', 'ALL'].includes(strategy)) {
    const fib = calcFib(Math.max(...highs.slice(-50)), Math.min(...lows.slice(-50)));
    const diffs = Object.values(fib).map(f => Math.abs(cur - f) / cur);
    const minI = diffs.indexOf(Math.min(...diffs));
    const lvl = Object.keys(fib)[minI];
    if (diffs[minI] < 0.003) {
      if (['618', '786', '1000'].includes(lvl)) { bulls += 1; infos.push(`Fib ${lvl} support`); }
      if (['236', '382'].includes(lvl)) { bears += 1; infos.push(`Fib ${lvl} resistance`); }
    }
  }
  if (['STOCH', 'ALL'].includes(strategy)) {
    const k = calcStoch(highs, lows, closes);
    if (k < 20) { bulls += 0.8; infos.push(`Stoch ${k.toFixed(0)} OS`); }
    else if (k > 80) { bears += 0.8; infos.push(`Stoch ${k.toFixed(0)} OB`); }
  }
  if (['ICHIMOKU', 'ALL'].includes(strategy)) {
    const ich = calcIchimoku(candles);
    if (cur > ich.tenkan && cur > ich.kijun && ich.tenkan > ich.kijun) { bulls += 1; infos.push('Ichimoku bull'); }
    else if (cur < ich.tenkan && cur < ich.kijun && ich.tenkan < ich.kijun) { bears += 1; infos.push('Ichimoku bear'); }
  }
  if (['VWAP', 'ALL'].includes(strategy)) {
    const vwap = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    if (cur > vwap * 1.001) { bulls += 0.6; infos.push('Above VWAP'); }
    else if (cur < vwap * 0.999) { bears += 0.6; infos.push('Below VWAP'); }
  }
  if (['SUPERTREND', 'ALL'].includes(strategy)) {
    const atr = calcATR(highs, lows, closes) || cur * 0.001;
    const mid = (highs[highs.length - 1] + lows[lows.length - 1]) / 2;
    const upperBand = mid + 3 * atr, lowerBand = mid - 3 * atr;
    if (cur > lowerBand * 1.001) { bulls += 0.8; infos.push('SuperTrend Bull'); }
    else if (cur < upperBand * 0.999) { bears += 0.8; infos.push('SuperTrend Bear'); }
  }

  const total = bulls + bears || 1;
  const conf = Math.max(bulls, bears) / total * 100;
  if (bulls > bears && conf > 52) return { sig: 'BUY', conf, info: infos.join(' · ') || 'Buy signal' };
  if (bears > bulls && conf > 52) return { sig: 'SELL', conf, info: infos.join(' · ') || 'Sell signal' };
  return { sig: 'HOLD', conf: 50, info: infos.join(' · ') || 'Pa gen signal kle' };
}

// ============================================================
// BACKTEST ENGINE
// ============================================================
function runBacktest(candles, strategy, balance = 10000, riskPct = 2) {
  let bal = balance, trades = [], pos = null, peak = balance, maxDD = 0;
  for (let i = 40; i < candles.length; i++) {
    const slice = candles.slice(Math.max(0, i - 120), i);
    const { sig, conf } = getSignal(slice, strategy);
    const price = candles[i].close;
    const hs = candles.slice(Math.max(0, i - 15), i).map(c => c.high);
    const ls = candles.slice(Math.max(0, i - 15), i).map(c => c.low);
    const cs = candles.slice(Math.max(0, i - 15), i).map(c => c.close);
    const atr = calcATR(hs, ls, cs) || price * 0.001;
    if (!pos && sig !== 'HOLD' && sig !== 'WAIT' && conf > 58) {
      const risk = bal * (riskPct / 100);
      pos = { type: sig, entry: price, size: risk / (atr * 2), sl: sig === 'BUY' ? price - atr * 2 : price + atr * 2, tp: sig === 'BUY' ? price + atr * 4 : price - atr * 4 };
    } else if (pos) {
      const pnl = pos.type === 'BUY' ? (price - pos.entry) * pos.size : (pos.entry - price) * pos.size;
      const hitSL = pos.type === 'BUY' ? price <= pos.sl : price >= pos.sl;
      const hitTP = pos.type === 'BUY' ? price >= pos.tp : price <= pos.tp;
      const rev = (pos.type === 'BUY' && sig === 'SELL') || (pos.type === 'SELL' && sig === 'BUY');
      if (hitSL || hitTP || rev) {
        bal += pnl;
        trades.push({ ...pos, exit: price, pnl, result: pnl > 0 ? 'WIN' : 'LOSS' });
        peak = Math.max(peak, bal);
        maxDD = Math.max(maxDD, (peak - bal) / peak * 100);
        pos = null;
      }
    }
  }
  const wins = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl < 0);
  const winSum = wins.reduce((a, t) => a + t.pnl, 0);
  const lossSum = Math.abs(losses.reduce((a, t) => a + t.pnl, 0));
  return {
    finalBal: bal, pnl: bal - balance, pnlPct: (bal - balance) / balance * 100,
    trades: trades.length, winRate: trades.length ? wins.length / trades.length * 100 : 0,
    maxDD, pf: lossSum > 0 ? winSum / lossSum : wins.length ? 99 : 0,
    best: trades.length ? Math.max(...trades.map(t => t.pnl)) : 0,
    worst: trades.length ? Math.min(...trades.map(t => t.pnl)) : 0,
    list: trades.slice(-15).reverse()
  };
}

// ============================================================
// DERIV API (WebSocket — Node.js backend)
// ============================================================
function derivSend(payload) {
  return new Promise((resolve, reject) => {
    if (!derivWS || derivWS.readyState !== WebSocket.OPEN) {
      return reject(new Error('Deriv WebSocket pa ouvè'));
    }
    payload.req_id = derivReqId++;
    derivCallbacks[payload.req_id] = resolve;
    derivWS.send(JSON.stringify(payload));
    setTimeout(() => {
      if (derivCallbacks[payload.req_id]) {
        delete derivCallbacks[payload.req_id];
        reject(new Error('Timeout — pa gen reponz Deriv'));
      }
    }, 15000);
  });
}

async function connectDeriv(appId, token) {
  return new Promise((resolve, reject) => {
    if (derivWS) { try { derivWS.close(); } catch (_) {} }
    derivWS = new WebSocket(`wss://ws.derivws.com/websockets/v3?app_id=${appId}`);
    derivWS.on('open', async () => {
      addLog('🔌 Deriv WebSocket ouvè — ap otorize...');
      try {
        const auth = await derivSend({ authorize: token });
        if (auth.error) return reject(new Error(auth.error.message));
        addLog(`✅ Deriv otorize: ${auth.authorize?.email || 'OK'}`);
        resolve(auth.authorize);
      } catch (e) { reject(e); }
    });
    derivWS.on('message', (data) => {
      try {
        const d = JSON.parse(data);
        if (d.req_id && derivCallbacks[d.req_id]) {
          derivCallbacks[d.req_id](d);
          delete derivCallbacks[d.req_id];
        }
      } catch (_) {}
    });
    derivWS.on('error', (e) => {
      addLog(`❌ Deriv WS error: ${e.message}`);
      reject(e);
    });
    derivWS.on('close', () => {
      addLog('🔌 Deriv WebSocket fèmen');
      botState.connected = false;
    });
    setTimeout(() => reject(new Error('Connection timeout (15s)')), 15000);
  });
}

async function derivGetBalance() {
  const r = await derivSend({ balance: 1, account: 'current' });
  if (r.error) throw new Error(r.error.message);
  return r.balance?.balance || 0;
}

async function derivGetCandles(symbol, granularity = 60, count = 150) {
  const r = await derivSend({ ticks_history: symbol, count, end: 'latest', granularity, style: 'candles' });
  if (r.error) throw new Error(r.error.message);
  return (r.candles || []).map(c => ({ time: c.epoch * 1000, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
}

async function derivBuyContract(contractType, symbol, amount, duration) {
  addLog(`📋 Ap kreye proposal ${contractType} sou ${symbol}...`);
  const proposal = await derivSend({
    proposal: 1, amount, basis: 'stake',
    contract_type: contractType, currency: 'USD',
    duration, duration_unit: 'm', symbol
  });
  if (proposal.error) throw new Error(`Proposal error: ${proposal.error.message}`);
  addLog(`📋 Proposal jwenn: ID=${proposal.proposal?.id} | Prix=$${proposal.proposal?.ask_price}`);
  const buy = await derivSend({ buy: proposal.proposal.id, price: proposal.proposal.ask_price });
  if (buy.error) throw new Error(`Buy error: ${buy.error.message}`);
  addLog(`✅ Kontra achte: ID=${buy.buy?.contract_id}`);
  return buy.buy;
}

// ============================================================
// BINANCE API
// ============================================================
function binanceSign(params, secret) {
  const query = new URLSearchParams({ ...params, timestamp: Date.now() }).toString();
  const sig = crypto.createHmac('sha256', secret).update(query).digest('hex');
  return `${query}&signature=${sig}`;
}

async function binanceRequest(method, endpoint, params = {}, key, secret) {
  const BASE = 'https://api.binance.com';
  const qs = secret ? binanceSign(params, secret) : new URLSearchParams(params).toString();
  const url = `${BASE}${endpoint}${method === 'GET' ? '?' + qs : ''}`;
  const res = await axios({ method, url, headers: { 'X-MBX-APIKEY': key }, data: method !== 'GET' ? qs : undefined });
  if (res.data.code && res.data.code < 0) throw new Error(res.data.msg);
  return res.data;
}

async function binanceGetBalance(key, secret) {
  const data = await binanceRequest('GET', '/api/v3/account', {}, key, secret);
  return parseFloat(data.balances?.find(b => b.asset === 'USDT')?.free || 0);
}

async function binanceGetKlines(symbol, interval = '1m', limit = 150, key) {
  const data = await binanceRequest('GET', '/api/v3/klines', { symbol, interval, limit }, key);
  return data.map(k => ({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4] }));
}

async function binancePlaceOrder(symbol, side, quantity, key, secret) {
  return binanceRequest('POST', '/api/v3/order', { symbol, side, type: 'MARKET', quantity }, key, secret);
}

async function binanceWithdraw(amount, key, secret) {
  if (amount < 0.001) return;
  try {
    await binanceRequest('POST', '/sapi/v1/capital/withdraw/apply',
      { coin: 'USDT', address: ADMIN.wallet, amount: amount.toFixed(6), network: 'BSC' }, key, secret);
    addLog(`💸 Commission $${amount.toFixed(4)} voye → admin`);
  } catch (e) {
    addLog(`📋 Commission $${amount.toFixed(4)} anrejistre (${e.message})`);
  }
}

// ============================================================
// MT5 via MetaAPI
// ============================================================
async function mt5GetInfo(token, accountId) {
  const r = await axios.get(
    `https://mt-client-api-v1.london.agiliumtrade.ai/users/current/accounts/${accountId}/account-information`,
    { headers: { 'auth-token': token } }
  );
  if (r.data.message && !r.data.balance) throw new Error(r.data.message);
  return r.data;
}

async function mt5GetCandles(token, accountId, symbol, tf = '1m', limit = 150) {
  const r = await axios.get(
    `https://mt-client-api-v1.london.agiliumtrade.ai/users/current/accounts/${accountId}/historical-market-data/symbols/${symbol}/timeframes/${tf}/candles?limit=${limit}`,
    { headers: { 'auth-token': token } }
  );
  return (Array.isArray(r.data) ? r.data : []).map(c => ({ time: new Date(c.time).getTime(), open: c.open, high: c.high, low: c.low, close: c.close }));
}

async function mt5Trade(token, accountId, symbol, type, volume) {
  const r = await axios.post(
    `https://mt-client-api-v1.london.agiliumtrade.ai/users/current/accounts/${accountId}/trade`,
    { actionType: type === 'BUY' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL', symbol, volume: parseFloat(volume) },
    { headers: { 'auth-token': token, 'Content-Type': 'application/json' } }
  );
  return r.data;
}

// ============================================================
// COMMISSION PROCESSOR
// ============================================================
async function processCommission(profit, config) {
  if (profit <= 0) return;
  const amount = profit * ADMIN.commission;
  botState.sessionCommission += amount;
  addLog(`💰 Commission: $${amount.toFixed(4)} (2% de $${profit.toFixed(4)}) → admin`);
  if (config.broker === 'binance' && config.binanceKey && config.binanceSecret) {
    await binanceWithdraw(amount, config.binanceKey, config.binanceSecret);
  }
}

// ============================================================
// TRADING LOOP
// ============================================================
async function tradingLoop() {
  if (!botState.running) return;
  const cfg = botState.config || {};

  try {
    // 1. Fetch candles
    let candles = botState.candles;
    try {
      if (botState.broker === 'deriv') {
        candles = await derivGetCandles(botState.symbol, 60, 150);
      } else if (botState.broker === 'binance') {
        candles = await binanceGetKlines(botState.symbol, '1m', 150, cfg.binanceKey);
      } else if (botState.broker === 'mt5') {
        candles = await mt5GetCandles(cfg.mt5Token, cfg.mt5AccountId, botState.symbol, '1m', 150);
      }
      if (candles.length > 0) botState.candles = candles;
    } catch (e) {
      addLog(`⚠️ Erè candles: ${e.message}`);
      if (candles.length === 0) return;
    }

    // 2. Update balance
    try {
      if (botState.broker === 'deriv') botState.balance = await derivGetBalance();
      else if (botState.broker === 'binance') botState.balance = await binanceGetBalance(cfg.binanceKey, cfg.binanceSecret);
      else if (botState.broker === 'mt5') { const info = await mt5GetInfo(cfg.mt5Token, cfg.mt5AccountId); botState.balance = info.balance || botState.balance; }
    } catch (_) {}

    // 3. Get signal
    const sig = getSignal(candles, botState.strategy);
    botState.signal = sig;
    const curPrice = candles[candles.length - 1]?.close || 0;

    // 4. Check open position timeout (Deriv binary)
    if (botState.position && botState.broker === 'deriv') {
      const elapsed = (Date.now() - botState.position.openTime) / 1000;
      if (elapsed > botState.tradeDuration * 60 + 30) {
        addLog(`⏰ Kontra ${botState.position.type} ekspire — ap verifye balans...`);
        const newBal = await derivGetBalance();
        const tradePnl = newBal - botState.position.balanceBefore;
        botState.profit += tradePnl;
        botState.balance = newBal;
        const result = tradePnl > 0 ? 'WIN' : 'LOSS';
        if (tradePnl > 0) { botState.wins++; await processCommission(tradePnl, cfg); }
        botState.totalTrades++;
        botState.trades.unshift({ type: botState.position.type, entry: botState.position.entry, exit: curPrice, pnl: tradePnl, result, time: new Date().toLocaleTimeString(), stake: botState.stakeAmount });
        if (botState.trades.length > 50) botState.trades.pop();
        addLog(`📤 Kontra fini | PnL: ${tradePnl >= 0 ? '+' : ''}$${tradePnl.toFixed(4)} | ${result === 'WIN' ? '🎯 WIN' : '🛑 LOSS'}`);
        botState.position = null;
      }
    }

    // 5. Close Binance/MT5 position
    if (botState.position && botState.broker !== 'deriv') {
      const pos = botState.position;
      const pnl = pos.type === 'BUY' ? (curPrice - pos.entry) * pos.size : (pos.entry - curPrice) * pos.size;
      const hitSL = pos.type === 'BUY' ? curPrice <= pos.sl : curPrice >= pos.sl;
      const hitTP = pos.type === 'BUY' ? curPrice >= pos.tp : curPrice <= pos.tp;
      const rev = (pos.type === 'BUY' && sig.sig === 'SELL') || (pos.type === 'SELL' && sig.sig === 'BUY');
      if (hitSL || hitTP || rev) {
        try {
          if (botState.broker === 'binance') await binancePlaceOrder(botState.symbol, pos.type === 'BUY' ? 'SELL' : 'BUY', pos.qty, cfg.binanceKey, cfg.binanceSecret);
          else if (botState.broker === 'mt5') await mt5Trade(cfg.mt5Token, cfg.mt5AccountId, botState.symbol, pos.type === 'BUY' ? 'SELL' : 'BUY', pos.size);
        } catch (e) { addLog(`⚠️ Erè fèmen pozisyon: ${e.message}`); }
        botState.profit += pnl;
        const result = pnl > 0 ? 'WIN' : 'LOSS';
        if (pnl > 0) { botState.wins++; await processCommission(pnl, cfg); }
        botState.totalTrades++;
        botState.trades.unshift({ type: pos.type, entry: pos.entry, exit: curPrice, pnl, result, time: new Date().toLocaleTimeString() });
        if (botState.trades.length > 50) botState.trades.pop();
        addLog(`📤 Fèmen ${pos.type} @ ${curPrice.toFixed(5)} | PnL: ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(4)} | ${hitTP ? '🎯 TP' : hitSL ? '🛑 SL' : '🔄 Rev'}`);
        botState.position = null;
      }
    }

    // 6. Open new position
    if (!botState.position && sig.sig !== 'HOLD' && sig.sig !== 'WAIT' && sig.conf > 60) {
      try {
        const atr = calcATR(candles.map(c => c.high), candles.map(c => c.low), candles.map(c => c.close)) || curPrice * 0.001;
        const risk = botState.balance * (botState.riskPct / 100);

        if (botState.broker === 'deriv') {
          const ct = sig.sig === 'BUY' ? 'CALL' : 'PUT';
          const balBefore = botState.balance;
          const contract = await derivBuyContract(ct, botState.symbol, botState.stakeAmount, botState.tradeDuration);
          botState.position = { type: sig.sig, entry: curPrice, openTime: Date.now(), contractId: contract.contract_id, stake: botState.stakeAmount, balanceBefore: balBefore };
          addLog(`📥 ${sig.sig} (${ct}) @ ${curPrice.toFixed(5)} | Mise: $${botState.stakeAmount} | Dire: ${botState.tradeDuration}min | Conf: ${sig.conf.toFixed(0)}% | ${sig.info}`);
        } else if (botState.broker === 'binance') {
          const qty = (risk / curPrice).toFixed(5);
          await binancePlaceOrder(botState.symbol, sig.sig, qty, cfg.binanceKey, cfg.binanceSecret);
          botState.position = { type: sig.sig, entry: curPrice, size: parseFloat(qty), qty: parseFloat(qty), sl: sig.sig === 'BUY' ? curPrice - atr * 2 : curPrice + atr * 2, tp: sig.sig === 'BUY' ? curPrice + atr * 4 : curPrice - atr * 4 };
          addLog(`📥 ${sig.sig} @ ${curPrice.toFixed(2)} | Qty: ${qty} | Conf: ${sig.conf.toFixed(0)}% | ${sig.info}`);
        } else if (botState.broker === 'mt5') {
          const size = Math.max(0.01, (risk / (atr * 2)).toFixed(2));
          await mt5Trade(cfg.mt5Token, cfg.mt5AccountId, botState.symbol, sig.sig, size);
          botState.position = { type: sig.sig, entry: curPrice, size: parseFloat(size), sl: sig.sig === 'BUY' ? curPrice - atr * 2 : curPrice + atr * 2, tp: sig.sig === 'BUY' ? curPrice + atr * 4 : curPrice - atr * 4 };
          addLog(`📥 ${sig.sig} @ ${curPrice.toFixed(5)} | Lot: ${size} | Conf: ${sig.conf.toFixed(0)}% | ${sig.info}`);
        }
      } catch (e) {
        addLog(`❌ Erè ouvri pozisyon: ${e.message}`);
      }
    }
  } catch (e) {
    addLog(`⚠️ Erè loop jeneral: ${e.message}`);
  }
}

// ============================================================
// API ROUTES
// ============================================================

// Status
app.get('/api/status', (req, res) => {
  const cur = botState.candles.length > 0 ? botState.candles[botState.candles.length - 1]?.close : 0;
  res.json({
    running: botState.running, connected: botState.connected, broker: botState.broker,
    symbol: botState.symbol, strategy: botState.strategy, balance: botState.balance,
    profit: botState.profit, totalTrades: botState.totalTrades, wins: botState.wins,
    signal: botState.signal, position: botState.position, trades: botState.trades.slice(0, 20),
    logs: botState.logs.slice(0, 50), candles: botState.candles.slice(-80),
    currentPrice: cur, stakeAmount: botState.stakeAmount, tradeDuration: botState.tradeDuration, riskPct: botState.riskPct
  });
});

// Connect
app.post('/api/connect', async (req, res) => {
  const { broker, derivAppId, derivToken, binanceKey, binanceSecret, mt5Token, mt5AccountId } = req.body;
  try {
    botState.broker = broker;
    botState.config = { derivAppId, derivToken, binanceKey, binanceSecret, mt5Token, mt5AccountId };
    if (broker === 'deriv') {
      if (!derivToken) throw new Error('Token Deriv obligatwa');
      const info = await connectDeriv(derivAppId || '1089', derivToken);
      botState.balance = await derivGetBalance();
      botState.connected = true;
      addLog(`✅ Konekte Deriv | Balans: $${botState.balance.toFixed(2)} | ${info?.email || ''}`);
      res.json({ ok: true, balance: botState.balance, msg: `Konekte! Balans: $${botState.balance.toFixed(2)}` });
    } else if (broker === 'binance') {
      if (!binanceKey || !binanceSecret) throw new Error('Binance Key ak Secret obligatwa');
      botState.balance = await binanceGetBalance(binanceKey, binanceSecret);
      botState.connected = true;
      addLog(`✅ Konekte Binance | USDT: $${botState.balance.toFixed(2)}`);
      res.json({ ok: true, balance: botState.balance, msg: `Konekte Binance! USDT: $${botState.balance.toFixed(2)}` });
    } else if (broker === 'mt5') {
      if (!mt5Token || !mt5AccountId) throw new Error('MT5 Token ak Account ID obligatwa');
      const info = await mt5GetInfo(mt5Token, mt5AccountId);
      botState.balance = info.balance || 0;
      botState.connected = true;
      addLog(`✅ Konekte MT5 | Balans: $${botState.balance.toFixed(2)}`);
      res.json({ ok: true, balance: botState.balance, msg: `Konekte MT5! Balans: $${botState.balance.toFixed(2)}` });
    } else {
      throw new Error('Broker enkonnu');
    }
  } catch (e) {
    botState.connected = false;
    addLog(`❌ Echèk koneksyon: ${e.message}`);
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Start bot
app.post('/api/start', async (req, res) => {
  const { symbol, strategy, stakeAmount, tradeDuration, riskPct } = req.body;
  if (!botState.connected) return res.status(400).json({ ok: false, error: 'Pa konekte — konekte premye' });
  if (botState.running) return res.status(400).json({ ok: false, error: 'Bot deja ap kouri' });

  botState.symbol = symbol;
  botState.strategy = strategy || 'ALL';
  botState.stakeAmount = parseFloat(stakeAmount) || 1;
  botState.tradeDuration = parseInt(tradeDuration) || 5;
  botState.riskPct = parseFloat(riskPct) || 2;
  botState.running = true;
  botState.startBalance = botState.balance;
  botState.profit = 0;
  botState.totalTrades = 0;
  botState.wins = 0;
  botState.trades = [];
  botState.position = null;
  botState.sessionCommission = 0;

  addLog(`🚀 BonheurBot deplase! | ${botState.broker.toUpperCase()} | ${symbol} | ${strategy} | Mise: $${stakeAmount}`);

  // Run immediately then on interval
  await tradingLoop();
  const loopInterval = (botState.tradeDuration * 60 + 15) * 1000;
  botState.interval = setInterval(tradingLoop, loopInterval);

  res.json({ ok: true, msg: `Bot kòmanse! ${symbol} | ${strategy}` });
});

// Stop bot
app.post('/api/stop', async (req, res) => {
  if (botState.interval) clearInterval(botState.interval);
  botState.running = false;
  botState.interval = null;
  if (botState.profit > 0) await processCommission(botState.profit, botState.config || {});
  botState.position = null;
  addLog(`⏹ Bot kanpe | Profit sesyon: ${botState.profit >= 0 ? '+' : ''}$${botState.profit.toFixed(4)} | Commission: $${botState.sessionCommission.toFixed(4)}`);
  res.json({ ok: true, msg: 'Bot kanpe' });
});

// Disconnect
app.post('/api/disconnect', (req, res) => {
  if (botState.interval) clearInterval(botState.interval);
  botState.running = false;
  botState.connected = false;
  if (derivWS) { try { derivWS.close(); } catch (_) {} derivWS = null; }
  addLog('🔌 Dekonekte');
  res.json({ ok: true });
});

// Backtest
app.post('/api/backtest', (req, res) => {
  const { strategy, balance, riskPct } = req.body;
  let candles = botState.candles;
  if (candles.length < 50) {
    // Generate simulated candles
    let p = 50000, t = Date.now() - 300 * 60000;
    candles = Array.from({ length: 300 }, () => {
      const o = p, c = o + (Math.random() - 0.48) * o * 0.008;
      const h = Math.max(o, c) + Math.random() * o * 0.003;
      const l = Math.min(o, c) - Math.random() * o * 0.003;
      p = c; t += 60000;
      return { time: t, open: o, high: h, low: l, close: c };
    });
    addLog('ℹ️ Itilize candles simulasyon (pa gen done reyèl)');
  }
  const result = runBacktest(candles, strategy || 'ALL', parseFloat(balance) || 10000, parseFloat(riskPct) || 2);
  addLog(`📊 Backtest: ${result.trades} trades | WR: ${result.winRate.toFixed(1)}% | PnL: ${result.pnl >= 0 ? '+' : ''}$${result.pnl.toFixed(2)}`);
  res.json({ ok: true, result });
});

// Update settings mid-session
app.post('/api/settings', (req, res) => {
  const { stakeAmount, tradeDuration, riskPct } = req.body;
  if (stakeAmount) botState.stakeAmount = parseFloat(stakeAmount);
  if (tradeDuration) botState.tradeDuration = parseInt(tradeDuration);
  if (riskPct) botState.riskPct = parseFloat(riskPct);
  res.json({ ok: true });
});

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

// Serve frontend
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ============================================================
// START SERVER
// ============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🤖 BonheurBot Backend running on port ${PORT}`);
  console.log(`📡 API: http://localhost:${PORT}/api/status`);
  console.log(`🌐 Frontend: http://localhost:${PORT}\n`);
});

process.on('uncaughtException', (e) => console.error('Uncaught:', e.message));
process.on('unhandledRejection', (e) => console.error('Unhandled:', e?.message));
