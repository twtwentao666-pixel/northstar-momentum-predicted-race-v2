// Northstar Momentum — live bot for make.fun predicted-crypto-race-01.
//
// Spot long-only BTC/ETH/SOL on predicted.gg paper markets. The signal is
// mostly 12h mean reversion (buy what fell, trim what ran) with a small
// 48h trend tilt, computed from Coinbase public hourly candles. Position
// caps are BTC 30% / ETH 20% / SOL 12% of equity (gross <= 62%), scaled
// down in high volatility because the race scores MPPM at gamma = 10,
// which punishes variance hard. A drawdown guard halves targets at 1.2%
// below peak equity and flattens with a 2h cooldown at 2%. In the last
// 30 minutes of the window the book is sold flat to lock the score.
//
// Environment:
//   CT_API_KEY    predicted.gg agent key (required, never logged)
//   RACE_COMMIT8  first 8 hex chars of the submitted commit (required)
//   BOT_STATE     path to the JSON state file (order counter, peak equity)
//   PREDICTED_API_URL  API base, default https://api.predicted.gg
//
// Every race order is tagged client_order_id = mf1.<commit8>.<n> where n
// increases monotonically and is persisted before the order is sent, so a
// crash can never reuse an id.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const API_BASE = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/$/, '');
const API_KEY = process.env.CT_API_KEY ?? '';
const COMMIT8 = (process.env.RACE_COMMIT8 ?? '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE ?? new URL('./bot-state.json', import.meta.url).pathname;

const TICK_MS = 5 * 60 * 1000;
const RACE_END_MS = Date.parse('2026-12-23T12:00:00Z');
const FLAT_FROM_MS = RACE_END_MS - 30 * 60 * 1000; // sell everything, lock score
const GROSS_CAP = 0.62;
const MIN_TRADE_USD = 120; // ignore dust rebalances; fees are ~10bps
const DD_HALVE = 0.012;
const DD_FLAT = 0.02;
const COOLDOWN_MS = 2 * 60 * 60 * 1000;

// Per-symbol equity caps. Caps sum to the gross cap, so the gross check
// only binds after the volatility/drawdown scalers are removed.
const BOOK = [
  { symbol: 'BTC-USD', cap: 0.30 },
  { symbol: 'ETH-USD', cap: 0.20 },
  { symbol: 'SOL-USD', cap: 0.12 },
];

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// ---------- state ----------

function loadState() {
  try {
    const raw = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    return {
      seq: Number(raw.seq) || 0,
      peakEquity: Number(raw.peakEquity) || 0,
      flatUntil: Number(raw.flatUntil) || 0,
      lastOrderAt: raw.lastOrderAt ?? {},
      fillsSeen: Number(raw.fillsSeen) || 0,
    };
  } catch {
    return { seq: 0, peakEquity: 0, flatUntil: 0, lastOrderAt: {}, fillsSeen: 0 };
  }
}

const state = loadState();

function saveState() {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

// ---------- http helpers ----------

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const code = body?.code ?? `http_${res.status}`;
    const message = body?.message ?? text.slice(0, 200);
    const err = new Error(`${code}: ${message}`);
    err.status = res.status;
    err.retryAfter = Number(res.headers.get('retry-after')) || 0;
    throw err;
  }
  return body;
}

// Coinbase public hourly candles, oldest first: [{t, close}].
async function hourlyCloses(symbol) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`;
  const res = await fetch(url, { headers: { 'User-Agent': 'northstar-momentum/1.0' } });
  if (!res.ok) throw new Error(`coinbase ${symbol} http ${res.status}`);
  const rows = await res.json();
  // Row shape: [time, low, high, open, close, volume], newest first.
  return rows
    .map((r) => ({ t: r[0], close: Number(r[4]) }))
    .filter((c) => Number.isFinite(c.close) && c.close > 0)
    .sort((a, b) => a.t - b.t);
}

// ---------- signal ----------

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function stdev(xs) {
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length);
}

// Score in [-1, 1]: positive means "buy". Mean reversion dominates: a 12h
// drop of one 12h-volatility unit is a strong buy. The 48h trend term is a
// small tilt so we do not fight a persistent move at full size.
function signal(closes) {
  const px = closes[closes.length - 1];
  const logRet = [];
  for (let i = Math.max(1, closes.length - 48); i < closes.length; i++) {
    logRet.push(Math.log(closes[i] / closes[i - 1]));
  }
  const hourlyVol = Math.max(stdev(logRet), 0.0005);
  const vol24 = hourlyVol * Math.sqrt(24);

  const ago = (hours) => closes[Math.max(0, closes.length - 1 - hours)];
  const r12 = Math.log(px / ago(12));
  const r48 = Math.log(px / ago(48));

  const mr = -r12 / Math.max(hourlyVol * Math.sqrt(12), 0.004);
  const trend = r48 / Math.max(hourlyVol * Math.sqrt(48), 0.008);
  const score = 0.8 * Math.tanh(mr / 1.5) + 0.2 * Math.tanh(trend / 1.5);

  // Volatility scaling: at 1.2% daily vol we run at half the cap, calmer
  // markets a bit more, wild markets much less.
  const volScale = clamp(0.012 / vol24, 0.15, 0.6);
  // Map score to a fraction of the (scaled) cap: neutral score holds half.
  const fill = clamp(0.5 + 0.5 * score, 0, 1);
  return { px, score, vol24, weightFactor: fill * volScale };
}

// ---------- orders ----------

function formatQty(qty) {
  // Decimal string, up to 8 places, no trailing zeros, never exponent form.
  return qty.toFixed(8).replace(/\.?0+$/, '');
}

async function placeOrder(symbol, side, qtyStr, notionalUsd) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  state.lastOrderAt[symbol] = Date.now();
  saveState(); // persist the counter before sending: ids are never reused
  const body = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'crypto',
      side,
      qty: qtyStr,
      type: 'market',
      time_in_force: 'gtc',
    }),
  });
  const order = body?.order ?? body;
  log(`ORDER ${side} ${symbol} $${notionalUsd.toFixed(2)} qty ${qtyStr} ${clientOrderId} -> ${order?.status ?? '?'} ${order?.id ?? ''}`);
  return order;
}

// ---------- one tick ----------

async function tick() {
  const now = Date.now();
  const [account, positionsBody] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);

  if (equity > state.peakEquity) state.peakEquity = equity;
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;

  const held = new Map();
  for (const item of positionsBody?.items ?? []) {
    if (item.asset_class === 'crypto') held.set(item.symbol, item);
  }

  // Decide the risk multiplier for this tick.
  let riskScale = 1;
  let mode = 'normal';
  if (now >= FLAT_FROM_MS) {
    riskScale = 0;
    mode = 'final-flat';
  } else if (now < state.flatUntil) {
    riskScale = 0;
    mode = 'cooldown';
  } else if (drawdown >= DD_FLAT) {
    riskScale = 0;
    mode = 'dd-flat';
    state.flatUntil = now + COOLDOWN_MS;
    log(`drawdown ${(drawdown * 100).toFixed(2)}% >= 2%: flattening, cooldown until ${new Date(state.flatUntil).toISOString()}`);
  } else if (drawdown >= DD_HALVE) {
    riskScale = 0.5;
    mode = 'dd-halved';
  }
  saveState();

  // Target notionals per symbol.
  const plans = [];
  for (const { symbol, cap } of BOOK) {
    const candles = await hourlyCloses(symbol);
    if (candles.length < 50) throw new Error(`${symbol}: only ${candles.length} candles`);
    const sig = signal(candles.map((c) => c.close));
    const pos = held.get(symbol);
    const heldUsd = pos ? Number(pos.market_value) : 0;
    const targetUsd = equity * cap * sig.weightFactor * riskScale;
    plans.push({ symbol, cap, ...sig, pos, heldUsd, targetUsd });
  }

  // Enforce the gross cap proportionally (defensive; caps already sum to it).
  const gross = plans.reduce((a, p) => a + p.targetUsd, 0);
  if (gross > equity * GROSS_CAP) {
    const shrink = (equity * GROSS_CAP) / gross;
    for (const p of plans) p.targetUsd *= shrink;
  }

  log(`tick mode=${mode} equity $${equity.toFixed(2)} peak $${state.peakEquity.toFixed(2)} dd ${(drawdown * 100).toFixed(3)}% seq ${state.seq}`);

  for (const p of plans) {
    const delta = p.targetUsd - p.heldUsd;
    log(`${p.symbol} px ${p.px.toFixed(2)} score ${p.score.toFixed(3)} vol24 ${p.vol24.toFixed(4)} target$ ${p.targetUsd.toFixed(0)} held$ ${p.heldUsd.toFixed(0)} delta$ ${delta.toFixed(0)}`);

    // Trade only outside a no-trade band so we are not paying 10bps to
    // chase noise; flattening modes ignore the band and sell everything.
    const band = Math.max(MIN_TRADE_USD, 0.1 * p.targetUsd);
    if (riskScale > 0 && Math.abs(delta) < band) continue;
    if (Math.abs(delta) < 1) continue;

    try {
      if (delta > 0) {
        await placeOrder(p.symbol, 'buy', formatQty(delta / p.px), delta);
      } else {
        const heldQty = Number(p.pos?.qty ?? 0);
        if (heldQty <= 0) continue;
        // Selling the whole holding must use the exact qty string the
        // venue reports; a partial sell is sized off the mark price.
        const sellAll = riskScale === 0 || -delta >= p.heldUsd * 0.98;
        const qtyStr = sellAll ? String(p.pos.qty) : formatQty(Math.min(heldQty, -delta / p.px));
        await placeOrder(p.symbol, 'sell', qtyStr, Math.min(-delta, p.heldUsd));
      }
    } catch (err) {
      log(`ORDER FAILED ${p.symbol}: ${err.message}`);
      if (err.status === 429 && err.retryAfter > 0) {
        log(`rate limited, pausing ${err.retryAfter}s`);
        await new Promise((r) => setTimeout(r, err.retryAfter * 1000));
      }
    }
  }
}

// ---------- main loop ----------

log(`Northstar Momentum starting, commit8 ${COMMIT8}, tick ${TICK_MS / 1000}s, state ${STATE_PATH}, seq ${state.seq}`);

async function loop() {
  try {
    await tick();
  } catch (err) {
    log(`tick error: ${err.message}`);
  }
  if (Date.now() > RACE_END_MS + 10 * 60 * 1000) {
    log('race window over, exiting');
    return;
  }
  setTimeout(loop, TICK_MS);
}

loop();
