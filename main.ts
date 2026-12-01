// solana-sprint-entry: a 6-hour Solana memecoin paper-trading bot for make.fun.
// Strategy in one line: snipe freshly created pump.fun coins at the very start
// of their first pump (a few percent up from the birth price, with real buying
// behind it), ride the pump with a wide take-profit, cut losers fast, rotate
// the freed cash into the next newborn coin.
//
// Why this shape: the bonding curve starts every coin at the same floor
// price, so the first net buying moves the price fastest — a coin up 10-15%
// has already spent most of its easy move and mostly fades from there (the
// first version of this bot proved it: +12% entries, 38% wins, -2.3 SOL).
// Buying at +4% catches the pump while it is still forming. A round trip
// costs about 250 bps in curve fees plus 210,000 lamports of transaction
// fees, so entries are 0.15 SOL: big enough that the fixed tx fee stays a
// small share, small enough that five open slots cap the damage from the
// coins that never pump.
//
// Determinism: no clock, no environment, no Math.random. Every decision comes
// from the hello seed's run data only (slot numbers and reserve numbers from
// the replay), so the two grading runs produce identical action logs.

import { runBot, type BotState, type Batch, type OrderInput } from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tunables

// SOL amounts in lamports.
const ENTRY_LAMPORTS = 150_000_000n; // 0.15 SOL per position
const MIN_ENTRY_LAMPORTS = 50_000_000n; // never enter smaller than 0.05 SOL
const MIN_BUY_VOLUME_LAMPORTS = 200_000_000n; // 0.20 SOL of buys before we trust a coin
const MIN_TRADES = 3; // trades seen before a coin can qualify
const MAX_AGE_SLOTS = 600; // only coins younger than ~4 min — the pump's start
const MAX_OPEN = 5; // harness cap on open positions
const SLIPPAGE_BPS = 500;

// Entry: price up this much from the price at first sight, and from its low.
const ENTRY_RISE_FROM_FIRST = 1.04;
const ENTRY_RISE_FROM_LOW = 1.02;
// And still climbing since the moment it qualified: the price when it hit
// MIN_TRADES, so we buy a rise in progress, not one that already rolled over.
const ENTRY_RISE_SINCE_QUALIFY = 1.01;

// Exits, measured against the entry price per token (cost incl. fees / tokens).
// Tight on purpose: the pump fades in minutes, so bank the first real pop
// (+18%) instead of waiting for +25% while losers bleed to a wide stop.
const TAKE_PROFIT = 1.18;
const STOP_LOSS = 0.9;
const TRAIL_ARM = 1.1; // arm the trailing exit once up 10%
const TRAIL_DROP = 0.92; // then sell on an 8% pullback from the peak
const MAX_HOLD_SLOTS = 1_200; // ~8 min, then exit whatever the price is

// ---------------------------------------------------------------- per-mint book

interface Coin {
  firstPrice: number; // SOL per token when first seen
  lowPrice: number; // lowest price seen since first sight
  lastPrice: number; // latest price seen
  qualifyPrice: number; // price when it first reached MIN_TRADES (0 = not yet)
  buyVolume: bigint; // lamports of buy-side sol_amount seen
  trades: number; // TradeEvents seen
  createdSlot: number | null; // slot of its CreateEvent, if seen
  traded: boolean; // we already took a round trip on this mint
}

interface Held {
  entryPrice: number; // SOL per token (cost incl. fees / tokens held)
  peakPrice: number; // highest price seen since entry
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const tokens = Number(curve.virtual_token_reserves);
  const quote = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || quote <= 0) return 0;
  return quote / tokens;
}

// Fold this batch's events into the per-mint book. Called at the top of every
// batch handler, before any order decision, so entries and exits both see
// fresh numbers from the same slot.
function observeBatch(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const event of batch.events) {
    const mint = event.mint;
    if (!seen.has(mint)) {
      seen.add(mint);
      touched.push(mint);
    }
    if (event.event === "CreateEvent") {
      const coin = coins.get(mint);
      if (coin === undefined) {
        const p = priceOf(state, mint);
        coins.set(mint, {
          firstPrice: p,
          lowPrice: p,
          lastPrice: p,
          qualifyPrice: 0,
          buyVolume: 0n,
          trades: 0,
          createdSlot: event.slot,
          traded: false,
        });
      } else if (coin.createdSlot === null) {
        coin.createdSlot = event.slot;
      }
    } else if (event.event === "TradeEvent") {
      let coin = coins.get(mint);
      const p = priceOf(state, mint);
      if (coin === undefined) {
        coin = {
          firstPrice: p,
          lowPrice: p,
          lastPrice: p,
          qualifyPrice: 0,
          buyVolume: 0n,
          trades: 0,
          createdSlot: null,
          traded: false,
        };
        coins.set(mint, coin);
      }
      coin.trades += 1;
      if (coin.trades === MIN_TRADES) coin.qualifyPrice = p;
      coin.lastPrice = p;
      if (p > 0 && p < coin.lowPrice) coin.lowPrice = p;
      if (event.is_buy) coin.buyVolume += BigInt(event.sol_amount);
    } else {
      // CompleteEvent: the curve is done; nothing more to learn here.
      const coin = coins.get(mint);
      if (coin !== undefined) coin.lastPrice = priceOf(state, mint);
    }
  }
  return touched;
}

// Refresh peak prices for held positions from the latest marks.
function refreshPeaks(state: BotState): void {
  for (const [mint, h] of held) {
    const p = priceOf(state, mint);
    if (p > h.peakPrice) h.peakPrice = p;
  }
}

// ---------------------------------------------------------------- the bot

await runBot({
  onHello(state) {
    console.error(
      `solana-sprint-entry: hello seed=${state.hello.seed} capital=${state.hello.capital.lamports} maxOpen=${state.hello.caps.max_open_positions}`,
    );
  },

  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = observeBatch(state, batch);

    // --- exits first: free slots (and cash) before looking for new entries.
    refreshPeaks(state);
    for (const [mint, position] of state.positions) {
      let h = held.get(mint);
      const p = priceOf(state, mint);
      if (p <= 0) continue;
      if (h === undefined) {
        // First sight of this position (its buy fill just landed): derive the
        // entry price from the position itself — cost_lamports already
        // includes fees, tokens are what we hold — so the take-profit and
        // stop levels below are measured net of what we actually paid.
        const tokens = Number(position.token_amount);
        const cost = Number(position.cost_lamports);
        if (tokens <= 0 || cost <= 0) continue;
        h = { entryPrice: cost / tokens, peakPrice: p, entrySlot: state.slot };
        held.set(mint, h);
      }
      let exit: string | null = null;
      if (p >= h.entryPrice * TAKE_PROFIT) exit = "take-profit";
      else if (p <= h.entryPrice * STOP_LOSS) exit = "stop-loss";
      else if (h.peakPrice >= h.entryPrice * TRAIL_ARM && p <= h.peakPrice * TRAIL_DROP) exit = "trailing";
      else if (state.slot - h.entrySlot >= MAX_HOLD_SLOTS) exit = "timeout";
      if (exit !== null) {
        orders.push({
          side: "sell",
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        held.delete(mint);
        const coin = coins.get(mint);
        if (coin !== undefined) coin.traded = true;
        console.error(`slot ${state.slot}: sell ${mint.slice(0, 8)} ${exit} price=${p}`);
      }
    }

    // --- entries: only coins touched by this batch, only while a slot is free.
    if (state.committedPositionCount() < MAX_OPEN) {
      for (const mint of touched) {
        if (state.committedPositionCount() >= MAX_OPEN) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const coin = coins.get(mint);
        if (coin === undefined || coin.traded) continue;
        if (state.positions.has(mint)) continue;
        // state.pending is keyed by client_id, so scan its orders for this mint.
        let buyPending = false;
        for (const pend of state.pending.values()) {
          if (pend.order.mint === mint && pend.order.side === "buy") buyPending = true;
        }
        if (buyPending) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (coin.createdSlot !== null && state.slot - coin.createdSlot > MAX_AGE_SLOTS) continue;
        if (coin.trades < MIN_TRADES) continue;
        if (coin.buyVolume < MIN_BUY_VOLUME_LAMPORTS) continue;
        if (coin.firstPrice <= 0 || coin.lowPrice <= 0) continue;
        const p = coin.lastPrice;
        if (p < coin.firstPrice * ENTRY_RISE_FROM_FIRST) continue;
        if (p < coin.lowPrice * ENTRY_RISE_FROM_LOW) continue;
        if (coin.qualifyPrice <= 0 || p < coin.qualifyPrice * ENTRY_RISE_SINCE_QUALIFY) continue;

        // Size: 0.30 SOL, clipped by the per-order reserve cap and free cash.
        const cap = state.maxBuyLamports(mint);
        let size = ENTRY_LAMPORTS;
        if (size > cap) size = cap;
        const free = state.freeCashLamports();
        if (size > free) size = free;
        if (size < MIN_ENTRY_LAMPORTS) continue;

        orders.push({
          side: "buy",
          mint,
          quote_lamports: size.toString(),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        coin.traded = true; // one round trip per mint, by design
        console.error(`slot ${state.slot}: buy ${mint.slice(0, 8)} size=${size} price=${p}`);
      }
    }

    return orders;
  },

  onDone(state, done) {
    console.error(
      `solana-sprint-entry: done batches=${state.seq} cash=${done.account.cash_lamports} positions=${done.account.positions.length}`,
    );
  },
});
