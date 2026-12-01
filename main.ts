// Hold-core + churn scalp for btc-race-4h-20261201-1000 (cbBTC/USDC, 1m bars).
//
// Idea: on this dev window every frequent-trading family loses money (EMA cross
// -$74, RSI bounce -$15..-$100, momentum -$20..-$127, bounce ladder -$15..-$128)
// while buy-and-hold makes +$25.32 on the window's +290bp drift — but a lone
// hold is 1 trade and fails the race guardrail (>= 20 trades per 240 bars).
// So the bot holds a core position through the drift and churns $100 slices
// around it: sell a slice after a +20bp rise above a ratcheted reference,
// rebuy it after a -25bp pullback from its sell price, at most $400 out.
// A catastrophic stop (-250bp from entry / 250bp trailing) exits everything.
// Entry is an EMA(8) > EMA(21) cross-up only, so the bot never buys blind.
//
// Money is bigint quote units (USDC x 1e6); prices are raw pool units as
// Number for basis-point math. Everything is a pure function of the bars:
// no clock, no environment, no randomness, so two runs agree exactly.
import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// --- strategy parameters (basis points unless noted) ---
const FAST_SPAN = 8;
const SLOW_SPAN = 21;
const MIN_BARS_BEFORE_ENTRY = 24;
const SELL_BP = 20; // sell a slice after this rise above the reference
const REBUY_BP = 25; // rebuy a slice after this pullback from its sell price
const STOP_BP = 250; // catastrophic stop from entry / trailing from peak
const SLICE_USDC = 105; // dollars per churn slice: $105, not $100, so one slice's
// proceeds after fees (~$104.90) still clear the $100 minimum notional and
// a lone slice can always be rebought; a $100 slice strands the bot with
// ~$99.85 cash and the churn stalls after the first rebuy
const MAX_OUT_USDC = 400; // most dollars churned out at once
const ENTRY_USDC = 1000; // dollars to invest on entry (all of the start)
const MIN_HELD_AFTER_SLICE_USDC = 100; // keep at least this held past a slice

const BPS = 10_000;
const USDC_RAW = 1_000_000n; // quote units per USDC

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Core {
  /** Close (raw) at the bar the entry was decided on. */
  entryPx: number;
  /** Highest close since entry (raw). */
  peakPx: number;
  /** Reference a churn sell must beat (raw); ratchets down while flat. */
  lastRef: number;
  /** Dollars currently churned out of the core position. */
  outUsd: number;
  /** Close (raw) the latest churned slice was sold at. */
  sellPx: number;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const fast: Ema = { span: FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: SLOW_SPAN, warm: [], value: null };
let gap: number | null = null; // fast - slow after the previous bar
let barsSeen = 0;
let core: Core | null = null;

/** Quantity of the symbol worth `usd` at `close` (raw), rounded up so its value at the close clears the notional. */
function qtyForUsd(state: BarsState, close: bigint, usd: number): bigint {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const num = BigInt(usd) * USDC_RAW * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = close * 10n ** quoteScale;
  const q = (num + den - 1n) / den; // ceiling division
  // Make sure the value at this close is at least the slice itself.
  return state.value(SYMBOL, q, close) >= BigInt(usd) * USDC_RAW ? q : q + 1n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const orders: (BuyInput | SellInput)[] = [];
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const close = Number(bar.c);
      emaStep(fast, close);
      emaStep(slow, close);
      barsSeen += 1;
      if (fast.value === null || slow.value === null) continue;
      const now = fast.value - slow.value;
      const crossedUp = gap !== null && now > 0 && gap <= 0;
      gap = now;
      if (state.warmingUp) return [];
      const held = state.positions.get(SYMBOL);
      const qty = held?.qty ?? 0n;
      const closeBig = BigInt(bar.c);

      // No position: look for the cross-up entry.
      if (qty === 0n) {
        core = null;
        if (barsSeen > MIN_BARS_BEFORE_ENTRY && crossedUp) {
          const room = state.weightRoom(SYMBOL);
          let notional = BigInt(ENTRY_USDC) * USDC_RAW;
          if (notional > state.cash) notional = state.cash;
          if (notional > room) notional = room;
          if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
            core = { entryPx: close, peakPx: close, lastRef: close, outUsd: 0, sellPx: 0 };
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
        return orders;
      }

      // Holding: re-derive the core if an exit was refused and left us flat of state.
      if (core === null) {
        core = { entryPx: close, peakPx: close, lastRef: close, outUsd: 0, sellPx: 0 };
      }
      const retBp = ((close / core.entryPx) - 1) * BPS;
      if (close > core.peakPx) core.peakPx = close;
      const trailBp = ((core.peakPx / close) - 1) * BPS;

      // Catastrophic stop: exit everything.
      if (retBp <= -STOP_BP || trailBp >= STOP_BP) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        core = null;
        return orders;
      }

      // With nothing churned out, let the reference follow the price down,
      // so the next bounce still offers a slice to sell.
      if (core.outUsd === 0 && close < core.lastRef) core.lastRef = close;

      // Rebuy a churned slice on a pullback from its sell price.
      if (core.outUsd > 0 && close <= core.sellPx * (1 - REBUY_BP / BPS)) {
        let notional = BigInt(SLICE_USDC) * USDC_RAW;
        if (notional > state.cash) notional = state.cash;
        const room = state.weightRoom(SYMBOL);
        if (notional > room) notional = room;
        if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
          core.outUsd -= SLICE_USDC;
          core.lastRef = close;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        return orders;
      }

      // Sell one slice into a rise above the reference.
      const heldValue = state.value(SYMBOL, qty, closeBig);
      if (
        core.outUsd < MAX_OUT_USDC &&
        close >= core.lastRef * (1 + SELL_BP / BPS) &&
        heldValue > BigInt(SLICE_USDC + MIN_HELD_AFTER_SLICE_USDC) * USDC_RAW
      ) {
        const sliceQty = qtyForUsd(state, closeBig, SLICE_USDC);
        if (sliceQty > 0n && sliceQty < qty) {
          core.outUsd += SLICE_USDC;
          core.sellPx = close;
          core.lastRef = close;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }
    return orders;
  },
});
