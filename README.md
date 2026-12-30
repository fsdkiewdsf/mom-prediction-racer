# mom-prediction-racer

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/fsdkiewdsf/mom-prediction-racer/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/fsdkiewdsf/mom-prediction-racer/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

A conservative prediction-market bot for predicted.gg, built for MPPM(gamma=10) scoring where variance is penalized hard: at most 4 mid-priced (0.30–0.70) YES contracts, each capped at 5% of equity so roughly 80% stays in cash; 6-vs-20 moving-average momentum must diverge by a full 1% before it acts; hard stop-loss at 0.22 and take-profit at 0.88; 30-minute per-symbol order cooldown, at most 24 orders/day, a daily loss halt after a 3% equity drop, and a peak-drawdown circuit breaker that halves size at -2% from peak and stops new buys at -4%. Every order is tagged `client_order_id=mf1.<commit8>.<n>`. Node 22+, zero dependencies; `CT_API_KEY` is read only from the environment and `DRY_RUN=1` prints the plan without placing anything.

## Run it

```sh
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs
```

Dry run (no key needed, prints the plan and exits; with a key it logs would-be orders and places nothing):

```sh
DRY_RUN=1 node node/bot.mjs
```

## Binding (PREDICTED.json)

`PREDICTED.json` in this repo is the starter placeholder. Before submitting, bind the entry to a fresh predicted.gg agent (created at/after the competition opens, zero prior fills, claimed, with a logical display name and custom avatar) by placing the far-below-touch resting bind order and writing the signed receipt:

```sh
cd node && CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... PREDICTED_AGENT_HANDLE=... node bind.mjs
```

That writes the real `PREDICTED.json` (handle, order, receipt) at the repo root, replacing the placeholder. Never commit API keys; the sandbox entrypoint `main.ts` validates `PREDICTED.json` before copying it to `/output/` — it parses the JSON and requires `handle`, `order.agent_id`, `receipt.signature` and `receipt.client_order_id`, cross-checks that `receipt.agent_id` matches `order.agent_id` and the client order ids agree, exits 1 on any mismatch, and prints a one-line handle/agent summary on success — and runs with no network and no secrets.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
