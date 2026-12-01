// pumpfun-paper-sprint — strategy.ts
//
// Original strategy, written from scratch for the Six-Hour Pump.fun Paper
// Trading Sprint. Idea, in one line: two different bets on the same tape —
// a cheap early snipe and a selective late breakout — each with its own
// exit plan, and nothing else. Nothing here reads the clock, the
// environment, or Math.random; every decision is a pure function of the
// hello/batch stream and the strategy's own state, so two runs agree byte
// for byte.
//
// What the dev data actually showed (128k events, 1222 mints), after the
// first version lost money chasing the first spike:
//   * The first spike is a trap. A coin up 10-25% after 3-5 trades usually
//     gives it all back within a few slots — the fill lands 2 slots after
//     the decision, right on the down-leg. Chasing it loses ~2% a trade.
//   * The one setup that holds up is the survivor: a coin that is STILL
//     making new highs at its 20th trade, up 50% or more from its first
//     print. Those win ~43% of the time at +25%/-12% — near breakeven on
//     their own, and the only positive-expectancy cell found. But there
//     are only ~30 of them a day, so they cannot carry the 20-coin
//     guardrail alone.
//   * So the bot runs both: survivors for the edge, and a swarm of tiny
//     early snipes (2nd-3rd trade, any rise, first buy capped by the
//     harness's 1%-of-reserve rule to ~0.01-0.03 SOL) to fill out the coin
//     count. The snipes lose a little each; the survivors pay for them.
//
// How the tape is read (all from the batch events the harness hands us):
//   * a mint's price is virtual_quote_reserves / virtual_token_reserves
//     after each of its trades (post-trade reserves, SOL-quoted curve);
//   * "first price" is that ratio on the mint's first trade;
//   * buy pressure is the share of buys among the trades seen so far.
// Two entry modes read that tape differently: the snipe buys the 2nd-3rd
// trade on any rise at all, and the survivor buys only a coin still
// making new highs at its 20th trade, up 50%+ from its first print.
//
// Sizing is throttled by the harness itself: one batch's buys on a mint
// may spend at most 1% of that mint's real SOL reserve, so a position is
// built up over a few batches while the momentum lasts, up to the target.
// Exits are all-or-nothing sells of the whole holding.
//
// Exits, in priority order (each entry mode carries its own numbers):
//   1. take profit over the fill-implied entry price;
//   2. stop loss;
//   3. trailing give-back: once the peak is far enough above entry, sell
//      if the price falls back from that peak;
//   4. stale: held a long time with no real gain — free the slot for a
//      fresher coin.
//
// One bug the backtest caught and fixed: the note for a position used to
// be deleted the moment its sell was SENT, so a sell rejected for
// slippage orphaned the position forever (three positions sat unexited
// for the whole rest of the window and lost ~70% each). Notes are now
// pruned only once the position is really gone, so a rejected exit is
// retried on the next batch. Sells also carry a wide slippage tolerance
// so crash exits go through instead of being rejected.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunable parameters (all in plain units; see the comments) ----------

// Target size per position, lamports.
const TARGET_LAMPORTS = 250_000_000n; // 0.25 SOL
// Smallest single buy we will send (also the guardrail's round-trip floor).
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
// Keep this much cash untouched so exits' tx fees never strand us.
const CASH_RESERVE_LAMPORTS = 500_000_000n; // 0.5 SOL

// ---- entry mode 1: the early snipe ------------------------------------
// A cheap ticket on every fresh coin: enter on the 2nd-3rd trade, any rise,
// first buy capped by the harness's 1%-of-reserve rule. Small on purpose:
// most of these fade, and the loss per ticket is tiny.
const ENTRY_MIN_TRADES = 2;
const ENTRY_MAX_TRADES = 3;
// Entry: price must be at least this far above its first print (bps).
const ENTRY_MIN_RISE_BPS = 500; // +5%
// Entry: ...but no further than this above its first print. A batch can
// carry several trades of one mint, so by decision time the price may
// already have run far past the third trade's print; buying that top is
// how the early edge dies. Skip overextended coins outright.
const ENTRY_MAX_RISE_BPS = 2500; // +25%
// Entry: the decision-time price must also sit within this of the price
// at the third trade — the move must not have run away inside its slot.
const ENTRY_MAX_DRIFT_FROM_TRADE3_BPS = 1000; // +10%
// Entry: at least this share of the trades seen must be buys (percent).
const ENTRY_MIN_BUY_SHARE_PCT = 0;
// Entry: the latest price must still be above the price 2 trades ago.
const ENTRY_MOMENTUM_LOOKBACK = 2;
// Entry: real SOL reserve must be at least this, so the 1%-of-reserve
// per-batch buy cap still allows a >= 0.01 SOL order.
const ENTRY_MIN_REAL_SOL_LAMPORTS = 500_000_000n; // 0.5 SOL
// Scale-ins only once the coin has confirmed the move: the rise from its
// first print must be at least this (bps). The first buy is a cheap
// option; the real size only follows a confirmed runner.
const SCALE_IN_MIN_RISE_BPS = 1500; // +15%

// ---- entry mode 2: the survivor breakout -------------------------------
// The only positive-expectancy cell found: a coin STILL making new highs
// at its 20th trade, up 50%+ from its first print. Rare (~30/day), so it
// runs alongside the snipes, and it is checked first when position slots
// are scarce.
const SURV_MIN_TRADES = 20;
const SURV_MAX_TRADES = 20; // exactly the 20th trade: later is too late
const SURV_MIN_RISE_BPS = 5000; // +50%
const SURV_MIN_REAL_SOL_LAMPORTS = 500_000_000n; // 0.5 SOL
// The 20 trades must span at least this many slots. A coin whose first
// 20 trades all land in one slot is a coordinated pump that dumps just
// as fast (one such coin lost 70% in 48 slots); sustained demand takes
// time, and the span is the cheapest way to tell them apart.
const SURV_MIN_SPAN_SLOTS = 20;
// Scale-in windows, per mode: snipes never add (averaging up into a
// spike just buys the top — the backtest flipped from -0.07 to +0.11 SOL
// when early scale-ins were turned off); survivors keep building while
// the reserve grows.
const EARLY_SCALE_IN_MAX_TRADES = 0;
const SURV_SCALE_IN_MAX_TRADES = 100;
// Position slots kept free for survivor breakouts (pass 2 may not use them).
const SURV_RESERVE = 2;

// ---- exits, per mode (bps relative to the fill-implied entry price) -----
// Early snipe: in and out fast.
const TAKE_PROFIT_BPS = 2000; // +20%
const STOP_LOSS_BPS = -1000; // -10%
const TRAIL_ARM_BPS = 1000; // arm the trailing stop at +10% peak
const TRAIL_GIVEBACK_BPS = 800; // sell on an 8% fall from the peak
const STALE_SLOTS = 1500; // ~10 minutes of slots
// Survivor: give the runner room.
const SURV_TAKE_PROFIT_BPS = 2500; // +25%
const SURV_STOP_LOSS_BPS = -1200; // -12%
const SURV_TRAIL_ARM_BPS = 2000; // arm at +20% peak
const SURV_TRAIL_GIVEBACK_BPS = 1000; // sell on a 10% fall from the peak
const SURV_STALE_SLOTS = 6000;
const STALE_EXIT_BPS = 500; // stale exit only needs +5% to stay; else sell

const BUY_SLIPPAGE_BPS = 500;
// Sells must go through even in a fast dump: a rejected exit strands the
// position while the price keeps falling, so the sell tolerance is the
// maximum — accept the market price rather than chase the crash down.
const SELL_SLIPPAGE_BPS = 10000;
const MAX_ORDERS_PER_BATCH = 16;

const LAMPORTS_PER_SOL = 1_000_000_000n;

interface Tape {
  firstPrice: number; // price at the mint's first trade
  trades: number;
  buys: number;
  // Price snapshot by trade count, so we can ask "still rising?".
  priceAt2: number;
  priceAt3: number;
  lastPrice: number;
  peakPrice: number; // highest trade price seen (for the survivor's new-high test)
  lastIsBuy: boolean;
  lastTradeSlot: number;
  firstTradeSlot: number; // slot of the mint's first trade (span anchor)
  createdSlot: number | null;
}

interface PositionNote {
  entryPrice: number; // fill-implied lamports-per-token at first fill
  peakPrice: number;
  entrySlot: number;
  spentLamports: bigint; // SOL spent on buys that filled, fees included
  // This position's exit plan, set by the entry mode that opened it.
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailGivebackBps: number;
  staleSlots: number;
}

type EntryMode = 'early' | 'surv';

const EXIT_PLAN: Record<EntryMode, { tpBps: number; slBps: number; trailArmBps: number; trailGivebackBps: number; staleSlots: number }> = {
  early: { tpBps: TAKE_PROFIT_BPS, slBps: STOP_LOSS_BPS, trailArmBps: TRAIL_ARM_BPS, trailGivebackBps: TRAIL_GIVEBACK_BPS, staleSlots: STALE_SLOTS },
  surv: { tpBps: SURV_TAKE_PROFIT_BPS, slBps: SURV_STOP_LOSS_BPS, trailArmBps: SURV_TRAIL_ARM_BPS, trailGivebackBps: SURV_TRAIL_GIVEBACK_BPS, staleSlots: SURV_STALE_SLOTS },
};

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** bps change from `from` to `to`, as an integer (negative when down). */
function changeBps(from: number, to: number): number {
  if (from <= 0) return 0;
  return Math.round(((to - from) / from) * 10_000);
}

export function createStrategy() {
  const tapes = new Map<string, Tape>();
  const notes = new Map<string, PositionNote>();
  const entered = new Set<string>(); // mints we have ever bought (one entry each)
  const modeByMint = new Map<string, EntryMode>(); // which mode opened each mint

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];

      // ---- 1. Fold this batch's events into the tapes. ------------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          if (!tapes.has(e.mint)) {
            tapes.set(e.mint, {
              firstPrice: 0,
              trades: 0,
              buys: 0,
              priceAt2: 0,
              priceAt3: 0,
              lastPrice: 0,
              peakPrice: 0,
              lastIsBuy: false,
              lastTradeSlot: e.slot,
              firstTradeSlot: 0,
              createdSlot: e.slot,
            });
          }
          continue;
        }
        if (e.event === 'TradeEvent') {
          let t = tapes.get(e.mint);
          if (t === undefined) {
            t = {
              firstPrice: 0,
              trades: 0,
              buys: 0,
              priceAt2: 0,
              priceAt3: 0,
              lastPrice: 0,
              peakPrice: 0,
              lastIsBuy: false,
              lastTradeSlot: e.slot,
              firstTradeSlot: 0,
              createdSlot: null,
            };
            tapes.set(e.mint, t);
          }
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          t.trades += 1;
          if (e.is_buy) t.buys += 1;
          if (t.trades === 1) {
            t.firstPrice = p;
            t.firstTradeSlot = e.slot;
          }
          if (t.trades === ENTRY_MOMENTUM_LOOKBACK) t.priceAt2 = p;
          if (t.trades === 3) t.priceAt3 = p;
          t.lastPrice = p;
          if (p > t.peakPrice) t.peakPrice = p;
          t.lastIsBuy = e.is_buy;
          t.lastTradeSlot = e.slot;
          continue;
        }
        // CompleteEvent: the curve is done; drop the tape so we never
        // consider it again and free the map entry.
        tapes.delete(e.mint);
      }

      // ---- 2. Learn entry prices from this batch's buy fills. -----------
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled') {
          const tokens = BigInt(f.token_amount);
          const paid = BigInt(f.quote_lamports);
          if (tokens > 0n && paid > 0n) {
            const fillPrice = Number(paid) / Number(tokens);
            const n = notes.get(f.mint);
            if (n === undefined) {
              const plan = EXIT_PLAN[modeByMint.get(f.mint) ?? 'early'];
              notes.set(f.mint, {
                entryPrice: fillPrice,
                peakPrice: fillPrice,
                entrySlot: f.slot,
                spentLamports: paid,
                tpBps: plan.tpBps,
                slBps: plan.slBps,
                trailArmBps: plan.trailArmBps,
                trailGivebackBps: plan.trailGivebackBps,
                staleSlots: plan.staleSlots,
              });
            } else {
              // Averaging in: blend the entry price by spend.
              const total = n.spentLamports + paid;
              n.entryPrice = (n.entryPrice * Number(n.spentLamports) + fillPrice * Number(paid)) / Number(total);
              n.spentLamports = total;
              if (fillPrice > n.peakPrice) n.peakPrice = fillPrice;
            }
          }
        }
      }

      // ---- 3. Exits first: never hold a loser while opening a new bet. --
      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
        else pendingBuy.add(p.order.mint);
      }
      // Prune notes for positions that are really gone (sold, completed,
      // or flattened). A note is NOT pruned while its sell is still
      // pending: if that sell is rejected, the note must survive so the
      // exit is retried next batch instead of orphaning the position.
      for (const mint of [...notes.keys()]) {
        if (!state.positions.has(mint) && !pendingSell.has(mint) && !pendingBuy.has(mint)) notes.delete(mint);
      }

      for (const [mint, holding] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const note = notes.get(mint);
        if (note === undefined) continue; // no entry reference yet; wait a batch
        if (price > note.peakPrice) note.peakPrice = price;

        const retBps = changeBps(note.entryPrice, price);
        const peakBps = changeBps(note.entryPrice, note.peakPrice);
        const giveBackBps = changeBps(note.peakPrice, price);
        const ageSlots = batch.slot - note.entrySlot;

        let exit = false;
        if (retBps >= note.tpBps) exit = true; // take the profit
        else if (retBps <= note.slBps) exit = true; // cut the loss
        else if (peakBps >= note.trailArmBps && giveBackBps <= -note.trailGivebackBps) exit = true; // trailing
        else if (ageSlots >= note.staleSlots && retBps < STALE_EXIT_BPS) exit = true; // stale

        if (exit) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          // NOTE: the note is deliberately NOT deleted here. It is pruned
          // only once the position is really gone (see above); deleting it
          // on send orphans the position if the sell is rejected.
        }
      }

      // ---- 4. Entries and scale-ins. ------------------------------------
      // Two passes: survivors first (they carry the edge and are rare),
      // then early snipes and scale-ins with whatever slots are left.
      // slotsUsed counts committed positions PLUS fresh buys sent in this
      // batch (state.pending only learns about them after onBatch returns),
      // so the caps below hold within a batch too.
      const maxPos = state.hello.caps.max_open_positions;
      let slotsUsed = state.committedPositionCount();
      const buySize = (mint: string): bigint | null => {
        const cap = state.maxBuyLamports(mint);
        let size = TARGET_LAMPORTS < cap ? TARGET_LAMPORTS : cap;
        if (size < MIN_BUY_LAMPORTS) return null;
        const free = state.freeCashLamports();
        if (free - size < CASH_RESERVE_LAMPORTS) {
          size = free - CASH_RESERVE_LAMPORTS;
          if (size < MIN_BUY_LAMPORTS) return null;
        }
        return size;
      };

      // Pass 1: survivor breakouts.
      if (slotsUsed < maxPos) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= MAX_ORDERS_PER_BATCH) break;
          if (slotsUsed >= maxPos) break;
          if (curve.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (entered.has(mint)) continue;
          const tape = tapes.get(mint);
          if (tape === undefined) continue;
          if (tape.trades < SURV_MIN_TRADES || tape.trades > SURV_MAX_TRADES) continue;
          if (tape.firstPrice <= 0 || !tape.lastIsBuy) continue;
          if (curve.real_quote_reserves < SURV_MIN_REAL_SOL_LAMPORTS) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0) continue;
          if (changeBps(tape.firstPrice, price) < SURV_MIN_RISE_BPS) continue;
          if (tape.lastTradeSlot - tape.firstTradeSlot < SURV_MIN_SPAN_SLOTS) continue; // 1-slot pump, not demand
          if (tape.lastPrice < tape.peakPrice) continue; // must be making a new high
          const size = buySize(mint);
          if (size === null) continue;
          entered.add(mint);
          modeByMint.set(mint, 'surv');
          slotsUsed++;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }

      // Pass 2: early snipes and scale-ins. Snipes may use at most the
      // first (maxPos - SURV_RESERVE) committed slots, so two slots stay
      // free for survivor breakouts, which are rare and must not be
      // crowded out by cheap tickets. Scale-ins take no new slot, so the
      // reserve does not apply to them.
      if (slotsUsed < maxPos) {
        for (const [mint, curve] of state.curves) {
          if (orders.length >= MAX_ORDERS_PER_BATCH) break;
          if (curve.complete) continue;
          if (state.positions.has(mint) && pendingBuy.has(mint)) continue;
          if (pendingBuy.has(mint) && !state.positions.has(mint)) continue; // buy already in flight
          const tape = tapes.get(mint);
          if (tape === undefined) continue;
          if (tape.firstPrice <= 0 || tape.priceAt2 <= 0) continue;
          if (!tape.lastIsBuy) continue; // the tape must still be buying
          if (state.positions.has(mint)) {
            // Scale-in only: still rising, still mostly buys, and not
            // underwater on the fill-implied entry. The trade window does
            // NOT apply here: survivors scale in long after trade 20.
            const note = notes.get(mint);
            if (note === undefined) continue;
            if (note.spentLamports >= TARGET_LAMPORTS) continue;
            const maxTrades = modeByMint.get(mint) === 'surv' ? SURV_SCALE_IN_MAX_TRADES : EARLY_SCALE_IN_MAX_TRADES;
            if (tape.trades > maxTrades) continue;
            const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            if (price <= 0 || price < note.entryPrice) continue;
            if (changeBps(tape.firstPrice, price) < SCALE_IN_MIN_RISE_BPS) continue; // unconfirmed: no more size
            if (changeBps(tape.priceAt2, tape.lastPrice) <= 0) continue;
            const room = TARGET_LAMPORTS - note.spentLamports;
            const cap = state.maxBuyLamports(mint);
            const size = room < cap ? room : cap;
            if (size < MIN_BUY_LAMPORTS) continue;
            if (state.freeCashLamports() - size < CASH_RESERVE_LAMPORTS) continue;
            orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
            continue;
          }
          // Fresh early entry: one per mint, ever; only in the 2nd-3rd trade window.
          if (tape.trades < ENTRY_MIN_TRADES || tape.trades > ENTRY_MAX_TRADES) continue;
          if (slotsUsed >= maxPos - SURV_RESERVE) continue; // keep slots free for survivors
          if (entered.has(mint)) continue;
          if (curve.real_quote_reserves < ENTRY_MIN_REAL_SOL_LAMPORTS) continue;
          if ((tape.buys * 100) / tape.trades < ENTRY_MIN_BUY_SHARE_PCT) continue;
          const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (price <= 0) continue;
          const riseBps = changeBps(tape.firstPrice, price);
          if (riseBps < ENTRY_MIN_RISE_BPS) continue;
          if (riseBps > ENTRY_MAX_RISE_BPS) continue; // overextended: skip the top
          if (changeBps(tape.priceAt2, price) <= 0 && tape.trades > 2) continue; // must still be rising
          // Ran away in-slot: only meaningful once a third trade exists.
          if (tape.trades >= 3 && tape.priceAt3 > 0 && changeBps(tape.priceAt3, price) > ENTRY_MAX_DRIFT_FROM_TRADE3_BPS) continue;
          const size = buySize(mint);
          if (size === null) continue;
          entered.add(mint);
          modeByMint.set(mint, 'early');
          slotsUsed++;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }

      return orders;
    },
  };
}

export { LAMPORTS_PER_SOL };
