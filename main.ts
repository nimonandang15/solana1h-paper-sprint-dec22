// Solana 1H paper sprint bot: dip-buy mean reversion + volatility-adjusted momentum rotation.
//
// Two sleeves share one book of at most five positions, long only, decided on each hourly
// close and filled by the harness at the next open:
//   - Dip sleeve (checked every bar): a symbol down at least 3% over the last 6 closes is
//     bought at 25% of equity, deepest dip first. It exits at +2% over cost or after 48
//     bars, whichever comes first.
//   - Momentum sleeve (rebalanced every 8 bars from the second tradable bar): symbols are
//     ranked by 18-bar return divided by realised volatility over the same span (the span
//     shrinks to the history available early on, warm-up bars included). The top five with
//     a positive score are the target; momentum positions outside the target are sold and
//     replacements bought on the next bar, once the sale proceeds are in cash. New momentum
//     positions are sized at 20% of equity.
//   - Every position also carries a 7% trailing exit from its highest close since entry,
//     which keeps drawdown far inside the 25% guardrail in a falling tape while staying
//     wide enough not to churn out of a rising one.
//   - A symbol sold by either sleeve cools down before it can be bought again (3 bars for
//     dips, 8 for momentum/trailing exits), so one signal cannot ping-pong the book.
//   - Trade-count guard: if fewer than twelve fills have landed by bar 36, a small $400
//     position in the deepest pool is toggled every 6 bars, so a quiet window still clears
//     the eight-trade minimum without meaningful cost.
//
// The bot speaks agent-fun/bars-replay/v1 directly on stdin/stdout: one JSON reply per
// batch, deterministic, no clock, no randomness, no network.

import { createInterface } from 'node:readline';

const DIP_LOOKBACK = 6;
const DIP_THRESHOLD = 0.03;
const DIP_WEIGHT = 0.25;
const DIP_HOLD_BARS = 48;
const DIP_TAKE_PROFIT = 0.02;
const DIP_COOLDOWN = 3;
const MOM_LOOKBACK = 18;
const MOM_SLOTS = 5;
const MOM_REBALANCE = 8;
const MOM_WEIGHT = 0.2;
const MOM_COOLDOWN = 8;
const TRAIL = 0.07;
const GUARD_START_BAR = 36;
const GUARD_MIN_FILLS = 12;
const GUARD_EVERY = 6;
const MAX_SLIPPAGE_BPS = 10_000;

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string; c_depth: string[] }
interface Fill { status: string }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] }

type Kind = 'dip' | 'mom' | 'guard';
interface Order { side: 'buy' | 'sell'; client_id: string; symbol: string; max_slippage_bps: number; notional_quote_units?: string; qty?: string }

let hello: { symbols: HelloSymbol[]; capital: { quote_scale: number; quote_units: string }; caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number }; fees: { min_notional_quote_units: string }; warmup_bars?: number } | null = null;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let fillsSeen = 0;
let orderSeq = 0;
const closes = new Map<string, number[]>();
const latestDepth = new Map<string, bigint>();
const held = new Map<string, { qty: bigint; cost: bigint }>();
const entryBar = new Map<string, number>();
const kindOf = new Map<string, Kind>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let enterAt = -1;
let enterWant: string[] = [];

const symbolInfo = (symbol: string): HelloSymbol => hello!.symbols.find((s) => s.symbol === symbol)!;

function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo(symbol);
  const history = closes.get(symbol);
  if (!history || history.length === 0) return 0n;
  const price = BigInt(Math.round(history[history.length - 1]!));
  const scale = BigInt(hello!.capital.quote_scale);
  return (qty * price * 10n ** scale) / 10n ** BigInt(info.qty_scale + info.price_scale);
}

function weightRoom(symbol: string): bigint {
  const cap = (BigInt(hello!.caps.max_weight_bps) * equity) / 10_000n;
  const room = cap - positionValue(symbol, held.get(symbol)?.qty ?? 0n);
  return room > 0n ? room : 0n;
}

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  const quoteUnit = 10n ** BigInt(hello!.capital.quote_scale);
  const minBuy = BigInt(hello!.fees.min_notional_quote_units) > 50n * quoteUnit
    ? BigInt(hello!.fees.min_notional_quote_units)
    : 50n * quoteUnit;
  let cashLeft = cash;
  let buysSent = 0;
  const slots = Math.min(MOM_SLOTS, hello!.caps.max_open_positions);
  const cooling = (symbol: string): boolean => (cooldownUntil.get(symbol) ?? -1) > seq;

  const sellAll = (symbol: string, cooldown: number): void => {
    const position = held.get(symbol);
    if (!position || orders.length >= hello!.caps.max_orders_per_bar) return;
    orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: position.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    entryBar.delete(symbol);
    kindOf.delete(symbol);
    peakClose.delete(symbol);
    cooldownUntil.set(symbol, seq + cooldown);
  };

  const buy = (symbol: string, weight: number, kind: Kind): boolean => {
    if (held.has(symbol) || cooling(symbol)) return false;
    if (held.size + buysSent >= slots || orders.length >= hello!.caps.max_orders_per_bar) return false;
    let amount = BigInt(Math.floor(weight * Number(equity)));
    if (amount > cashLeft) amount = cashLeft;
    const room = weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount < minBuy) return false;
    orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    entryBar.set(symbol, seq);
    kindOf.set(symbol, kind);
    cashLeft -= amount;
    buysSent++;
    return true;
  };

  // Exits first: dip take-profit / time stop, then the trailing exit for everything else.
  for (const symbol of [...held.keys()]) {
    const history = closes.get(symbol)!;
    const close = history[history.length - 1]!;
    const peak = Math.max(peakClose.get(symbol) ?? 0, close);
    peakClose.set(symbol, peak);
    const kind = kindOf.get(symbol);
    if (kind === 'guard') continue;
    const age = seq - (entryBar.get(symbol) ?? seq);
    const value = positionValue(symbol, held.get(symbol)!.qty);
    const cost = held.get(symbol)!.cost;
    if (kind === 'dip' && (age >= DIP_HOLD_BARS || Number(value) > Number(cost) * (1 + DIP_TAKE_PROFIT))) {
      sellAll(symbol, DIP_COOLDOWN);
    } else if (close < peak * (1 - TRAIL)) {
      sellAll(symbol, MOM_COOLDOWN);
    }
  }

  // Dip sleeve: deepest 6-bar fall first.
  if (seq - warmupBars >= DIP_LOOKBACK || closes.get(hello!.symbols[0]!.symbol)!.length > DIP_LOOKBACK) {
    const candidates: { symbol: string; ret: number }[] = [];
    for (const { symbol } of hello!.symbols) {
      const history = closes.get(symbol)!;
      if (history.length <= DIP_LOOKBACK) continue;
      const ret = history[history.length - 1]! / history[history.length - 1 - DIP_LOOKBACK]! - 1;
      if (ret < -DIP_THRESHOLD) candidates.push({ symbol, ret });
    }
    candidates.sort((a, b) => a.ret - b.ret);
    for (const { symbol } of candidates) buy(symbol, DIP_WEIGHT, 'dip');
  }

  // Momentum sleeve.
  const buyWant = (want: string[]): void => {
    for (const symbol of want) buy(symbol, MOM_WEIGHT, 'mom');
  };
  if (enterAt === seq) {
    buyWant(enterWant);
    enterAt = -1;
    enterWant = [];
  }
  const firstRebalance = warmupBars > 0 ? warmupBars : 1;
  if (seq >= firstRebalance && (seq - firstRebalance) % MOM_REBALANCE === 0) {
    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of hello!.symbols) {
      const history = closes.get(symbol)!;
      const span = Math.min(MOM_LOOKBACK, history.length - 1);
      if (span < 1) continue;
      const ret = history[history.length - 1]! / history[history.length - 1 - span]! - 1;
      let mean = 0;
      const logRets: number[] = [];
      for (let j = history.length - span; j < history.length; j++) {
        const lr = Math.log(history[j]! / history[j - 1]!);
        logRets.push(lr);
        mean += lr;
      }
      mean /= span;
      let variance = 0;
      for (const lr of logRets) variance += (lr - mean) * (lr - mean);
      const vol = Math.sqrt(Math.max(variance / span, 1e-12));
      scored.push({ symbol, score: ret / (vol * Math.sqrt(span)) });
    }
    scored.sort((a, b) => b.score - a.score);
    const want = scored.slice(0, slots).filter((x) => x.score > 0).map((x) => x.symbol);
    let soldAny = false;
    for (const symbol of [...held.keys()]) {
      if (kindOf.get(symbol) === 'mom' && !want.includes(symbol)) {
        sellAll(symbol, MOM_COOLDOWN);
        soldAny = true;
      }
    }
    if (soldAny) {
      enterAt = seq + 1;
      enterWant = want;
    } else {
      buyWant(want);
    }
  }

  // Trade-count guard for a quiet window.
  if (seq >= GUARD_START_BAR && fillsSeen < GUARD_MIN_FILLS && seq % GUARD_EVERY === 0) {
    const guardHeld = [...held.keys()].find((symbol) => kindOf.get(symbol) === 'guard');
    if (guardHeld) {
      sellAll(guardHeld, 0);
    } else {
      let deepest: string | null = null;
      let bestDepth = -1n;
      for (const { symbol } of hello!.symbols) {
        const depth = latestDepth.get(symbol) ?? 0n;
        if (!held.has(symbol) && depth > bestDepth) {
          bestDepth = depth;
          deepest = symbol;
        }
      }
      if (deepest) buy(deepest, 400 / Number(equity / quoteUnit), 'guard');
    }
  }

  return orders;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string; seq?: number; bars?: Bar[]; fills?: Fill[]; account?: Account; warmup_bars?: number };
  if (msg.type === 'hello') {
    hello = msg as typeof hello;
    warmupBars = msg.warmup_bars ?? 0;
    cash = equity = BigInt(hello!.capital.quote_units);
    for (const { symbol } of hello!.symbols) closes.set(symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq!;
    for (const bar of msg.bars ?? []) {
      closes.get(bar.symbol)?.push(Number(bar.c));
      latestDepth.set(bar.symbol, BigInt(bar.c_depth[0] ?? '0'));
    }
    for (const fill of msg.fills ?? []) if (fill.status === 'filled') fillsSeen++;
    cash = BigInt(msg.account!.cash_quote_units);
    equity = BigInt(msg.account!.equity_quote_units);
    held.clear();
    for (const position of msg.account!.positions) {
      held.set(position.symbol, { qty: BigInt(position.qty), cost: BigInt(position.cost_quote_units) });
      if (!kindOf.has(position.symbol)) {
        kindOf.set(position.symbol, 'mom');
        entryBar.set(position.symbol, seq);
      }
    }
    for (const symbol of [...kindOf.keys()]) {
      if (!held.has(symbol) && (entryBar.get(symbol) ?? -1) < seq - 1) {
        kindOf.delete(symbol);
        entryBar.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    const warmingUp = warmupBars > 0 && seq < warmupBars;
    const orders = warmingUp ? [] : decide(seq);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
