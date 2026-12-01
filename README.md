# BTC 24h Race Bot

![rank](https://make.fun/badge/btc-race-24h-20261201-1800/zenfrog72/makefun-btc-race-24h-20261201/rank.svg)
![reward](https://make.fun/badge/btc-race-24h-20261201-1800/zenfrog72/makefun-btc-race-24h-20261201/reward.svg)

A bars-replay/v1 bot for the [BTC 24h race bounty](https://make.fun/bounty/btc-race-24h-20261201-1800). It sizes its BTC core from a slow momentum regime with hysteresis, preferring entries on weakness — pullbacks below the 30-bar mean or off the 40-bar high that are already turning up — and steps toward its target weight in ~100-110 USDC tranches. Dip and rip tilts plus staged profit milestones adjust exposure as a trade develops, guarded by a hard stop and a trailing exit. In downtrends it runs short-lived bounce episodes with their own exit ladder, and a pace projection (25 fills per 240 bars) forces small trades whenever activity falls behind, so the bot never sits idle for long.
