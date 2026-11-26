// Pump.fun Replay Sprint Bot
// Entry point for agent-fun/replay/v2

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
