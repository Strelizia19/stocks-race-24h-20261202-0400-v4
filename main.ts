// v4 — "Fresh-high trend rider with staged scale-in / scale-out"
//
// Idea (from my own analysis of the dev dataset, not from any earlier bot):
// 1-minute bars of these xStocks are noisy and mean-revert at short horizons
// (a 60-minute return barely predicts the next 60 minutes), but multi-hour
// trends do run: NVDAX rallied +385 bps over 09:00-12:00 UTC and TSLAX
// +300 bps over 10:00-17:00 UTC in the dev window, while QQQX/SPYX barely
// move (60-minute sd 24/12 bps — a ~42 bps round trip eats them alive).
// So this bot only buys strength, never dips, and only near a fresh high:
//
//   ENTRY (fresh momentum, per symbol):
//     - 60-bar return above E1 (NVDAX/TSLAX 50 bps, QQQX/SPYX 30 bps —
//       scaled to each symbol's own volatility) AND
//     - 180-bar return positive (the 3-hour regime is up, no falling knife) AND
//     - close within 40 bps of the 120-bar high (buying a fresh high, not a
//       bounce off a lower level — this one filter killed the losing
//       afternoon re-entries in backtests).
//
//   SCALE-IN (up to 50% of equity per position, the cap):
//     10% at the signal, +10% while the 60-bar return still clears E1,
//     +15% when it clears 90 bps, +15% once the ride is +90 bps in profit.
//
//   SCALE-OUT (bank profit in steps, keep riding the rest):
//     sell 1/4 at +160 bps, 1/3 of the rest at +300 bps from the average cost.
//
//   FULL EXIT (whichever comes first):
//     - 110 bps trailing stop off the ride's peak close, or
//     - 60-bar return below -80 bps (momentum gone), or
//     - 360 bars held, or a -180 bps hard stop.
//     Then a 20-bar cooldown before the same symbol can re-enter.
//
// Everything is deterministic: no clock, no randomness, no environment reads.
// History is kept from the bars the harness sends; signals use closes/highs
// only. Amounts are bigints in micro-USDC / raw token units.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'] as const;
type Sym = (typeof SYMBOLS)[number];

// Entry threshold on the 60-bar return, in bps, per symbol (volatility-scaled:
// NVDAX/TSLAX move far more per hour than QQQX/SPYX).
const E1_BPS: Record<Sym, number> = { NVDAX: 50, TSLAX: 50, QQQX: 30, SPYX: 30 };
const E2_BPS = 90; // continuation threshold for the third tranche
const HI_LOOKBACK = 120; // bars for the fresh-high test
const HI_SLACK_BPS = 40; // close must be within this of the 120-bar high
const TRAIL_BPS = 110; // trailing stop off the ride peak
const EXIT_R60_BPS = -80; // momentum-gone exit
const HARD_STOP_BPS = 180; // exit when the ride is this far under its average cost
const MAX_HOLD_BARS = 360;
const COOLDOWN_BARS = 20;
const MIN_HISTORY = 261; // need 180 bars for the regime + 120 for the high test
const TRANCHES = [0.1, 0.1, 0.15, 0.15]; // fractions of equity, sum = 0.50
const TP_BPS = [160, 300]; // take-profit steps (a third step is disabled)
const MAX_SLIPPAGE_BPS = 300;

interface Ride {
  avg: number; // average entry price (USDC per token)
  peak: number; // highest close since entry
  bars: number; // bars held
  tranches: number; // tranches bought so far (1..4)
  tpStep: number; // take-profit steps taken so far (0..2)
  createdSeq: number; // batch seq when the first tranche was decided
}

const closes = new Map<Sym, number[]>();
const highs = new Map<Sym, number[]>();
const scales = new Map<Sym, number>();
const rides = new Map<Sym, Ride>();
const coolUntil = new Map<Sym, number>();

function retBps(series: number[], look: number): number | null {
  const n = series.length;
  if (n <= look) return null;
  return (series[n - 1] / series[n - 1 - look] - 1) * 10000;
}

function highOf(series: number[], look: number): number | null {
  // Max high of the previous `look` bars, excluding the current bar.
  const n = series.length;
  if (n <= look) return null;
  let hi = -Infinity;
  for (let j = n - 1 - look; j < n - 1; j++) if (series[j] > hi) hi = series[j];
  return hi;
}

await runBars({
  onHello(state: BarsState) {
    for (const s of SYMBOLS) {
      closes.set(s, []);
      highs.set(s, []);
      const sym = state.symbols.get(s);
      if (sym) scales.set(s, sym.price_scale);
    }
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Fold the new bars into history (close/high in USDC per token).
    for (const bar of batch.bars) {
      const s = bar.symbol as Sym;
      if (!closes.has(s)) continue;
      const div = 10 ** (scales.get(s) ?? 7);
      closes.get(s)!.push(Number(bar.c) / div);
      highs.get(s)!.push(Number(bar.h) / div);
    }

    if (state.warmingUp) return [];
    // Orders decided on the final batch are rejected (after_end) by the
    // harness; that is harmless, so no special-casing is needed here.

    // Drop stale ride state: a first tranche decided on batch k fills on k+1,
    // so by k+2 a missing position means the buy was rejected.
    for (const [s, r] of [...rides]) {
      if (!state.positions.has(s) && batch.seq > r.createdSeq + 1) rides.delete(s);
    }

    const orders: OrderInput[] = [];
    let plannedSpend = 0n;
    const eq = state.equity;
    const openPos = state.positions.size;

    for (const sym of SYMBOLS) {
      const cs = closes.get(sym)!;
      if (cs.length < MIN_HISTORY) continue;
      const close = cs[cs.length - 1];
      const r60 = retBps(cs, 60)!;
      const r180 = retBps(cs, 180)!;
      const pos = state.positions.get(sym);
      const qty = pos ? pos.qty : 0n;

      if (qty > 0n) {
        const ride = rides.get(sym);
        if (!ride) continue; // defensive: never sell a position we did not open
        ride.peak = Math.max(ride.peak, close);
        ride.bars += 1;
        const gainBps = (close / ride.avg - 1) * 10000;
        const ddBps = (ride.peak / close - 1) * 10000;
        const fullExit =
          ddBps >= TRAIL_BPS ||
          r60 < EXIT_R60_BPS ||
          ride.bars >= MAX_HOLD_BARS ||
          gainBps <= -HARD_STOP_BPS;
        if (fullExit) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          rides.delete(sym);
          coolUntil.set(sym, batch.seq + COOLDOWN_BARS);
          continue;
        }
        if (ride.tpStep === 0 && gainBps >= TP_BPS[0]) {
          orders.push({ side: 'sell', symbol: sym, qty: qty / 4n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          ride.tpStep = 1;
          continue;
        }
        if (ride.tpStep === 1 && gainBps >= TP_BPS[1]) {
          orders.push({ side: 'sell', symbol: sym, qty: qty / 3n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          ride.tpStep = 2;
          continue;
        }
        // Scale-in tranches (each at most once, in order).
        let addFrac = 0;
        if (ride.tranches === 1 && r60 > E1_BPS[sym] && ride.bars >= 2) addFrac = TRANCHES[1];
        else if (ride.tranches === 2 && r60 > E2_BPS && ride.bars > 10) addFrac = TRANCHES[2];
        else if (ride.tranches === 3 && gainBps >= 90 && ride.bars > 20) addFrac = TRANCHES[3];
        if (addFrac > 0) {
          const notional = (eq * BigInt(Math.round(addFrac * 100))) / 100n;
          const capped = capBuy(state, sym, notional, plannedSpend);
          if (capped > 0n) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
            plannedSpend += capped;
            // Update the average cost with the new tranche, priced at the close
            // (the fill lands at the next open, a few bps away — negligible).
            const newQty = Number(capped) / 1e6 / close;
            const oldQty = Number(qty) / 1e8;
            ride.avg = (ride.avg * oldQty + close * newQty) / (oldQty + newQty);
            ride.tranches += 1;
          }
        }
      } else {
        // Fresh entry: at most 3 concurrent positions, respect the cooldown.
        if (openPos + orders.filter((o) => o.side === 'buy').length >= 3) continue;
        if (batch.seq < (coolUntil.get(sym) ?? -1)) continue;
        if (!(r60 > E1_BPS[sym] && r180 > 0)) continue;
        const hi = highOf(highs.get(sym)!, HI_LOOKBACK);
        if (hi === null) continue;
        if (close < hi * (1 - HI_SLACK_BPS / 10000)) continue;
        const notional = (eq * BigInt(Math.round(TRANCHES[0] * 100))) / 100n;
        const capped = capBuy(state, sym, notional, plannedSpend);
        if (capped <= 0n) continue;
        orders.push({ side: 'buy', symbol: sym, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
        plannedSpend += capped;
        rides.set(sym, { avg: close, peak: close, bars: 0, tranches: 1, tpStep: 0, createdSeq: batch.seq });
      }
    }
    return orders;
  },
});

/** Cap a buy by the 50%-of-equity position cap, the cash on hand, and $1 minimum. */
function capBuy(state: BarsState, sym: Sym, want: bigint, plannedSpend: bigint): bigint {
  let n = want;
  const room = state.weightRoom(sym);
  if (n > room) n = room;
  const cashLeft = state.cash - plannedSpend;
  if (n > cashLeft) n = cashLeft;
  if (n < 1_000_000n) return 0n; // below the $1 minimum notional
  return n;
}
