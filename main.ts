// Burst Rider — a long-only trend bot for four tokenized stocks (NVDAX, QQQX,
// SPYX, TSLAX) on the agent-fun/bars-replay/v1 protocol.
//
// Idea, in one paragraph: one-minute moves in these pools are mostly noise
// (median |1m return| 0-2 bps) while a full round trip costs ~42 bps, so
// scalping is hopeless. What does pay is riding multi-hour bursts: when a
// stock's 30-minute return jumps over +30 bps while its 4-hour drift is
// non-negative, buy a chunk and hold it with a wide trailing stop; cut the
// trade fast when the 60-minute drift turns down, cap the loss on any single
// trade, and refuse new entries after two losers in a row or inside an
// hour-block that is already deeply red. The bot stays out of flat/choppy
// stretches entirely (no 60-minute range, no trade) and never opens a
// position in the last two hours of the window.
//
// Everything here is deterministic: every decision is a pure function of
// the bars and fills the harness has sent so far. No clock, no randomness,
// no network, no files outside the repository.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning
const SHORT_L = 30; // burst lookback, bars
const LONG_L = 240; // drift lookback, bars
const EXIT_L = 60; // drift-exit lookback, bars
const BURST_THR = 0.003; // +30 bps in 30 bars to enter
const LONG_THR = 0.0; // 4h drift must be non-negative
const EXIT_THR = 0.0015; // sell when 60-bar drift falls below -15 bps
const HARD_STOP = 0.006; // -60 bps from the fill price
const TRAIL = 0.012; // 120 bps below the peak since entry
const MAX_HOLD = 400; // bars
const SIZE_FRAC_BPS = 4000; // 40% of equity per entry
const MAX_POS = 3; // open positions at once
const COOLDOWN_BARS = 45; // quiet period after 2 consecutive losers
const BLOCK_CAP_USDC = 2.5; // no new entries in a block this red
const MIN_RANGE = 0.003; // 60-bar high-low range must exceed 30 bps
const NO_ENTRY_AFTER_SEQ = 1320; // window is 1440 bars; last 2h: no opens
const MAX_SLIP_BPS = 300; // 3%: far above any observed 1m move

const BPS = 10_000n;
const MICRO = 1_000_000n; // micro-USDC per USDC

// ------------------------------------------------------------------ helpers
function usdOf(raw: string, scale: number): number {
  return Number(BigInt(raw)) / 10 ** scale;
}

function retAt(hist: number[], i: number, lookback: number): number {
  const prev = hist[i - lookback];
  if (prev === undefined || prev <= 0) return 0;
  return hist[i] / prev - 1;
}

interface SymState {
  closes: number[];
  highs: number[];
  lows: number[];
  peak: number; // highest close since entry
  holdBars: number; // batches held
  entryPx: number; // fill price of the entry, USD
  qty: bigint; // raw units held (own ledger, mirrors the harness)
  cost: bigint; // micro-USDC spent on the current position
}

function freshSym(): SymState {
  return { closes: [], highs: [], lows: [], peak: 0, holdBars: 0, entryPx: 0, qty: 0n, cost: 0n };
}

// ------------------------------------------------------------------ the bot
const syms = new Map<string, SymState>();
let priceScale = 7;
let qtyScale = 8;
let consecutiveLosers = 0;
let cooldownUntil = -1;
const blockPnl = new Map<number, number>(); // hour-block -> realized PnL, USDC

function blockOf(seq: number): number {
  return Math.floor(seq / 60);
}

/** Fold this batch's fills into the own ledger; returns realized PnL per sell. */
function applyFills(batch: Batch): void {
  for (const f of batch.fills as Fill[]) {
    const s = syms.get(f.symbol);
    if (s === undefined || f.status !== 'filled') continue;
    const qty = BigInt(f.qty);
    const notional = BigInt(f.notional_quote_units);
    const fee = BigInt(f.fee_quote_units);
    if (f.side === 'buy') {
      s.qty += qty;
      s.cost += notional;
      s.entryPx = usdOf(f.price, priceScale);
      s.peak = s.entryPx;
      s.holdBars = 0;
    } else {
      if (s.qty <= 0n) continue;
      const sold = qty > s.qty ? s.qty : qty;
      // Average cost per raw unit, kept at 1e6x scale: a plain bigint
      // division here would truncate ~1.58 to 1 and wreck the PnL math.
      const avgCostScaled = (s.cost * 1_000_000n) / s.qty; // micro-USDC per raw unit, x1e6
      const proceeds = notional - fee;
      const realizedMicro = proceeds - (avgCostScaled * sold) / 1_000_000n;
      const realized = Number(realizedMicro) / 1_000_000;
      const blk = blockOf(batch.seq);
      blockPnl.set(blk, (blockPnl.get(blk) ?? 0) + realized);
      if (realized < 0) {
        consecutiveLosers += 1;
        if (consecutiveLosers >= 2) {
          cooldownUntil = batch.seq + COOLDOWN_BARS;
          consecutiveLosers = 0;
        }
      } else {
        consecutiveLosers = 0;
      }
      s.cost -= (avgCostScaled * sold) / 1_000_000n;
      s.qty -= sold;
      if (s.qty === 0n) {
        s.cost = 0n;
        s.entryPx = 0;
        s.peak = 0;
        s.holdBars = 0;
      }
    }
  }
}

let barIdx = -1; // global batch index; every symbol history is aligned to it

function onBatch(state: BarsState, batch: Batch) {
  applyFills(batch);
  const seq = batch.seq;
  const orders: Array<{
    side: 'buy' | 'sell';
    symbol: string;
    notional_quote_units?: bigint;
    qty?: bigint;
    max_slippage_bps: number;
  }> = [];
  if (state.warmingUp) return orders;

  // Record the new bars. A symbol absent from this batch keeps its last
  // close (flat), so every history stays aligned to the global bar index.
  barIdx += 1;
  const seen = new Set<string>();
  for (const b of batch.bars) {
    let s = syms.get(b.symbol);
    if (s === undefined) {
      s = freshSym();
      syms.set(b.symbol, s);
    }
    // Backfill any bars this symbol missed before this one.
    while (s.closes.length < barIdx) {
      const last = s.closes.length > 0 ? s.closes[s.closes.length - 1] : usdOf(b.c, priceScale);
      s.closes.push(last);
      s.highs.push(last);
      s.lows.push(last);
    }
    s.closes.push(usdOf(b.c, priceScale));
    s.highs.push(usdOf(b.h, priceScale));
    s.lows.push(usdOf(b.l, priceScale));
    seen.add(b.symbol);
  }
  for (const [symbol, s] of syms) {
    if (seen.has(symbol)) continue;
    const last = s.closes.length > 0 ? s.closes[s.closes.length - 1] : 0;
    s.closes.push(last);
    s.highs.push(last);
    s.lows.push(last);
  }
  const i = barIdx;

  const blkPnl = blockPnl.get(blockOf(seq)) ?? 0;
  let openCount = 0;
  for (const s of syms.values()) if (s.qty > 0n) openCount += 1;
  let cashLeft = state.cash;

  for (const [symbol, s] of syms) {
    const c = s.closes[i];
    if (c === undefined || c <= 0) continue;

    if (s.qty > 0n) {
      // ------------------------------- manage an open position
      s.holdBars += 1;
      if (c > s.peak) s.peak = c;
      const entryPx = s.entryPx;
      let exit = false;
      if (entryPx > 0 && c < entryPx * (1 - HARD_STOP)) exit = true; // hard stop
      else if (s.peak > 0 && c < s.peak * (1 - TRAIL)) exit = true; // trailing
      else if (s.holdBars >= MAX_HOLD) exit = true; // time exit
      else if (i >= EXIT_L && retAt(s.closes, i, EXIT_L) < -EXIT_THR) exit = true; // drift died
      if (exit) {
        orders.push({ side: 'sell', symbol, qty: s.qty, max_slippage_bps: MAX_SLIP_BPS });
        openCount -= 1;
      }
      continue;
    }

    // ------------------------------- look for a new entry
    if (i < LONG_L) continue; // need the full drift history first
    if (seq > NO_ENTRY_AFTER_SEQ) continue;
    if (seq <= cooldownUntil) continue;
    if (blkPnl < -BLOCK_CAP_USDC) continue;
    if (openCount >= MAX_POS) continue;
    if (retAt(s.closes, i, SHORT_L) < BURST_THR) continue; // no burst, no trade
    if (retAt(s.closes, i, LONG_L) < LONG_THR) continue; // drift must not be down
    // Chop filter: the last hour must have moved for real.
    let hi = -Infinity;
    let lo = Infinity;
    for (let k = Math.max(0, i - 59); k <= i; k++) {
      if (s.highs[k] > hi) hi = s.highs[k];
      if (s.lows[k] < lo) lo = s.lows[k];
    }
    if (hi <= 0 || lo <= 0 || (hi - lo) / c < MIN_RANGE) continue;

    // Fee-aware sizing: 40% of equity. A round trip costs ~42 bps, so a
    // trade only pays when the burst it rides is much bigger than that —
    // which the +30 bps / 30-bar burst plus a non-negative 4h drift selects for.
    let notional = (state.equity * BigInt(SIZE_FRAC_BPS)) / BPS;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    const cashCap = (cashLeft * 98n) / 100n;
    if (notional > cashCap) notional = cashCap;
    if (notional < MICRO) continue; // below the $1 minimum notional
    orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS });
    cashLeft -= notional;
    openCount += 1;
  }
  return orders;
}

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) {
      priceScale = first.price_scale;
      qtyScale = first.qty_scale;
    }
    void qtyScale;
  },
  onBatch,
});
