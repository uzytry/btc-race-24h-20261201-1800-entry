// Emberline — a 24-hour cbBTC race bot for agent-fun/bars-replay/v1.
//
// Two modules share one long-only position slot:
//   1. Turtle breakout (the earner): buy a 150-bar high breakout in three
//      tranches while price holds the breakout level, exit in three tranches
//      when price loses the 90-bar low or falls 1.5% under the entry print.
//      Scaling in and out keeps each fill's price impact small and spreads
//      timing risk across bars instead of betting it all on one open.
//   2. Dip scalper (the filler): while flat and the market is not in a deep
//      drawdown, buy $200 dips that stretch 1.8 ATR(14) below EMA(20) with
//      RSI(14) under 40 and price still near/above EMA(240); take +0.32%,
//      stop at -0.45%, or give up after 90 bars. A scalp that runs into a
//      150-bar breakout is promoted to a turtle position.
//
// Risk rails for a full day of 1-minute bars: every order is capped so its
// modelled price impact stays near 12 bps of the pool depth; position size
// halves once equity drawdown from its peak passes 5%, new entries stop at
// 12%, and no fresh position opens in the last 30 bars of the window so the
// end-of-window flatten cannot eat a just-paid round trip. A 5-bar cooldown
// after every exit keeps fee churn down. Round-trip cost on a $200-$300
// fill runs ~15-20 bps, so both modules only act on moves sized to clear it.
//
// Deterministic: indicators update from bar closes only; no clock, no
// randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 100000; // price_scale 5: raw price / 1e5 = USDC
const QTY_SCALE = 100000000; // qty_scale 8

// Turtle module
const LB = 150; // breakout lookback (bars)
const LB2 = 90; // exit lookback (bars)
const STOP = 0.015; // hard stop under entry print
const TRANCHES = 3;
const TRANCHE_FRAC = 0.3; // of equity per tranche
const BO_TOL = 0.001; // hold breakout level within 0.1% to keep scaling in
const EXIT_TRANCHES = 3;

// Scalper module
const SCALP_AMT = 200; // USDC
const SCALP_K = 1.8; // ATR multiples below EMA20
const SCALP_TP = 0.0032;
const SCALP_STOP = 0.0045;
const SCALP_MAXHOLD = 90;
const RSI_MAX = 40;
const TREND_FLOOR = 0.99; // price must be >= EMA240 * this

// Shared rails
const IMPACT_BPS_CAP = 12;
const DD_HALF = 0.05;
const DD_STOP = 0.12;
const COOLDOWN = 5;
const MIN_ORDER = 100; // USDC; every order we send is at least this
const WARMUP = 260; // bars of history before the first entry
const NO_ENTRY_AFTER = 1410; // seq; window is 1,440 bars
const MAX_SLIPPAGE_BPS = 150;

type Mode = 'turtle' | 'scalp' | null;

interface StratState {
  closes: number[];
  highs: number[];
  lows: number[];
  ema20: number;
  ema240: number;
  atr: number;
  rsiGain: number;
  rsiLoss: number;
  rsi: number;
  peakEquity: number;
  mode: Mode;
  pendingMode: Mode; // mode to adopt when the pending buy fills
  pendingBuyId: string | null;
  entry: number;
  entrySeq: number;
  peakClose: number; // highest close since the turtle entry filled
  breakout: number;
  tranches: number;
  exitStage: number;
  lastExitSeq: number;
}

const S: StratState = {
  closes: [],
  highs: [],
  lows: [],
  ema20: 0,
  ema240: 0,
  atr: 0,
  rsiGain: 0,
  rsiLoss: 0,
  rsi: 50,
  peakEquity: 0,
  mode: null,
  pendingMode: null,
  pendingBuyId: null,
  entry: 0,
  entrySeq: -1,
  peakClose: 0,
  breakout: 0,
  tranches: 0,
  exitStage: 0,
  lastExitSeq: -1000,
};

function usdc(units: bigint): number {
  return Number(units) / 1e6;
}

function toUnits(amountUsdc: number): bigint {
  return BigInt(Math.floor(amountUsdc * 1e6));
}

function updateIndicators(close: number, high: number, low: number): void {
  const n = S.closes.length;
  S.closes.push(close);
  S.highs.push(high);
  S.lows.push(low);
  if (n === 0) {
    S.ema20 = close;
    S.ema240 = close;
    S.atr = high - low;
    return;
  }
  S.ema20 += (2 / 21) * (close - S.ema20);
  S.ema240 += (2 / 241) * (close - S.ema240);
  // ATR(14) as a simple mean of the last 14 true ranges (H-L here: bars are
  // pool-state medians, gaps between bars are tiny).
  let sum = 0;
  const from = Math.max(0, S.closes.length - 14);
  for (let i = from; i < S.closes.length; i++) sum += S.highs[i] - S.lows[i];
  S.atr = sum / (S.closes.length - from);
  // Wilder RSI(14)
  const d = close - S.closes[n - 1];
  S.rsiGain = (S.rsiGain * 13 + Math.max(d, 0)) / 14;
  S.rsiLoss = (S.rsiLoss * 13 + Math.max(-d, 0)) / 14;
  S.rsi = 100 - 100 / (1 + S.rsiGain / (S.rsiLoss || 1e-9));
}

function maxHigh(lookback: number): number {
  let m = -Infinity;
  const from = S.highs.length - 1 - lookback;
  for (let i = from; i < S.highs.length - 1; i++) if (S.highs[i] > m) m = S.highs[i];
  return m;
}

function minLow(lookback: number): number {
  let m = Infinity;
  const from = S.lows.length - 1 - lookback;
  for (let i = from; i < S.lows.length - 1; i++) if (S.lows[i] < m) m = S.lows[i];
  return m;
}

function impactCapUsdc(state: BarsState): number {
  const depth = state.depthAt(SYMBOL);
  if (depth === null || depth.length === 0) return Infinity;
  return (IMPACT_BPS_CAP / 10000) * usdc(depth[0]);
}

function buyOrder(state: BarsState, amountUsdc: number, mode: Mode): OrderInput[] {
  const id = state.clientId();
  S.pendingBuyId = id;
  S.pendingMode = mode;
  return [
    {
      side: 'buy',
      symbol: SYMBOL,
      client_id: id,
      notional_quote_units: toUnits(amountUsdc),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

function sellOrder(qty: bigint, fraction: number): OrderInput[] {
  let q = fraction >= 1 ? qty : (qty * BigInt(Math.round(fraction * 1000))) / 1000n;
  if (q <= 0n) q = qty;
  return [
    {
      side: 'sell',
      symbol: SYMBOL,
      qty: q,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    },
  ];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(BigInt(bar.c)) / PRICE_SCALE;
    const high = Number(BigInt(bar.h)) / PRICE_SCALE;
    const low = Number(BigInt(bar.l)) / PRICE_SCALE;
    updateIndicators(close, high, low);

    // Adopt or drop the pending mode from the fills of the previous reply.
    for (const f of batch.fills) {
      if (S.pendingBuyId !== null && f.client_id === S.pendingBuyId) {
        if (f.status === 'filled') {
          if (S.mode === null) {
            S.mode = S.pendingMode;
            S.entry = Number(BigInt(f.price)) / PRICE_SCALE;
            S.entrySeq = batch.seq;
            S.peakClose = S.entry;
            if (S.mode === 'turtle') S.tranches = 1;
          } else if (S.mode === 'turtle') {
            S.tranches += 1;
          }
        }
        S.pendingBuyId = null;
        S.pendingMode = null;
      }
    }

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const equity = usdc(state.equity);
    const cash = usdc(state.cash);
    if (equity > S.peakEquity) S.peakEquity = equity;
    const dd = S.peakEquity > 0 ? (S.peakEquity - equity) / S.peakEquity : 0;
    const seq = batch.seq;

    // Flat in the books but a mode is set: the position was flattened or a
    // sell filled last bar. Clear the mode so entries can resume.
    if (qty === 0n && S.mode !== null && S.pendingBuyId === null) {
      S.mode = null;
      S.tranches = 0;
      S.exitStage = 0;
    }

    if (S.closes.length < WARMUP) return [];

    // ---- position management ----
    if (qty > 0n && S.mode === 'turtle') {
      if (close > S.peakClose) S.peakClose = close;
      // Profit lock: once the run is up 1.2% from the entry print, bank a
      // third of the position on the first 0.5% retrace from the peak and
      // let the rest ride the normal exit. On a 24-hour race this keeps a
      // good breakout from round-tripping to nothing in late chop.
      if (
        S.exitStage === 0 &&
        S.peakClose >= S.entry * 1.012 &&
        close <= S.peakClose * (1 - 0.005)
      ) {
        S.exitStage = 1;
        return sellOrder(qty, 1 / EXIT_TRANCHES);
      }
      if (S.tranches < TRANCHES && S.pendingBuyId === null && close >= S.breakout * (1 - BO_TOL)) {
        const amt = Math.min(equity * TRANCHE_FRAC * (dd > DD_HALF ? 0.5 : 1), impactCapUsdc(state), cash);
        if (amt >= MIN_ORDER) return buyOrder(state, amt, 'turtle');
      }
      if (close <= minLow(LB2) || close < S.entry * (1 - STOP)) {
        if (S.exitStage < EXIT_TRANCHES - 1) {
          const frac = 1 / (EXIT_TRANCHES - S.exitStage);
          S.exitStage += 1;
          return sellOrder(qty, frac);
        }
        S.mode = null;
        S.tranches = 0;
        S.exitStage = 0;
        S.lastExitSeq = seq;
        return sellOrder(qty, 1);
      }
      return [];
    }

    if (qty > 0n && S.mode === 'scalp') {
      const held = seq - S.entrySeq;
      if (close >= S.entry * (1 + SCALP_TP) || close < S.entry * (1 - SCALP_STOP) || held >= SCALP_MAXHOLD) {
        S.mode = null;
        S.lastExitSeq = seq;
        return sellOrder(qty, 1);
      }
      if (close >= maxHigh(LB)) {
        S.mode = 'turtle';
        S.breakout = close;
        S.tranches = 1;
        S.exitStage = 0;
        S.peakClose = close;
      }
      return [];
    }

    // ---- entries ----
    if (qty > 0n || S.pendingBuyId !== null) return [];
    if (seq >= NO_ENTRY_AFTER) return [];
    if (dd > DD_STOP) return [];
    if (seq - S.lastExitSeq < COOLDOWN) return [];

    if (close >= maxHigh(LB)) {
      const amt = Math.min(equity * TRANCHE_FRAC * (dd > DD_HALF ? 0.5 : 1), impactCapUsdc(state), cash);
      if (amt >= MIN_ORDER) {
        S.breakout = close;
        S.exitStage = 0;
        return buyOrder(state, amt, 'turtle');
      }
    }

    if (
      dd <= DD_HALF &&
      close < S.ema20 - SCALP_K * S.atr &&
      S.rsi < RSI_MAX &&
      close > S.ema240 * TREND_FLOOR
    ) {
      const amt = Math.min(SCALP_AMT, impactCapUsdc(state), cash);
      if (amt >= MIN_ORDER) return buyOrder(state, amt, 'scalp');
    }

    return [];
  },
});
