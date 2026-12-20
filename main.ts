// Hourly Solana core-and-tilt rotator.
//
// Idea: the prize only exists above buy-and-hold, so cash is a position
// that must be earned by a falling tape, not a default. The bot holds
// the whole seven-asset basket (buy-and-hold beta), tilts toward
// vol-normalised multi-horizon momentum strength and away from
// weakness, and lets a smoothed breadth/trend regime dial set total
// exposure: near-full in a broad rising tape, shrinking toward cash as
// the tape falls. Winners run behind a wide trailing exit; losers meet
// a vol-scaled hard stop. A 12-bar rebalance cadence plus minimum trade
// sizes keep hourly noise from turning into fee churn at 15bps a side.
//
// Protocol: agent-fun/bars-replay/v1, newline JSON on stdin/stdout.
// Deterministic: no clock, no randomness, no network, stdlib only.

import { createInterface } from 'node:readline';

type Sym = { symbol: string; price_scale: number; qty_scale: number };
type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const SCORED_BARS = 72; // 3 whole UTC days of hourly bars
const MAX_WEIGHT = 0.245; // stay inside the 2500bps cap with headroom
const SLIP_BPS = 120;

let symbols: Sym[] = [];
let warmup = 0;
let orderSeq = 0;
const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const peakSinceEntry = new Map<string, number>();
const entryBar = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let smoothedRegime = 0;
let regimeSeen = false;
let fillCount = 0;
let lastRebalance = -10;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

function ret(hist: number[], bars: number): number {
  // With a short history (cold start, no warm-up) measure since the
  // first bar we saw instead of returning a meaningless zero.
  if (hist.length < 2) return 0;
  const a = hist[Math.max(0, hist.length - 1 - bars)];
  const b = hist[hist.length - 1];
  return a > 0 ? b / a - 1 : 0;
}

function hourlyVol(hist: number[], lookback: number): number {
  const n = Math.min(lookback, hist.length - 1);
  if (n < 4) return 0.01;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i - 1] > 0 && hist[i] > 0) rs.push(Math.log(hist[i] / hist[i - 1]));
  }
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const varr = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return clamp(Math.sqrt(varr), 0.0015, 0.08);
}

function ema(hist: number[], span: number): number {
  if (!hist.length) return 0;
  const k = 2 / (span + 1);
  let e = hist[Math.max(0, hist.length - span * 3)];
  for (let i = Math.max(0, hist.length - span * 3) + 1; i < hist.length; i++) {
    e += k * (hist[i] - e);
  }
  return e;
}

type Signal = {
  symbol: string;
  score: number;
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  vol: number;
  price: number;
};

function signalFor(symbol: string): Signal {
  const hist = closes.get(symbol) ?? [];
  const price = hist.length ? hist[hist.length - 1] : 0;
  const vol = hourlyVol(hist, 30);
  const r3 = ret(hist, 3);
  const r6 = ret(hist, 6);
  const r12 = ret(hist, 12);
  const r24 = ret(hist, 24);
  const r48 = ret(hist, 48);
  // Vol-normalised momentum: a 3% move in a quiet asset outranks a 3%
  // move in a wild one. Longer horizons carry more weight (less noise),
  // the short horizon adds freshness.
  const z = (r: number, bars: number) => r / (vol * Math.sqrt(bars));
  let score =
    0.1 * z(r3, 3) + 0.2 * z(r6, 6) + 0.32 * z(r12, 12) + 0.26 * z(r24, 24) + 0.12 * z(r48, 48);
  // Trend alignment and breakout proximity as tie-breakers, not drivers.
  const e12 = ema(hist, 12);
  const e36 = ema(hist, 36);
  if (e12 > 0 && price > e12) score += 0.12;
  if (e36 > 0 && e12 > e36) score += 0.12;
  const hi = highs.get(symbol) ?? [];
  const hi24 = hi.length ? Math.max(...hi.slice(-24)) : 0;
  if (hi24 > 0 && price >= 0.995 * hi24) score += 0.15;
  // Acceleration: recent pace beating the half-day pace.
  score += clamp((r3 / 3 - r12 / 12) / vol, -0.4, 0.4) * 0.25;
  return { symbol, score, r3, r6, r12, r24, vol, price };
}

function decide(batch: any): Order[] {
  const seq: number = batch.seq;
  const elapsed = seq - warmup; // scored bars already seen (0-based)
  const remaining = SCORED_BARS - elapsed;
  const account = batch.account;
  const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  for (const f of batch.fills ?? []) {
    if (f.status === 'filled') fillCount++;
  }

  const held = new Map<string, { qty: number; qtyRaw: bigint; cost: number; value: number; weight: number }>();
  for (const p of account.positions as Pos[]) {
    const meta = symbols.find((s) => s.symbol === p.symbol);
    if (!meta) continue;
    const qtyRaw = BigInt(p.qty);
    if (qtyRaw <= 0n) continue;
    const hist = closes.get(p.symbol) ?? [];
    const price = hist.length ? hist[hist.length - 1] : 0;
    const qty = Number(qtyRaw) / 10 ** meta.qty_scale;
    const value = qty * price;
    held.set(p.symbol, {
      qty,
      qtyRaw,
      cost: Number(BigInt(p.cost_quote_units)) / 1e6,
      value,
      weight: value / equity,
    });
    if (!entryBar.has(p.symbol)) entryBar.set(p.symbol, elapsed);
    const peak = peakSinceEntry.get(p.symbol) ?? price;
    peakSinceEntry.set(p.symbol, Math.max(peak, price));
  }
  for (const sym of [...peakSinceEntry.keys()]) {
    if (!held.has(sym)) {
      peakSinceEntry.delete(sym);
      entryBar.delete(sym);
    }
  }

  const signals = symbols.map((s) => signalFor(s.symbol)).filter((s) => s.price > 0);
  if (!signals.length) return [];
  const bySymbol = new Map(signals.map((s) => [s.symbol, s]));

  // Regime: breadth of positive half-day momentum, the median move, and
  // SOL as the market's thermometer.
  const breadth = signals.filter((s) => s.r12 > 0).length / signals.length;
  const breadth6 = signals.filter((s) => s.r6 > 0).length / signals.length;
  const medR12 = median(signals.map((s) => s.r12));
  const medR6 = median(signals.map((s) => s.r6));
  const medScore = median(signals.map((s) => s.score));
  const sol = bySymbol.get('SOL');
  const solTrend = sol ? clamp((sol.r6 + sol.r12) / 0.06, -1, 1) : 0;
  const rawRegime =
    0.32 * (breadth * 2 - 1) +
    0.18 * (breadth6 * 2 - 1) +
    0.18 * clamp(medR12 / 0.05, -1, 1) +
    0.12 * clamp(medR6 / 0.03, -1, 1) +
    0.2 * solTrend;
  // Smooth the regime: hourly breadth flips sign on noise, and a binary
  // exposure map turns that noise into sell-everything / rebuy-higher.
  smoothedRegime = regimeSeen ? 0.72 * smoothedRegime + 0.28 * rawRegime : rawRegime;
  regimeSeen = true;
  const regime = smoothedRegime;

  // Exposure: near-full when the tape is broad and rising (cash drag is
  // how you lose to buy-and-hold), cash-heavy when it falls. Continuous,
  // and deliberately steep on the upside: a merely neutral tape still
  // runs mostly invested, because buy-and-hold is fully invested and
  // the prize gate is beating it, not beating cash.
  let exposure = clamp(0.92 + (regime > 0 ? 0.1 : 0.6) * regime, 0.18, 0.99);
  // Portfolio drawdown guard: only a deep drawdown overrides the
  // regime dial, well before the 25% guardrail is a conversation.
  if (drawdown > 0.14) exposure = Math.min(exposure, 0.3);
  else if (drawdown > 0.1) exposure = Math.min(exposure, 0.5);
  // Late window: stop opening risk that cannot pay its round-trip fees.
  if (remaining <= 10) exposure = Math.min(exposure, held.size ? exposure : 0);
  if (remaining <= 4) exposure = Math.min(exposure, 0.5);

  // Core-and-tilt construction. These seven assets move together, so
  // abandoning the basket for a top-N momentum portfolio mostly trades
  // beta for noise and fees. Instead: hold the whole basket (the
  // buy-and-hold beta we must beat), tilt hard toward vol-normalised
  // strength and away from weakness, and let the regime dial decide how
  // much cash to hold. The tilt steepens when the tape is rising, so a
  // broad rally concentrates into its leaders; in a falling tape the
  // weakest names are cut to zero and exposure shrinks.
  const targets = new Map<string, number>();
  const histLen = Math.min(...signals.map((s) => (closes.get(s.symbol) ?? []).length));
  if (histLen < 4 && elapsed <= 2) {
    // Cold start with no warm-up history: buy-and-hold is invested from
    // bar one, so open with a near-full equal-weight basket rather than
    // sitting in cash while signals form, then tilt as history builds.
    for (const s of signals) targets.set(s.symbol, 0.135);
  } else if (exposure > 0) {
    const steepness = regime > 0.15 ? 0.85 : regime > -0.3 ? 0.6 : 0.45;
    const raw = signals.map((s) => {
      if (regime < -0.35 && s.score < -0.6) return 0;
      if (elapsed < (cooldownUntil.get(s.symbol) ?? -1) && !held.has(s.symbol)) return 0;
      return Math.exp(clamp(s.score - medScore, -1.6, 1.6) * steepness);
    });
    const total = raw.reduce((a, b) => a + b, 0);
    if (total > 0) {
      signals.forEach((s, i) => {
        if (raw[i] > 0) targets.set(s.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]) / total));
      });
      // Redistribute cap overflow to uncapped names, one pass in
      // score order so leaders fill first.
      let placed = [...targets.values()].reduce((a, b) => a + b, 0);
      const order = [...signals].sort((a, b) => b.score - a.score);
      for (const s of order) {
        if (placed >= exposure - 0.005) break;
        const cur = targets.get(s.symbol) ?? 0;
        if (cur <= 0) continue;
        const add = Math.min(MAX_WEIGHT - cur, exposure - placed);
        if (add > 0) {
          targets.set(s.symbol, cur + add);
          placed += add;
        }
      }
    }
  }

  const orders: Order[] = [];
  const pushSell = (symbol: string, frac: number) => {
    const h = held.get(symbol);
    if (!h || frac <= 0) return;
    const qtyRaw = frac >= 0.999 ? h.qtyRaw : (h.qtyRaw * BigInt(Math.round(frac * 10000))) / 10000n;
    if (qtyRaw <= 0n) return;
    orders.push({
      side: 'sell',
      client_id: `o${++orderSeq}`,
      symbol,
      qty: qtyRaw.toString(),
      max_slippage_bps: SLIP_BPS,
    });
  };

  // Exits first, every bar: hard stop, trailing stop once in profit,
  // and trend break. Widths scale with the asset's own hourly vol so
  // memecoin noise does not shake us out of a live move.
  const exiting = new Set<string>();
  for (const [symbol, h] of held) {
    const sig = bySymbol.get(symbol);
    if (!sig) continue;
    const avgCost = h.qty > 0 ? h.cost / h.qty : sig.price;
    const pnl = avgCost > 0 ? sig.price / avgCost - 1 : 0;
    const peak = peakSinceEntry.get(symbol) ?? sig.price;
    const offPeak = peak > 0 ? sig.price / peak - 1 : 0;
    const heldBars = elapsed - (entryBar.get(symbol) ?? elapsed);
    const hardStop = -clamp(7 * sig.vol, 0.07, 0.16);
    const trail = clamp(5 * sig.vol, 0.06, 0.13);
    let exit = false;
    if (pnl <= hardStop) exit = true;
    else if (pnl > 0.05 && offPeak <= -trail) exit = true;
    else if (heldBars >= 10 && sig.score < -1.6 && sig.r6 < -2.5 * sig.vol) exit = true;
    if (exit) {
      exiting.add(symbol);
      cooldownUntil.set(symbol, elapsed + 8);
      targets.delete(symbol);
      pushSell(symbol, 1);
    }
  }

  // Rebalance toward targets on a cadence (entries/adds), but trim
  // overweight or dropped names immediately. Minimum trade size is the
  // anti-churn gate: a delta must clear ~6x the round-trip fee drag.
  const currentExposure = [...held.values()].reduce((a, h) => a + h.weight, 0);
  const cadenceOk =
    elapsed - lastRebalance >= 12 ||
    elapsed <= 1 ||
    (exposure - currentExposure > 0.35 && elapsed - lastRebalance >= 3);
  let sellProceeds = 0;
  for (const o of orders) {
    if (o.side === 'sell') sellProceeds += held.get(o.symbol)?.value ?? 0;
  }
  const allSymbols = new Set([...targets.keys(), ...held.keys()]);
  let didRebalance = false;
  for (const symbol of [...allSymbols].sort()) {
    if (exiting.has(symbol)) continue;
    const target = targets.get(symbol) ?? 0;
    const h = held.get(symbol);
    const cur = h?.weight ?? 0;
    const delta = target - cur;
    if (delta < -0.07 && h && cadenceOk) {
      // Trim a name that fell out of the picks gradually; only drop it
      // outright on a deeply negative score or a washed-out regime, so
      // one noisy ranking flip does not round-trip the whole position.
      const sig = bySymbol.get(symbol);
      let frac = target <= 0.001 ? 1 : clamp(-delta / cur, 0, 1);
      if (target <= 0.001 && sig && sig.score > -1.0 && regime > -0.55) frac = 0.5;
      if (frac >= 0.98 || -delta * equity >= 250) {
        if (frac >= 0.98) cooldownUntil.set(symbol, elapsed + 6);
        pushSell(symbol, frac);
        sellProceeds += h.value * frac;
        didRebalance = true;
      }
    }
  }
  // Buys: spend cash on hand plus half of expected sell proceeds (sells
  // fill at the same next open; do not count money not yet received).
  let budget = Math.max(0, cash * 0.995 + sellProceeds * 0.5);
  if (cadenceOk && remaining > 6) {
    const buys = [...targets.entries()]
      .map(([symbol, target]) => ({ symbol, delta: target - (held.get(symbol)?.weight ?? 0) }))
      .filter((b) => b.delta > 0.07)
      .sort((a, b) => b.delta - a.delta || (a.symbol < b.symbol ? -1 : 1));
    for (const b of buys) {
      const want = Math.min(b.delta * equity, budget);
      if (want < 200) continue; // below this, fees eat the point of it
      const notional = BigInt(Math.floor(want * 1e6));
      orders.push({
        side: 'buy',
        client_id: `o${++orderSeq}`,
        symbol: b.symbol,
        notional_quote_units: notional.toString(),
        max_slippage_bps: SLIP_BPS,
      });
      budget -= want;
      didRebalance = true;
      if (!entryBar.has(b.symbol)) entryBar.set(b.symbol, elapsed);
    }
  }
  // Guardrail insurance: in a dead-flat tape the basket alone is only
  // seven fills. If trades are still scarce late in the window, add a
  // small buy of the strongest name so the 8-trade minimum is met.
  if (elapsed >= 56 && fillCount + orders.length < 10 && remaining > 6 && cash > 300) {
    const best = [...signals].sort((a, b) => b.score - a.score)[0];
    if (best && (held.get(best.symbol)?.weight ?? 0) < MAX_WEIGHT - 0.03) {
      orders.push({
        side: 'buy',
        client_id: `o${++orderSeq}`,
        symbol: best.symbol,
        notional_quote_units: String(Math.floor(Math.min(260, cash * 0.5) * 1e6)),
        max_slippage_bps: SLIP_BPS,
      });
    }
  }
  if (didRebalance) lastRebalance = elapsed;
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const text = line.trim();
    if (!text) continue;
    const msg = JSON.parse(text);
    if (msg.type === 'hello') {
      symbols = msg.symbols;
      warmup = msg.warmup_bars ?? 0;
      for (const s of symbols) {
        closes.set(s.symbol, []);
        highs.set(s.symbol, []);
      }
    } else if (msg.type === 'batch') {
      for (const bar of msg.bars as Bar[]) {
        const meta = symbols.find((s) => s.symbol === bar.symbol);
        if (!meta) continue;
        const scale = 10 ** meta.price_scale;
        closes.get(bar.symbol)?.push(Number(BigInt(bar.c)) / scale);
        highs.get(bar.symbol)?.push(Number(BigInt(bar.h)) / scale);
      }
      const orders = msg.seq < warmup ? [] : decide(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main();
