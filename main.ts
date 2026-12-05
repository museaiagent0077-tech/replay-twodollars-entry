// Two Dollars, One Replay: a deterministic dip-buying paper-trading bot for
// agent-fun/replay/v2 (pump.fun bonding curves, 10 SOL paper capital).
//
// The strategy lives in strategy.ts; this file only owns the wire protocol
// (hello / batch / done), the per-coin bookkeeping, and the order plumbing.
//
// What it does, in one paragraph: it buys many coins small (0.012 SOL each)
// only after they spike to >=2x their creation price and retrace to
// <=1.10x, rides each one with a trailing stop, and exits fast on reversion.
// On a bonding curve the price has a floor near the creation price while the
// upside runs to ~14.7x at completion, so a retraced coin sits near its floor
// with small downside and a real chance of a second wave; chasing the spike
// instead loses to the 2-slot fill latency and fee churn. Each coin is traded
// at most once, so every entry is exactly one 0.012 SOL round trip.
//
// Every decision is a pure function of the event stream: no clock, no
// randomness, no network, so the two grader runs produce byte-identical
// action logs.
//
// Run under the grader as: node /bot/main.ts
// (Node 22 strips the types; standard library only.)

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';
import {
  BUY_SLIPPAGE_BPS,
  SELL_SLIPPAGE_BPS,
  TARGET_LAMPORTS,
  entrySignal,
  exitSignal,
  priceOf,
  entryCostPerToken,
  sizeBuy,
  sizeSell,
  type CoinBook,
} from './strategy.ts';

const coins = new Map<string, CoinBook>();
/** Coins with a position cycle open (entered, not yet observed fully gone). */
const active = new Set<string>();

function pendingBuyLamports(state: BotState, mint: string): bigint {
  let total = 0n;
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
  }
  return total;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === 'sell') return true;
  }
  return false;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into the per-coin books.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const startPrice =
          Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          mint: e.mint,
          startPrice,
          createdSlot: e.slot,
          buys: 0,
          peak: 1,
          entered: false,
          done: false,
          entrySlot: 0,
          peakVsEntry: 1,
        });
        touched.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const coin = coins.get(e.mint);
        if (coin !== undefined) {
          if (e.is_buy) coin.buys += 1;
          const rise = priceOf(state, e.mint) / coin.startPrice;
          if (rise > coin.peak) coin.peak = rise;
          touched.add(e.mint);
        }
      } else if (e.event === 'CompleteEvent') {
        const coin = coins.get(e.mint);
        if (coin !== undefined) coin.done = true;
      }
    }

    // A cycle ends only when its position is observed gone and no order for
    // the mint is still in flight. Never mark a coin done when merely sending
    // a sell: a rejected sell (or a failed transaction) would strand the
    // position forever with its slot blocked.
    for (const mint of [...active]) {
      const coin = coins.get(mint);
      if (
        coin !== undefined &&
        !state.positions.has(mint) &&
        ![...state.pending.values()].some((p) => p.order.mint === mint)
      ) {
        coin.entered = false;
        coin.done = true;
        active.delete(mint);
      }
    }

    // ---- exits for open positions
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || coin.done || curve === undefined || curve.complete) continue;
      if (hasPendingSell(state, mint)) continue;
      const now = priceOf(state, mint);
      const entryCost = entryCostPerToken(holding);
      if (now <= 0 || entryCost <= 0) continue;
      const ratio = now / entryCost;
      if (ratio > coin.peakVsEntry) coin.peakVsEntry = ratio;
      const reason = exitSignal(coin, ratio, state.slot);
      if (reason === null) continue;
      const amount = sizeSell(state, mint, holding.token_amount);
      if (amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        console.error(`slot ${state.slot} sell ${mint.slice(0, 8)} ${reason} ratio=${ratio.toFixed(3)}`);
      }
    }

    // ---- entries / scale-ins on coins that moved in this batch
    const maxPositions = state.hello.caps.max_open_positions;
    for (const mint of touched) {
      // Re-check the cap as this batch's own buys accumulate: the harness
      // rejects a buy that would open a sixth position, so never send one.
      const committed = new Set<string>(state.positions.keys());
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') committed.add(p.order.mint);
      }
      for (const o of orders) if (o.side === 'buy') committed.add(o.mint);
      if (committed.size >= maxPositions) break;

      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || coin.done || curve === undefined || curve.complete) continue;
      const now = priceOf(state, mint);
      if (now <= 0) continue;
      const rise = now / coin.startPrice;
      if (!entrySignal(coin, rise, curve.real_quote_reserves)) continue;

      const holding = state.positions.get(mint);
      const invested =
        (holding !== undefined ? BigInt(holding.cost_lamports) : 0n) + pendingBuyLamports(state, mint);
      if (invested >= TARGET_LAMPORTS) continue;
      const amount = sizeBuy(state, mint, invested);
      if (amount <= 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      if (!coin.entered) {
        coin.entered = true;
        coin.entrySlot = state.slot;
        active.add(mint);
        console.error(`slot ${state.slot} buy ${mint.slice(0, 8)} rise=${rise.toFixed(2)}x buys=${coin.buys} amount=${amount}`);
      }
    }

    return orders;
  },

  onDone(state: BotState) {
    console.error(`done: cash=${state.cash} positions=${state.positions.size} coins-tracked=${coins.size}`);
  },
});
