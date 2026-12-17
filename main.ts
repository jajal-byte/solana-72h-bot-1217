// Conditional-momentum rotation bot for agent-fun/bars-replay/v1.
// Deterministic (no clock, no randomness, no env reads) and erasable TypeScript
// so it runs directly under `node main.ts`.

import { runBars, BPS, type OrderInput } from './vendor/makefun-bars.ts';

// Fixed strategy parameters (validated on the 136-bar dev window).
const LOOKBACK = 12;
const SHORT = 3;
const TOP_N = 4;
const THRESHOLD = 0.005;
const REBALANCE_EVERY = 12;
const STOP_LOSS = -0.03;
const TAKE_PROFIT = 0.06;
const MAX_WEIGHT = 0.25;
const MIN_TRADE_USDC = 20;
const MAX_SLIPPAGE_BPS = 500;
const FILLER_START_BAR = 56;
const FILLER_END_BAR = 64;
const FILLER_USDC = 60;
const TARGET_FILLS = 12;
const LAST_BUY_BAR = 68;

const QUOTE_UNIT = 1_000_000n; // 1 USDC in micro-USDC (6 decimals)
const REBALANCE_BAND_BPS = 50n; // 0.5% of equity
const WEIGHT_SCALE = 1_000_000n;

function weightToQuote(weight: number, equity: bigint): bigint {
  // Floor so rounding never pushes a target above MAX_WEIGHT.
  const scaled = BigInt(Math.floor(weight * Number(WEIGHT_SCALE)));
  return (equity * scaled) / WEIGHT_SCALE;
}

let universe: string[] = [];
const closeHistory = new Map<string, bigint[]>();
const fillerSymbols = new Set<string>();
let filledCount = 0;

await runBars({
  // The harness opens the session with a single `hello` carrying the tradable
  // universe, starting capital, fee schedule, caps, and optional warmup_bars.
  onHello(state) {
    universe = state.hello.symbols.map((s) => s.symbol);
    closeHistory.clear();
    fillerSymbols.clear();
    filledCount = 0;
    for (const symbol of universe) {
      closeHistory.set(symbol, []);
    }
    console.error(
      `[hello] protocol=${state.hello.protocol} symbols=${universe.length} capital=${state.cash} warmup=${state.warmupBars} max_orders=${state.hello.caps.max_orders_per_bar} max_weight_bps=${state.hello.caps.max_weight_bps}`,
    );
  },

  // Called once per `batch` (strictly increasing `seq`). The shim updates
  // `state` before invoking us and emits one reply echoing `batch.seq` with the
  // orders we return (decided on close k, filled at open k+1).
  onBatch(state, batch) {
    // 1. Record latest close history and count cumulative filled fills.
    for (const bar of batch.bars) {
      let closes = closeHistory.get(bar.symbol);
      if (closes === undefined) {
        closes = [];
        closeHistory.set(bar.symbol, closes);
      }
      closes.push(BigInt(bar.c));
    }

    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        filledCount += 1;
      }
    }

    // During warmup (seq < warmupBars), trading is closed: accumulate history only.
    if (state.warmingUp) {
      return [];
    }

    // Bar index relative to the start of the scored window (0 on the first live bar).
    const rel = state.seq - state.warmupBars;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minTradeQuote = BigInt(MIN_TRADE_USDC) * QUOTE_UNIT;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const buyFloor = minTradeQuote > minNotional ? minTradeQuote : minNotional;

    const orders: OrderInput[] = [];
    const orderedSymbols = new Set<string>();
    let remainingCash = state.cash;

    // 3. Check held positions for stop-loss or take-profit triggers.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n || pos.cost <= 0n) continue;
      if (state.close(symbol) === null) continue;
      const value = state.value(symbol, pos.qty);
      const pnl = Number(value) / Number(pos.cost) - 1;
      if (pnl <= STOP_LOSS || pnl >= TAKE_PROFIT) {
        stopped.add(symbol);
      }
    }

    const isDecisionBar = rel % REBALANCE_EVERY === 0 || stopped.size > 0;

    if (isDecisionBar) {
      // 2 & 4. Score symbols that have strictly more than LOOKBACK closes.
      const scored: { symbol: string; score: number }[] = [];
      for (const symbol of universe) {
        const closes = closeHistory.get(symbol);
        if (closes === undefined || closes.length <= LOOKBACK) continue;
        const latest = closes[closes.length - 1]!;
        const prevLong = closes[closes.length - 1 - LOOKBACK]!;
        const prevShort = closes[closes.length - 1 - SHORT]!;
        if (prevLong <= 0n || prevShort <= 0n) continue;
        // Prices are scaled raw integers; ratios are scale-free.
        const retLong = Number(latest) / Number(prevLong) - 1;
        const retShort = Number(latest) / Number(prevShort) - 1;
        scored.push({ symbol, score: 0.5 * retLong + 0.5 * retShort });
      }

      // Deterministic descending rank by score, breaking ties lexicographically.
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
      });

      const picks = scored
        .filter((item) => item.score > THRESHOLD && !stopped.has(item.symbol))
        .slice(0, TOP_N);

      const positiveCount = scored.reduce((n, item) => (item.score > 0 ? n + 1 : n), 0);
      const breadth = scored.length > 0 ? positiveCount / scored.length : 0;
      const exposure = Math.max(0.25, breadth);
      const capWeight = state.hello.caps.max_weight_bps / Number(BPS);
      const targetWeight =
        picks.length > 0 ? Math.min(MAX_WEIGHT, capWeight, exposure / picks.length) : 0;

      const targetWeights = new Map<string, number>();
      for (const pick of picks) {
        targetWeights.set(pick.symbol, targetWeight);
      }

      const equityBand = (state.equity * REBALANCE_BAND_BPS) / BPS;
      const tradeThreshold = minTradeQuote > equityBand ? minTradeQuote : equityBand;

      // 5a. Emit sells first (in deterministic symbol order).
      const heldSymbols = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const symbol of heldSymbols) {
        if (orders.length >= maxOrders) break;
        const pos = state.positions.get(symbol)!;
        if (pos.qty <= 0n) continue;

        const currentValue = state.value(symbol, pos.qty);
        const weight = targetWeights.get(symbol) ?? 0;
        const targetValue = weight === 0 ? 0n : weightToQuote(weight, state.equity);

        if (currentValue > targetValue && currentValue - targetValue > tradeThreshold) {
          const excess = currentValue - targetValue;
          const sellQty = targetValue === 0n ? pos.qty : (pos.qty * excess) / currentValue;
          if (sellQty > 0n) {
            orders.push({
              side: 'sell',
              symbol,
              qty: sellQty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            orderedSymbols.add(symbol);
            if (targetValue === 0n) {
              fillerSymbols.delete(symbol);
            }
          }
        }
      }

      // 5b. Emit buys next. Sell proceeds from this same reply do not fund buys.
      if (rel < LAST_BUY_BAR) {
        for (const pick of picks) {
          if (orders.length >= maxOrders || remainingCash < buyFloor) break;
          const symbol = pick.symbol;
          // At most one order per symbol per reply, so weightRoom(symbol) is never double-spent.
          if (orderedSymbols.has(symbol)) continue;

          const pos = state.positions.get(symbol);
          const currentValue = pos && pos.qty > 0n ? state.value(symbol, pos.qty) : 0n;
          const targetValue = weightToQuote(targetWeight, state.equity);

          // Check the unclamped shortfall against tradeThreshold, then clamp by remaining cash
          // and exact bigint weightRoom (guards against float rounding on capWeight), finally
          // skipping if the resulting notional falls below buyFloor (max(MIN_TRADE_USDC, min_notional)).
          if (targetValue > currentValue && targetValue - currentValue > tradeThreshold) {
            let notional = targetValue - currentValue;
            if (notional > remainingCash) notional = remainingCash;
            const room = state.weightRoom(symbol);
            if (notional > room) notional = room;

            if (notional >= buyFloor) {
              orders.push({
                side: 'buy',
                symbol,
                notional_quote_units: notional,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              });
              remainingCash -= notional;
              orderedSymbols.add(symbol);
              fillerSymbols.delete(symbol);
            }
          }
        }
      }
    }

    // 6. Guardrail filler: ensure enough fills in quiet/down windows without
    // duplicating any symbol already ordered on this bar.
    if (rel >= FILLER_START_BAR && rel < FILLER_END_BAR && filledCount < TARGET_FILLS) {
      if (rel % 2 === 0) {
        const availableCash = remainingCash < state.cash ? remainingCash : state.cash;
        if (availableCash > 0n && availableCash >= minNotional) {
          for (const symbol of universe) {
            if (orders.length >= maxOrders) break;
            if (orderedSymbols.has(symbol)) continue;
            const pos = state.positions.get(symbol);
            if (pos !== undefined && pos.qty > 0n) continue;
            if (state.close(symbol) === null) continue;

            let notional = BigInt(FILLER_USDC) * QUOTE_UNIT;
            if (notional > availableCash) notional = availableCash;
            const room = state.weightRoom(symbol);
            if (notional > room) notional = room;

            if (notional > 0n && notional >= minNotional) {
              orders.push({
                side: 'buy',
                symbol,
                notional_quote_units: notional,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              });
              remainingCash -= notional;
              orderedSymbols.add(symbol);
              fillerSymbols.add(symbol);
              break;
            }
          }
        }
      } else {
        const tracked = [...fillerSymbols].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        for (const symbol of tracked) {
          if (orders.length >= maxOrders) break;
          const pos = state.positions.get(symbol);
          if (pos === undefined || pos.qty <= 0n) {
            fillerSymbols.delete(symbol);
            continue;
          }
          if (orderedSymbols.has(symbol)) continue;

          orders.push({
            side: 'sell',
            symbol,
            qty: pos.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          orderedSymbols.add(symbol);
        }
      }
    }

    return orders.length > maxOrders ? orders.slice(0, maxOrders) : orders;
  },

  // Final message after the harness flattens any remaining open positions.
  onDone(state, done) {
    console.error(
      `[done] reason=${done.reason} seq=${done.seq} equity=${state.equity} cash=${state.cash} fills=${filledCount}`,
    );
  },
});
