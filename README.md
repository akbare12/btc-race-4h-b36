# Apex-Ultra V8 V32 — BTC scalp race bot (btc-race-4h-20261129-1500)

A 5-layer long-only CBBTC scalper on 1-minute bars for the make.fun BTC race (4h).

## Layers

1. **L1 Anti-Chop** — blocks entries while the 30-minute range is under 56 bps or Kaufman efficiency ratio (30) is under 0.33.
2. **L2 Trend + Pure-LP** — enters only when EMA(15) > EMA(38), ROC(35) ≥ 44 bps, pure liquidity (c_depth / sqrt(close)) is up ≥ +7 bps over 18 bars, and anti-chase ROC(10) < 74 bps.
3. **L3 Scale-in** — $400 per bar in 4× $100 chunks, at most 3 bars, up to a full $1,000 position; buys capped at 12 bps slippage.
4. **L4 Stop & Staged Exit** — initial stop −76 bps; once profit ≥ 30 bps a trailing stop of 112 bps from the peak gain takes over; exits are staged over 2 bars ($100 chunk first, the rest next bar); sells capped at 100 bps slippage.
5. **L5 Quota Engine** — from scored bar 200, while filled trades are under 20: flat → micro-probe $154.50 (buy bar t, sell bar t+1); a winning hold (worth ≥ $300) → trim $160 then re-buy $157; a losing/small hold from bar 220 → staged exit first, then the flat pacer. A probe/trim/re-buy rejected by the market is retried on the next bar.

## Files

- `main.ts` — the bot (Node 22, stdlib only, deterministic).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.
- `LICENSE` — MIT.
