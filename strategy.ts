// Pump.fun Replay Sprint Strategy
// Simple momentum + mean reversion strategy for agent-fun/replay/v2

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  maxBuyerShare: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  stakeSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  pyramid: boolean;
  rideRqSol: number;
  breakoutWindow: number;
  breakoutNear: number;
  maxChunkSol: number;
  holdIfUp: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  addIfUp: number;
  addNetSol: number;
  maxMain: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 35,
  minNetSol: 0.7,
  minBuys: 3,
  minBuyers: 4,
  minPriceUp: 0.04,
  maxPriceUp: 1.6,
  accel: 1.3,
  nearHigh: 0.92,
  maxBuyerShare: 0.45,
  minRqSol: 1.5,
  maxRqSol: 65,
  minAge: 450,
  stakeSol: 2.2,
  minBuySol: 0.02,
  buySlipBps: 1300,
  stopLoss: 0.18,
  trail: 0.28,
  trailArm: 0.04,
  fadeWindow: 14,
  fadeNetSol: 0.8,
  bigSellSol: 3,
  maxHold: 1400,
  cooldown: 140,
  maxEntries: 2,
  pyramid: true,
  rideRqSol: 900,
  breakoutWindow: 0,
  breakoutNear: 1,
  maxChunkSol: 1,
  holdIfUp: 0.12,
  initialSol: 0.055,
  addSol: 0.22,
  addStep: 0.015,
  addIfUp: 0.04,
  addNetSol: 0.4,
  maxMain: 4,
  targetCoins: 25,
  targetFills: 200,
  paceSecs: 300,
  probeSol: 0.01,
  maxProbes: 4,
  maxExposureSol: 5,
};

interface TradePoint {
  slot: number;
  isBuy: boolean;
  solAmount: number;
  buyer: Pubkey;
  price: number;
  realSolReserves: number;
}

interface CurveState {
  trades: TradePoint[];
  createdSlot: number | null;
  lastBuyPrice: number | null;
  lastBuySlot: number | null;
  entryCount: number;
  peakValue: number;
  costBasis: number;
  lastExitSlot: number | null;
  cooldownUntil: number | null;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const curveStates = new Map<Pubkey, CurveState>();
  let firstBatchSlot = -1;
  let totalFills = 0;
  let distinctCoins = 0;
  let coinsTraded = new Set<Pubkey>();
  let probeCount = 0;

  return {
    onHello(state: BotState) {
      firstBatchSlot = -1;
      totalFills = 0;
      distinctCoins = 0;
      coinsTraded = new Set();
      probeCount = 0;
      curveStates.clear();
      console.error('[Strategy] Hello:', {
        capital: state.hello.capital.lamports,
        caps: state.hello.caps,
        latency: state.hello.latency_slots,
        seed: state.hello.seed,
      });
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstBatchSlot === -1) firstBatchSlot = batch.slot;

      const orders: OrderInput[] = [];
      const caps = state.hello.caps;

      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          curveStates.set(event.mint, {
            trades: [],
            createdSlot: event.slot,
            lastBuyPrice: null,
            lastBuySlot: null,
            entryCount: 0,
            peakValue: 0,
            costBasis: 0,
            lastExitSlot: null,
            cooldownUntil: null,
          });
        } else if (event.event === 'TradeEvent') {
          const curve = curveStates.get(event.mint);
          if (curve) {
            const price = Number(event.real_quote_reserves) / Number(event.real_token_reserves);
            curve.trades.push({
              slot: event.slot,
              isBuy: event.is_buy,
              solAmount: Number(event.sol_amount) / Number(LAMPORTS_PER_SOL),
              buyer: event.user,
              price,
              realSolReserves: Number(event.real_quote_reserves) / Number(LAMPORTS_PER_SOL),
            });
            const cutoff = event.slot - params.window - 50;
            curve.trades = curve.trades.filter(t => t.slot > cutoff);
          }
        } else if (event.event === 'CompleteEvent') {
          const curve = curveStates.get(event.mint);
          if (curve) {
            curve.trades = [];
            curve.createdSlot = null;
          }
        }
      }

      for (const fill of batch.fills) {
        if (fill.status === 'filled') {
          totalFills++;
          if (fill.side === 'buy') {
            coinsTraded.add(fill.mint);
            distinctCoins = coinsTraded.size;
          }
        }
      }

      const positions = new Map(state.positions);
      const openPositionCount = positions.size;
      const pendingBuys = Array.from(state.pending.values()).filter(p => p.order.side === 'buy').length;
      let committedPositions = openPositionCount + pendingBuys;
      let freeCash = state.freeCashLamports();
      const txFee = state.txFeeLamports();

      const elapsedSecs = (batch.slot - firstBatchSlot) * 0.4;
      const paceRatio = Math.min(1, elapsedSecs / params.paceSecs);
      const targetCoinsNow = params.targetCoins * paceRatio;
      const targetFillsNow = params.targetFills * paceRatio;
      const needProbe = distinctCoins < targetCoinsNow || totalFills < targetFillsNow;

      for (const [mint, curve] of curveStates) {
        if (curve.trades.length === 0) continue;
        if (curve.createdSlot === null) continue;

        const age = batch.slot - curve.createdSlot;
        if (age < params.minAge) continue;

        const holding = positions.get(mint);
        const isHolding = holding && holding.token_amount > 0n;
        const hasPendingBuy = Array.from(state.pending.values()).some(p => p.order.side === 'buy' && p.order.mint === mint);

        if (curve.cooldownUntil && batch.slot < curve.cooldownUntil) continue;

        const windowStart = batch.slot - params.window;
        const windowTrades = curve.trades.filter(t => t.slot >= windowStart);
        if (windowTrades.length < params.minBuys) continue;

        const buys = windowTrades.filter(t => t.isBuy);
        const sells = windowTrades.filter(t => !t.isBuy);
        const buySol = buys.reduce((sum, t) => sum + t.solAmount, 0);
        const sellSol = sells.reduce((sum, t) => sum + t.solAmount, 0);
        const netSol = buySol - sellSol;
        const distinctBuyers = new Set(buys.map(t => t.buyer)).size;
        const maxBuyerSol = Math.max(...buys.map(t => t.solAmount), 0);
        const buyerShare = buySol > 0 ? maxBuyerSol / buySol : 1;

        const currentPrice = windowTrades[windowTrades.length - 1].price;
        const windowStartPrice = windowTrades[0].price;
        const priceUp = windowStartPrice > 0 ? (currentPrice - windowStartPrice) / windowStartPrice : 0;
        const windowHigh = Math.max(...windowTrades.map(t => t.price));
        const nearHigh = windowHigh > 0 ? currentPrice / windowHigh : 0;

        const midSlot = batch.slot - params.window / 2;
        const olderBuys = buys.filter(t => t.slot < midSlot);
        const newerBuys = buys.filter(t => t.slot >= midSlot);
        const olderNet = olderBuys.reduce((sum, t) => sum + t.solAmount, 0) -
                         sells.filter(t => t.slot < midSlot).reduce((sum, t) => sum + t.solAmount, 0);
        const newerNet = newerBuys.reduce((sum, t) => sum + t.solAmount, 0) -
                         sells.filter(t => t.slot >= midSlot).reduce((sum, t) => sum + t.solAmount, 0);
        const accel = olderNet > 0 ? newerNet / olderNet : (newerNet > 0 ? 2 : 0);

        const latestTrade = windowTrades[windowTrades.length - 1];
        const realSolReserves = latestTrade.realSolReserves;

        const canEnter = !isHolding && !hasPendingBuy && committedPositions < caps.max_open_positions;
        const entrySignal = canEnter &&
          netSol >= params.minNetSol &&
          buys.length >= params.minBuys &&
          distinctBuyers >= params.minBuyers &&
          priceUp >= params.minPriceUp &&
          priceUp <= params.maxPriceUp &&
          accel >= params.accel &&
          nearHigh >= params.nearHigh &&
          buyerShare <= params.maxBuyerShare &&
          realSolReserves >= params.minRqSol &&
          realSolReserves <= params.maxRqSol &&
          curve.entryCount < params.maxEntries;

        let exitSignal = false;

        if (isHolding) {
          const tokenAmount = Number(holding.token_amount) / Number(LAMPORTS_PER_SOL);
          const costLamports = Number(holding.cost_lamports);
          const costSol = costLamports / Number(LAMPORTS_PER_SOL);
          const currentValue = tokenAmount * currentPrice;
          const pnlRatio = costSol > 0 ? (currentValue - costSol) / costSol : 0;

          if (currentValue > curve.peakValue) {
            curve.peakValue = currentValue;
          }

          if (pnlRatio <= -params.stopLoss) {
            exitSignal = true;
          }
          else if (curve.peakValue > 0 && currentValue < curve.peakValue * (1 - params.trail) && currentValue >= costSol * (1 + params.trailArm)) {
            exitSignal = true;
          }
          else if (params.fadeWindow > 0) {
            const fadeTrades = curve.trades.filter(t => t.slot >= batch.slot - params.fadeWindow);
            const fadeBuys = fadeTrades.filter(t => t.isBuy);
            const fadeSells = fadeTrades.filter(t => !t.isBuy);
            const fadeNet = fadeBuys.reduce((sum, t) => sum + t.solAmount, 0) -
                           fadeSells.reduce((sum, t) => sum + t.solAmount, 0);
            if (fadeNet < -params.fadeNetSol) {
              exitSignal = true;
            }
          }
          if (!exitSignal && params.bigSellSol > 0) {
            const bigSell = sells.find(t => t.solAmount >= params.bigSellSol);
            if (bigSell) {
              exitSignal = true;
            }
          }
          if (!exitSignal && params.maxHold > 0 && curve.lastBuySlot) {
            const heldSlots = batch.slot - curve.lastBuySlot;
            const upEnough = pnlRatio >= params.holdIfUp;
            if (heldSlots >= params.maxHold && !upEnough) {
              exitSignal = true;
            }
          }
        }

        if (entrySignal) {
          const maxBuyLamports = state.maxBuyLamports(mint);
          if (maxBuyLamports < BigInt(params.minBuySol * Number(LAMPORTS_PER_SOL))) continue;

          const stakeLamports = BigInt(params.initialSol * Number(LAMPORTS_PER_SOL));
          const amount = maxBuyLamports < stakeLamports ? maxBuyLamports : stakeLamports;
          const amountSol = Number(amount) / Number(LAMPORTS_PER_SOL);

          if (amountSol < params.minBuySol) continue;
          if (freeCash < amount + txFee) continue;

          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: params.buySlipBps,
            client_id: state.clientId(),
          });

          curve.lastBuyPrice = currentPrice;
          curve.lastBuySlot = batch.slot;
          curve.costBasis = amountSol;
          curve.peakValue = amountSol;
          curve.entryCount++;

          freeCash -= amount + txFee;
          committedPositions++;
        }

        if (exitSignal && isHolding) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 10000,
            client_id: state.clientId(),
          });

          curve.lastExitSlot = batch.slot;
          curve.cooldownUntil = batch.slot + params.cooldown;
          curve.lastBuyPrice = null;
          curve.lastBuySlot = null;
        }

        if (params.pyramid && isHolding && !exitSignal && !hasPendingBuy && committedPositions < caps.max_open_positions) {
          const tokenAmount = Number(holding.token_amount) / Number(LAMPORTS_PER_SOL);
          const costLamports = Number(holding.cost_lamports);
          const costSol = costLamports / Number(LAMPORTS_PER_SOL);
          const currentValue = tokenAmount * currentPrice;
          const pnlRatio = costSol > 0 ? (currentValue - costSol) / costSol : 0;

          const addSignal =
            curve.lastBuyPrice !== null &&
            currentPrice >= curve.lastBuyPrice * (1 + params.addStep) &&
            pnlRatio >= params.addIfUp &&
            netSol >= params.addNetSol &&
            curve.entryCount < params.maxEntries;

          if (addSignal) {
            const maxBuyLamports = state.maxBuyLamports(mint);
            const addLamports = BigInt(params.addSol * Number(LAMPORTS_PER_SOL));
            const amount = maxBuyLamports < addLamports ? maxBuyLamports : addLamports;
            const amountSol = Number(amount) / Number(LAMPORTS_PER_SOL);

            if (amountSol >= params.minBuySol && freeCash >= amount + txFee) {
              orders.push({
                side: 'buy',
                mint,
                quote_lamports: amount,
                max_slippage_bps: params.buySlipBps,
                client_id: state.clientId(),
              });

              curve.lastBuyPrice = currentPrice;
              curve.lastBuySlot = batch.slot;
              curve.costBasis += amountSol;
              freeCash -= amount + txFee;
              committedPositions++;
            }
          }
        }
      }

      if (needProbe && probeCount < params.maxProbes && committedPositions < caps.max_open_positions) {
        for (const [mint, curve] of curveStates) {
          if (curve.trades.length < 5) continue;
          const holding = positions.get(mint);
          if (holding && holding.token_amount > 0n) continue;
          if (Array.from(state.pending.values()).some(p => p.order.mint === mint)) continue;

          const latestTrade = curve.trades[curve.trades.length - 1];
          if (latestTrade.realSolReserves < 2) continue;

          const maxBuyLamports = state.maxBuyLamports(mint);
          const probeLamports = BigInt(params.probeSol * Number(LAMPORTS_PER_SOL));
          const amount = maxBuyLamports < probeLamports ? maxBuyLamports : probeLamports;

          if (Number(amount) / Number(LAMPORTS_PER_SOL) >= params.minBuySol && freeCash >= amount + txFee) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: amount,
              max_slippage_bps: 10000,
              client_id: state.clientId(),
            });
            probeCount++;
            freeCash -= amount + txFee;
            committedPositions++;
            break;
          }
        }
      }

      if (orders.length > caps.max_orders_per_batch) {
        orders.length = caps.max_orders_per_batch;
      }

      return orders;
    },

    onDone(state: BotState, done: any) {
      console.error('[Strategy] Done:', {
        finalCash: done.account.cash_lamports,
        positions: done.account.positions.length,
        totalFills,
        distinctCoins,
        probeCount,
      });
    },
  };
}