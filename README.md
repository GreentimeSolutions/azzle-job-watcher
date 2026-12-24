# Azzle $5+ job watcher

Free off-box GitHub Actions watcher for Azzle Nano (USDC) and Azzle V2 standard/micro (AZL) jobs on Base.

Every 30 minutes it reads the pinned Base contracts (read-only `eth_call`; never signs or moves funds) and fires the
`azzle-5-job-watcher` routine webhook only when a brand-new, currently joinable task paying at least $5 USD opens.

## Joinable rules
- Nano: registry state MODE, plus the mode's own open rule (verified Base sources):
  - Bounty: status OPEN (1), before submitDeadline, fewer than 16 submissions
  - Duel: status 1, before submitDeadline, a free seat
  - Red Team: OPEN and no builder before buildDeadline (claim build), or ATTACK before attackDeadline (bug reports)
  - Success Bet: OPEN, no worker yet, before claimDeadline
  - Ascending Auction: AUCTION, before auctionEnd (payout = current price)
  - Swarm: OPEN, before submitDeadline, not full (payout = pool)
- V2 standard/micro: state POSTED and deadline in the future. AZL converted to USD with the onchain oracle par quote
  (`quoteUsdForAzlPar`), falling back to the top Base DEX price on DexScreener when the oracle reports invalid.

## State
`seen.json` lives on the `state` branch so each task id alerts at most once. The first run records any currently
qualifying tasks as a baseline without alerting.

## Config
- Secret `AZZLE_WEBHOOK_SECRET`: bearer secret for the routine webhook.
- `AZZLE_WEBHOOK_URL`: webhook URL (secret or variable).

## Local
```
node watch.mjs --test
node watch.mjs --dry-run
```
