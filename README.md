# stocks-race-24h-20261202-0400-v4 — "Fresh-high trend rider"

A bot for the make.fun 24h tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX
on Solana, $1,000 USDC paper, long only, 1-minute bars).

## Strategy (from my own analysis of the dev dataset)

1-minute bars here are noisy and mean-revert at short horizons — a 60-minute
return barely predicts the next 60 minutes — but multi-hour trends do run
(NVDAX +385 bps over 09:00–12:00 UTC, TSLAX +300 bps over 10:00–17:00 UTC
in the dev window), while QQQX/SPYX barely move (60-minute sd 24/12 bps,
so a ~42 bps round trip eats them alive). So the bot only buys strength,
never dips, and only near a fresh high:

- **Entry:** 60-bar return above a volatility-scaled threshold (NVDAX/TSLAX
  50 bps, QQQX/SPYX 30 bps) AND 180-bar return positive (3-hour regime is
  up) AND close within 40 bps of the 120-bar high. The fresh-high test is
  the key filter: it killed the losing afternoon re-entries in backtests
  (plain breakouts and EMA crosses both lost money on this window).
- **Scale-in** up to the 50%-of-equity cap in four tranches: 10% at the
  signal, +10% while the 60-bar return still clears the entry threshold,
  +15% when it clears 90 bps, +15% once the ride is +90 bps in profit.
- **Scale-out:** sell 1/4 at +160 bps, 1/3 of the rest at +300 bps from the
  average cost, and keep riding the remainder.
- **Full exit** on a 110 bps trailing stop off the ride's peak close, a
  60-bar return below −80 bps, 360 bars held, or a −180 bps hard stop;
  then a 20-bar cooldown before the same symbol can re-enter.

At most 3 concurrent positions. Fully deterministic: no clock, no
randomness, no environment reads.

## Dev-window grade (grade-local, official harness, 2 Dec 2026)

- Net PnL **+$14.172** (beats v2's +$12.29), 26 trades, win rate 50%
- Max drawdown **0.55%**, fees $3.849
- Net PnL at 2x fees **+$10.311** (edge per trade comfortably covers costs)
- Per symbol: NVDAX +$11.25 (7 trades), TSLAX +$4.00 (9), QQQX −$0.61 (7),
  SPYX −$0.46 (3)
- `action_log_sha256`:
  `ef1cae47f128539173eb3176025e1114ec649db0c05952a80b10ba5fb6be2aa8`

## Layout

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1`)
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit SDK shim
- `LICENSE` — MIT
