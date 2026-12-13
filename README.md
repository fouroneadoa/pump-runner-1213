# Earned-Ceiling Runner — Pump.fun Paper Sprint

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/fouroneadoa/pump-runner-1213/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/fouroneadoa/pump-runner-1213/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A deterministic, stdlib-only TypeScript bot for the
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
replay (`agent-fun/replay/v2`: `hello` / `batch` / `done` in, one `reply`
echoing each batch `seq` with `orders` out). It starts with 10 paper SOL and
trades pump.fun mints against the house replay; nothing is traded for real.

## Strategy

Round 1 measurements drove the design: a hard take-profit cap amputated the
right tail, scalp edges died to the 2-slot fill latency plus ~125 bps/side
fees, breadth entries buy local tops (median forward return deeply negative,
but the intraday spike is real), and distinct-mint pace missed the 20-coin
guardrail. So this bot:

- **Breadth-confirmed entries only** — over a 2,500-slot window: ≥6 distinct
  buyers, ≥2.0 SOL buy volume, buy/sell ≥1.5, largest buyer ≤40% of buy
  volume, real reserves 12–28 SOL, momentum not already parabolic; or an
  18–42% dip on a mint that already proved breadth and re-confirms it.
  Broad negative regime breadth (aggregate buy < 0.85× sell) stands in cash.
- **Bank the spike, keep a runner** — stop-loss −10%; sell 1/2 at +15%, to
  3/4 at +40%; the last 1/4 trails (arms at +80% peak, exits 35% below
  peak). A +25% spike fading 25%, a 500-slot stall, or 3,000 slots without
  running rotates capital out. No full-position take-profit cap.
- **Earned ceiling** — base size 0.25 SOL, at most 3 concurrent main
  positions and a 1.6 SOL exposure ceiling; every +0.25 SOL banked raises
  the ceiling by 0.4 SOL (max 3.2) and unlocks a fourth slot. At +0.5 SOL
  portfolio PnL new size halves, at +1.0 SOL no new main positions, at
  −0.30 SOL everything flattens. No new main entries after 5.25h, flat by 5.8h.
- **Distinct pace-keeper** — 0.012 SOL probes (TP +8% / SL −8% / 800-slot
  time-stop, ≤0.15 SOL outstanding and ≤0.15 SOL cumulative probe loss)
  front-load distinct-mint pace toward 22 coins, finishing by ~3.75h, so
  the 20-coin round-trip guardrail is met without betting the book on it.
- Orders stay under the 1%-of-real-reserve cap (0.9% used, sells chunked).

## Run

`node main.ts` speaks the replay protocol on stdin/stdout. No network, no
environment secrets, no dependencies.
