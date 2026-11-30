// Apex-Ultra V8 V32 — BTC scalp race bot (btc-race-4h-20261129-1500).
// 5-Layer: L1 Anti-Chop, L2 Trend + Pure-LP, L3 Scale-in, L4 Stop & Staged Exit, L5 Quota Engine.
// Long only, one CBBTC position, deterministic (float64 + bigint, no clock/env/random).
import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const Q = 1_000_000n; // quote units per USDC
const MIN_NOTIONAL = 100_000_000n; // $100 in quote units
const BUY_SLIP = 12;
const SELL_SLIP = 100;

// --- V32 parameters ---
const L1_RANGE_BPS = 56; // block entry when 30m range < 56 bps
const L1_ER = 0.33; // block entry when Kaufman ER(30) < 0.33
const EMA_FAST = 15;
const EMA_SLOW = 38;
const ROC_ENTRY_BPS = 44; // ROC(35) >= 44 bps
const PUREL_MIN_BPS = 7; // pureL rise >= +7 bps over window
const PUREL_WIN = 18;
const ROC_CHASE_BPS = 74; // anti-chase ROC(10) < 74 bps
const SCALE_PER_BAR = 400_000_000n; // $400 per scale bar, in $100 chunks
const CHUNK = 100_000_000n; // $100
const SCALE_BARS_MAX = 3;
const FULL_TARGET = 1_000_000_000n; // $1000 full position
const STOP_BPS = 76; // initial stop
const TRAIL_ARM_BPS = 30; // trailing arms once profit >= 30 bps
const TRAIL_BPS = 112; // trailing give-back from peak
const EXIT_CHUNK = 100_000_000n; // staged exit first chunk $100
const PACER_FROM = 200; // L5 quota engine from scored bar 200
const PACER_EXIT_FROM = 220; // small-loser exit from scored bar 220
const PROBE_NOTIONAL = 154_500_000n; // micro-probe $154.50
const TRIM_NOTIONAL = 160_000_000n; // trim $160
const REBUY_NOTIONAL = 157_000_000n; // re-buy $157
const TRIM_COOLDOWN = 30; // bars between trims
const WIN_VALUE_USD = 300; // a "winning" hold is worth >= $300
const HOLD_MIN_AGE = 5; // bars before an L5 small-loser exit may fire
const ENTRY_LAST_BAR = 1435; // no new entries/probes past this scored bar

// --- history (floats; closes in USD, depths in raw USDC units) ---
const closes: number[] = [];
const highs: number[] = [];
const lows: number[] = [];
const pureLs: number[] = [];

interface Ema { span: number; warm: number[]; value: number | null }
function emaStep(e: Ema, c: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (c - e.value); return; }
  e.warm.push(c);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}
const emaFast: Ema = { span: EMA_FAST, warm: [], value: null };
const emaSlow: Ema = { span: EMA_SLOW, warm: [], value: null };

// --- run state ---
let filledTrades = 0;
let posKind: 'none' | 'trend' | 'probe' = 'none';
let posSinceBar = -1;
let peakGainBps = 0;
let scaleBars = 0;
let exitStage = 0; // 0 idle, 1 first $100 chunk sold, awaiting next bar to sell the rest
let exitBar = -1;
let probeCooldownUntil = 0;
let trimCooldownUntil = 0;
let pendingRebuy = false;
let pending: { kind: 'probeSell' | 'trim' | 'rebuy' | 'exit2'; id: string } | null = null;

function scoredBar(state: BarsState): number { return state.seq - state.warmupBars; }

function rocBps(n: number): number | null {
  if (closes.length <= n) return null;
  const c = closes[closes.length - 1];
  const old = closes[closes.length - 1 - n];
  if (old <= 0) return null;
  return (c / old - 1) * 10000;
}

function l1Pass(): boolean {
  if (closes.length < 31) return false;
  const c = closes[closes.length - 1];
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = 0; k < 30; k++) {
    const h = highs[highs.length - 1 - k];
    const l = lows[lows.length - 1 - k];
    if (h > hi) hi = h;
    if (l < lo) lo = l;
  }
  const rangeBps = ((hi - lo) / c) * 10000;
  if (rangeBps < L1_RANGE_BPS) return false;
  let move = 0;
  for (let k = 0; k < 30; k++) move += Math.abs(closes[closes.length - 1 - k] - closes[closes.length - 2 - k]);
  if (move <= 0) return false;
  const er = Math.abs(c - closes[closes.length - 31]) / move;
  return er >= L1_ER;
}

function l2Pass(): boolean {
  if (emaFast.value === null || emaSlow.value === null) return false;
  if (!(emaFast.value > emaSlow.value)) return false;
  const r35 = rocBps(35);
  if (r35 === null || r35 < ROC_ENTRY_BPS) return false;
  if (pureLs.length <= PUREL_WIN) return false;
  const pNow = pureLs[pureLs.length - 1];
  const pOld = pureLs[pureLs.length - 1 - PUREL_WIN];
  if (pOld <= 0 || (pNow / pOld - 1) * 10000 < PUREL_MIN_BPS) return false;
  const r10 = rocBps(10);
  if (r10 === null || r10 >= ROC_CHASE_BPS) return false;
  return true;
}

/** Asset qty (qty_scale units) worth `amount` quote units at the latest close, floored. */
function qtyFor(state: BarsState, amount: bigint): bigint {
  const close = state.close(SYM);
  if (close === null || close <= 0n) return 0n;
  const s = state.symbols.get(SYM);
  if (s === undefined) return 0n;
  // qty = amount * 10^(qty_scale + price_scale) / (close * 10^quote_scale)
  return (amount * 10n ** BigInt(s.qty_scale + s.price_scale)) / (close * 10n ** BigInt(state.hello.capital.quote_scale));
}

/** Buy orders splitting `amount` into $100 chunks (max 4 per call here), each with its own client_id. */
function chunkBuys(state: BarsState, amount: bigint, tag: string, i: number): BuyInput[] {
  const orders: BuyInput[] = [];
  let left = amount;
  if (left > state.cash) left = state.cash;
  const room = state.weightRoom(SYM);
  if (left > room) left = room;
  let n = 0;
  while (left >= CHUNK && orders.length < 4) {
    const spend = left >= CHUNK ? CHUNK : left;
    orders.push({ side: 'buy', symbol: SYM, notional_quote_units: spend, max_slippage_bps: BUY_SLIP, client_id: `${tag}${i}${'abcd'[n]}` });
    left -= spend;
    n++;
  }
  if (left >= MIN_NOTIONAL && orders.length < 4) {
    orders.push({ side: 'buy', symbol: SYM, notional_quote_units: left, max_slippage_bps: BUY_SLIP, client_id: `${tag}${i}${'abcd'[n]}` });
  }
  return orders;
}

function sellAll(state: BarsState, heldQty: bigint, tag: string, i: number): SellInput {
  return { side: 'sell', symbol: SYM, qty: heldQty, max_slippage_bps: SELL_SLIP, client_id: `${tag}${i}` };
}

function sellChunk(state: BarsState, heldQty: bigint, amount: bigint, tag: string, i: number): SellInput {
  const q = qtyFor(state, amount);
  const qty = q <= 0n || q >= heldQty ? heldQty : q;
  return { side: 'sell', symbol: SYM, qty, max_slippage_bps: SELL_SLIP, client_id: `${tag}${i}` };
}

await runBars({
  onBatch(state, batch: Batch) {
    const i = scoredBar(state);
    // --- feed history + EMAs from every bar (warm-up included) ---
    for (const bar of batch.bars) {
      if (bar.symbol !== SYM) continue;
      const cUsd = Number(bar.c) / 100000;
      const hUsd = Number(bar.h) / 100000;
      const lUsd = Number(bar.l) / 100000;
      closes.push(cUsd);
      highs.push(hUsd);
      lows.push(lUsd);
      const depth = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) : 0;
      pureLs.push(cUsd > 0 ? depth / Math.sqrt(cUsd) : 0);
      emaStep(emaFast, cUsd);
      emaStep(emaSlow, cUsd);
    }
    // --- reconcile fills: count filled trades, advance pending actions ---
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'filled') {
        filledTrades++;
        if (f.client_id.startsWith('p')) { posKind = 'probe'; posSinceBar = i; }
        if (f.client_id.startsWith('b')) { posKind = 'trend'; if (posSinceBar < 0) posSinceBar = i; }
        if (f.client_id.startsWith('r')) { posKind = 'trend'; }
        if (pending !== null && f.client_id === pending.id) {
          if (pending.kind === 'trim') pendingRebuy = true; // trim filled: re-buy follows, peak resets below
          pending = null;
        }
      } else if (f.status === 'rejected') {
        if (pending !== null && f.client_id === pending.id) {
          // keep pending: retry the same action on the next bar with a fresh client_id
        }
      }
    }
    // trim fill resets the trailing peak to the post-trim gain (new cost basis)
    if (pendingRebuy && pending === null) {
      const held0 = state.positions.get(SYM);
      if (held0 !== undefined) {
        const v0 = state.value(SYM, held0.qty);
        peakGainBps = held0.cost > 0n ? (Number(v0) / Number(held0.cost) - 1) * 10000 : 0;
      }
    }
    if (state.warmingUp) return [];

    const held = state.positions.get(SYM);
    const orders: (BuyInput | SellInput)[] = [];

    if (held === undefined) {
      // --- flat ---
      posKind = 'none';
      scaleBars = 0;
      peakGainBps = 0;
      exitStage = 0;
      posSinceBar = -1;
      if (i > ENTRY_LAST_BAR) return [];
      // trend entry first, pacer probe second
      if (l1Pass() && l2Pass()) {
        const buys = chunkBuys(state, SCALE_PER_BAR, 'b', i);
        if (buys.length > 0) { scaleBars = 1; return buys; }
      }
      if (i >= PACER_FROM && filledTrades < 20 && i >= probeCooldownUntil) {
        const spend = PROBE_NOTIONAL < state.cash ? PROBE_NOTIONAL : state.cash;
        if (spend >= MIN_NOTIONAL) {
          probeCooldownUntil = i + 2;
          return [{ side: 'buy', symbol: SYM, notional_quote_units: spend, max_slippage_bps: BUY_SLIP, client_id: `p${i}` }];
        }
      }
      return [];
    }

    // --- holding ---
    const value = state.value(SYM, held.qty);
    const gainBps = held.cost > 0n ? (Number(value) / Number(held.cost) - 1) * 10000 : 0;
    if (posKind === 'trend' && gainBps > peakGainBps) peakGainBps = gainBps;
    if (posKind === 'none') { posKind = 'trend'; if (posSinceBar < 0) posSinceBar = i; }
    const holdAge = posSinceBar >= 0 ? i - posSinceBar : 0;

    // retry a pending action first (same action, fresh client_id on this bar)
    if (pending !== null) {
      if (pending.kind === 'probeSell') { orders.push(sellAll(state, held.qty, 'q', i)); pending = { kind: 'probeSell', id: `q${i}` }; return orders; }
      if (pending.kind === 'trim') { orders.push(sellChunk(state, held.qty, TRIM_NOTIONAL, 't', i)); pending = { kind: 'trim', id: `t${i}` }; return orders; }
      if (pending.kind === 'rebuy') { orders.push({ side: 'buy', symbol: SYM, notional_quote_units: REBUY_NOTIONAL, max_slippage_bps: BUY_SLIP, client_id: `r${i}` }); pending = { kind: 'rebuy', id: `r${i}` }; return orders; }
      if (pending.kind === 'exit2') { orders.push(sellAll(state, held.qty, 'y', i)); pending = { kind: 'exit2', id: `y${i}` }; return orders; }
    }

    // probe position: sell it all the bar after the probe buy filled
    if (posKind === 'probe') {
      orders.push(sellAll(state, held.qty, 'q', i));
      pending = { kind: 'probeSell', id: `q${i}` };
      return orders;
    }

    // trend position
    if (exitStage === 1 && i >= exitBar + 1) {
      orders.push(sellAll(state, held.qty, 'y', i));
      pending = { kind: 'exit2', id: `y${i}` };
      return orders;
    }
    if (exitStage === 0) {
      const stopHit = gainBps <= -STOP_BPS;
      const trailHit = peakGainBps >= TRAIL_ARM_BPS && gainBps <= peakGainBps - TRAIL_BPS;
      const smallLoser = i >= PACER_EXIT_FROM && filledTrades < 20 && holdAge >= HOLD_MIN_AGE && (Number(value) < WIN_VALUE_USD * 1_000_000 || gainBps <= 0);
      if (stopHit || trailHit || smallLoser) {
        // staged exit: $100 chunk now, the rest next bar
        orders.push(sellChunk(state, held.qty, EXIT_CHUNK, 'x', i));
        exitStage = 1;
        exitBar = i;
        return orders;
      }
      // scale-in while the trend holds (max 3 scale bars, full $1000)
      if (scaleBars < SCALE_BARS_MAX && i <= ENTRY_LAST_BAR && emaFast.value !== null && emaSlow.value !== null && emaFast.value > emaSlow.value) {
        const room = FULL_TARGET - value;
        const amount = room > SCALE_PER_BAR ? SCALE_PER_BAR : room;
        if (amount >= MIN_NOTIONAL) {
          const buys = chunkBuys(state, amount, 'b', i);
          if (buys.length > 0) { scaleBars++; return buys; }
        }
      }
      // L5 trim a winning hold, then re-buy next bar after the trim fills
      if (i >= PACER_FROM && filledTrades < 20 && !pendingRebuy && i >= trimCooldownUntil && Number(value) >= WIN_VALUE_USD * 1_000_000 && gainBps > 0) {
        orders.push(sellChunk(state, held.qty, TRIM_NOTIONAL, 't', i));
        pending = { kind: 'trim', id: `t${i}` };
        return orders;
      }
    }
    // re-buy after a confirmed trim fill (position still held, just smaller)
    if (pendingRebuy && pending === null && i <= ENTRY_LAST_BAR) {
      const spend = REBUY_NOTIONAL < state.cash ? REBUY_NOTIONAL : state.cash;
      if (spend >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: spend, max_slippage_bps: BUY_SLIP, client_id: `r${i}` });
        pending = { kind: 'rebuy', id: `r${i}` };
        trimCooldownUntil = i + TRIM_COOLDOWN;
        pendingRebuy = false;
        return orders;
      }
      pendingRebuy = false;
    }
    return orders;
  },
});
