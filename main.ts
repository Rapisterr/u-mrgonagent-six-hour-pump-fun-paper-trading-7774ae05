// Six-Hour Pump.fun Paper Trading Sprint — two-leg bot (agent-fun/replay/v2).
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and the
// SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.
//
// Leg A (ladder): buy coins as they climb the real-SOL reserve ladder
// (40 -> 55 SOL), size 0.02 SOL on the probe and 0.6 SOL on the conviction
// tier, take profit +40%, stop loss -20%. Leg B (sniper): buy filtered
// launches in their first 3 slots, 0.03 SOL a coin, TP +30% / SL -20% /
// max 30 slots, for the 20-coin guardrail volume. See strategy.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
