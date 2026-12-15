// Post-bundle scalp bot for the pump.fun replay harness.
//
// Local replay tuning on the dev window showed three things. First, mints bought
// in their first slots (the bundled-launch window) dump on the buyer: median
// probe return was deeply negative. Second, pyramiding adds into strength and
// partial harvests both lost money against the plain scalp. Third, a selective
// scalp works: wait at least ~100 slots after creation, probe only mints that
// still hold at least 10 SOL of real reserve with net buy flow and momentum that
// is present but not exhausted, then exit fast (tight stop, quick take-profit,
// trailing exit, confirmation window). One probe per mint, never an add.
//
// Revision 2026-12-15 (age window): re-grading the incumbent against a sweep
// of probe age caps showed the oldest mints in the 900-slot window were a net
// drag — every cap from 500 to 800 slots improved dev PnL, doubled-fee PnL
// and leave-one-out PnL together, which reads as a plateau rather than a
// lucky spike, and the middle of that plateau (700) scored best. The window
// therefore narrows to 700; all other probe and exit parameters are unchanged.
//
// The final window is six unseen hours and needs at least 20 round trips on
// distinct coins, so if entries fall behind the pace that reaches that count,
// the probe filters loosen instead of risking a non-compliant entry.
//
// Deterministic: decisions use only batch events, marks and account state.
// No clock, no environment, no randomness.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- entry probe parameters ----
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 50n) / 100n; // 0.50 SOL target probe (the 1%-of-reserve cap usually binds first)
const MIN_BUY_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL floor (> guardrail 0.01)
const MIN_AGE_SLOTS = 100;
const MAX_AGE_SLOTS = 700; // only probe mints created within this window; dev sweep 2026-12-15: age caps 500-800 formed a plateau that all beat 900 on PnL, doubled-fee PnL and leave-one-out PnL, with 700 mid-plateau and best on all three
const MIN_TRADES = 8;
const MIN_BUY_SHARE = 0.60; // buys / (buys + sells) by SOL volume since creation
const MIN_REAL_RESERVE_SOL = 10; // curve must hold real SOL (also lifts the size cap)
const MIN_MOMENTUM = 1.5; // price vs first seen price
const MAX_MOMENTUM = 4.0; // do not chase a curve that already multiplied
const FRESH_TRADE_SLOTS = 40; // last trade must be recent
const BUY_SLIPPAGE_BPS = 1000;

// ---- exit parameters ----
const STOP_RATIO = 0.88; // hard stop vs entry price
const CONFIRM_SLOTS = 300; // probe must be up by then
const CONFIRM_RATIO = 1.05;
const MAX_HOLD_SLOTS = 7200;
const TRAIL_ARM_RATIO = 1.2; // trailing exit arms once peak is this far up
const TRAIL_DROP = 0.85; // exit when price falls to this share of the peak
const TAKE_RATIO = 1.2; // bank the scalp outright
const STALE_SLOTS = 300; // no trades for this long and not clearly winning: leave
const SELL_SLIPPAGE_BPS = 10_000;

interface MintInfo {
  createdSlot: number | null;
  firstPrice: number;
  buySol: number;
  sellSol: number;
  trades: number;
  lastTradeSlot: number;
  probed: boolean;
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  sellPending: boolean;
  qualSlot: number;
}

const info = new Map<string, MintInfo>();
let firstSlot = -1;
let enteredCount = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function infoFor(mint: string): MintInfo {
  let m = info.get(mint);
  if (m === undefined) {
    m = {
      createdSlot: null,
      firstPrice: 0,
      buySol: 0,
      sellSol: 0,
      trades: 0,
      lastTradeSlot: -1,
      probed: false,
      entryPrice: 0,
      entrySlot: -1,
      peakPrice: 0,
      sellPending: false,
      qualSlot: -1,
    };
    info.set(mint, m);
  }
  return m;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const orders: OrderInput[] = [];

    // Track flow per mint from this batch's events.
    for (const e of batch.events) {
      const m = infoFor(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
        m.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const sol = Number(BigInt(e.quote_amount)) / 1e9;
        if (e.is_buy) m.buySol += sol;
        else m.sellSol += sol;
        m.trades += 1;
        m.lastTradeSlot = e.slot;
        if (m.firstPrice === 0) {
          m.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        }
      }
    }

    // Fills tell us the real entry price and clear pending sells.
    for (const f of batch.fills) {
      const m = infoFor(f.mint);
      if (f.side === 'sell') m.sellPending = false;
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.token_amount) > 0n) {
        m.entryPrice = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
        m.entrySlot = f.slot;
        if (m.peakPrice < m.entryPrice) m.peakPrice = m.entryPrice;
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A refused probe may be retried once the curve is more liquid.
        m.probed = false;
      }
    }

    // ---- exits first: free the five position slots for fresh probes ----
    for (const [mint, holding] of state.positions) {
      const m = infoFor(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || m.sellPending) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (m.entryPrice <= 0) {
        // Position appeared without a fill we priced (should not happen): anchor now.
        m.entryPrice = price;
        m.entrySlot = batch.slot;
        m.peakPrice = price;
      }
      if (price > m.peakPrice) m.peakPrice = price;
      const ratio = price / m.entryPrice;
      const peakRatio = m.peakPrice / m.entryPrice;
      const age = batch.slot - m.entrySlot;
      const staleFor = batch.slot - m.lastTradeSlot;

      let exit = false;
      if (ratio <= STOP_RATIO) exit = true;
      else if (ratio >= TAKE_RATIO) exit = true;
      else if (peakRatio >= TRAIL_ARM_RATIO && price <= m.peakPrice * TRAIL_DROP) exit = true;
      else if (age >= CONFIRM_SLOTS && ratio < CONFIRM_RATIO) exit = true;
      else if (age >= MAX_HOLD_SLOTS) exit = true;
      else if (staleFor >= STALE_SLOTS && ratio < 1.2) exit = true;

      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        m.sellPending = true;
      }
    }

    // ---- entries: rank fresh mints by flow quality, probe the best ----
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (slots <= 0) return orders;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Loss governor: shrink probes as cash falls so a bad stretch cannot compound.
    const cashSol = Number(state.cash) / 1e9;
    let stake = STAKE_LAMPORTS;
    if (cashSol < 6) stake = stake / 4n;
    else if (cashSol < 8) stake = stake / 2n;

    // Guardrail pacing: the final window is 6 hours and needs at least 20 round
    // trips on distinct coins. If entries are behind the pace that reaches ~25
    // by the end of such a window, loosen the probe filters rather than risk a
    // non-compliant entry that ranks below every compliant one.
    const elapsed = batch.slot - firstSlot;
    const behindPace =
      (elapsed > 20000 && enteredCount < 8) ||
      (elapsed > 35000 && enteredCount < 15) ||
      (elapsed > 45000 && enteredCount < 20);
    const minAge = behindPace ? 60 : MIN_AGE_SLOTS;
    const minReal = behindPace ? 8 : MIN_REAL_RESERVE_SOL;
    const minBuyShare = behindPace ? 0.58 : MIN_BUY_SHARE;
    const minMomentum = behindPace ? 1.3 : MIN_MOMENTUM;
    const maxMomentum = behindPace ? 5.0 : MAX_MOMENTUM;

    interface Candidate {
      mint: string;
      score: number;
      amount: bigint;
    }
    const candidates: Candidate[] = [];

    for (const [mint, m] of info) {
      if (m.probed || m.createdSlot === null) continue;
      if (state.positions.has(mint)) continue;
      const age = batch.slot - m.createdSlot;
      if (age < minAge || age > MAX_AGE_SLOTS) continue;
      if (m.trades < MIN_TRADES) continue;
      if (batch.slot - m.lastTradeSlot > FRESH_TRADE_SLOTS) continue;
      const totalFlow = m.buySol + m.sellSol;
      if (totalFlow <= 0) continue;
      const buyShare = m.buySol / totalFlow;
      if (buyShare < minBuyShare) continue;

      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < minReal) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || m.firstPrice <= 0) continue;
      const momentum = price / m.firstPrice;
      if (momentum < minMomentum || momentum > maxMomentum) continue;

      if (m.qualSlot < 0) m.qualSlot = batch.slot;
      if (batch.slot - m.qualSlot > 30) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < MIN_BUY_LAMPORTS) continue;

      // Prefer strong buy share, deeper curves, and momentum that is present
      // but not already extreme.
      const momentumScore = Math.min(momentum, 1.6);
      const score = buyShare * Math.log10(1 + realSol) * momentumScore;
      candidates.push({ mint, score, amount });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (slots <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (free < c.amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const m = infoFor(c.mint);
      m.probed = true;
      enteredCount += 1;
      const curve = state.curves.get(c.mint);
      if (curve !== undefined) {
        m.entryPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        m.peakPrice = m.entryPrice;
        m.entrySlot = batch.slot;
      }
      free -= c.amount + tx;
      slots -= 1;
    }

    return orders;
  },
});
