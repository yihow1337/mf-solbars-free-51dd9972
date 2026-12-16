// Offline research harness (not run by the entry): replays strategy.ts over many 72-bar scenarios cut
// or rebuilt from the kit's dev bars, with the engine's fill model (fee, slippage, constant-product
// impact, decision-time cash and weight checks, the flatten at the end), and compares each run with
// buy-and-hold on the same scenario.
//
//   node tools/backtest.ts <kit>/dataset [variant-set]
//
// Scenarios: sliding windows of the dev bars, the same windows mirrored (every return inverted, so the
// dev window's fall becomes a rise), and block-bootstrap rebuilds of both (fixed seeds).

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { DEFAULTS, Strategy, type Params, type WireBar, type WireBatch, type WireFill, type WireHello, type WireOrder } from '../strategy.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PRICE_SCALE = 10;
const QTY_SCALE = 6;
const CAPITAL = 10_000_000_000;
const FEE = 10 / 10_000;
const SLIP = 5 / 10_000;
const MAX_W = 0.25;
const MIN_NOTIONAL = 1_000_000;
const UNIT = 10 ** (QTY_SCALE + PRICE_SCALE) / 1e6;

interface Bar { o: number; h: number; l: number; c: number; od: number[]; cd: number[] }
/** bars[symbolIndex][barIndex] */
type Scenario = Bar[][];

function load(dir: string): Scenario {
  return SYMBOLS.map((s) =>
    gunzipSync(readFileSync(`${dir}/bars/${s}.ndjson.gz`))
      .toString('utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l))
      .map((r) => ({ o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), od: r.o_depth.map(Number), cd: r.c_depth.map(Number) })),
  );
}

const hello: WireHello = {
  type: 'hello',
  seed: '1',
  symbols: SYMBOLS.map((symbol) => ({ symbol, mint: symbol, price_scale: PRICE_SCALE, qty_scale: QTY_SCALE })),
  capital: { quote: 'USDC', quote_scale: 6, quote_units: String(CAPITAL) },
  caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500 },
  fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: String(MIN_NOTIONAL) },
};

type Decide = (batch: WireBatch) => WireOrder[];

function impact(amount: number, depth: number[]): number {
  let m = 1;
  for (const d of depth) m += amount / d;
  return m;
}

export function simulate(sc: Scenario, decide: Decide): { pnl: number; dd: number; trades: number; exposure: number } {
  const n = sc[0]!.length;
  let cash = CAPITAL;
  const qty = SYMBOLS.map(() => 0);
  const cost = SYMBOLS.map(() => 0);
  let fills: WireFill[] = [];
  let trades = 0;
  let peak = CAPITAL;
  let dd = 0;
  let expo = 0;
  const mark = (e: number) => {
    if (e > peak) peak = e;
    const d = (peak - e) / peak;
    if (d > dd) dd = d;
  };
  for (let k = 0; k < n; k++) {
    const value = (i: number) => Math.floor((qty[i]! * sc[i]![k]!.c) / UNIT);
    let equity = cash;
    for (let i = 0; i < SYMBOLS.length; i++) equity += value(i);
    mark(equity);
    expo += (equity - cash) / equity;
    const bars: WireBar[] = SYMBOLS.map((symbol, i) => {
      const b = sc[i]![k]!;
      return { symbol, t: k, o: String(b.o), h: String(b.h), l: String(b.l), c: String(b.c), v: null, o_depth: b.od.map(String), c_depth: b.cd.map(String) };
    });
    const positions = SYMBOLS.flatMap((symbol, i) => (qty[i]! > 0 ? [{ symbol, qty: String(qty[i]), cost_quote_units: String(Math.floor(cost[i]!)) }] : []));
    const batch: WireBatch = { type: 'batch', seq: k, t: k, bars, fills, account: { cash_quote_units: String(Math.floor(cash)), positions, equity_quote_units: String(Math.floor(equity)) } };
    const orders = decide(batch);
    fills = [];
    if (k === n - 1) break;
    // Decision-time checks at close k, then the fill at open k + 1.
    let cashLeft = cash;
    const bought = SYMBOLS.map(() => 0);
    for (const o of orders) {
      const i = SYMBOLS.indexOf(o.symbol);
      const next = sc[i]![k + 1]!;
      let reason: string | null = null;
      if (o.side === 'buy') {
        const amount = Number(o.notional_quote_units);
        if (amount < MIN_NOTIONAL) reason = 'below_min_notional';
        else if (amount > cashLeft) reason = 'insufficient_cash';
        else if (value(i) + bought[i]! + amount > MAX_W * equity) reason = 'max_weight';
        if (reason === null) {
          cashLeft -= amount;
          bought[i]! += amount;
          const spend = amount * (1 - FEE);
          const price = next.o * (1 + SLIP) * impact(spend, next.od);
          const got = Math.floor((spend * UNIT) / price);
          qty[i]! += got;
          cost[i]! += amount;
          cash -= amount;
          trades++;
        }
      } else {
        const q = Number(o.qty);
        if (q <= 0) reason = 'zero_amount';
        else if (q > qty[i]!) reason = 'insufficient_position';
        if (reason === null) {
          const worth = (q * next.o) / UNIT;
          const price = (next.o * (1 - SLIP)) / impact(worth, next.od);
          const gross = Math.floor((q * price) / UNIT);
          cash += gross * (1 - FEE);
          cost[i]! = qty[i]! > 0 ? cost[i]! * (1 - q / qty[i]!) : 0;
          qty[i]! -= q;
          trades++;
        }
      }
      fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: reason === null ? 'filled' : 'rejected', reason });
    }
  }
  // Flatten at the last close against its depth.
  for (let i = 0; i < SYMBOLS.length; i++) {
    if (qty[i]! <= 0) continue;
    const last = sc[i]![n - 1]!;
    const worth = (qty[i]! * last.c) / UNIT;
    const price = (last.c * (1 - SLIP)) / impact(worth, last.cd);
    cash += Math.floor((qty[i]! * price) / UNIT) * (1 - FEE);
    qty[i] = 0;
  }
  mark(cash);
  return { pnl: (cash - CAPITAL) / 1e6, dd, trades, exposure: expo / n };
}

function buyAndHold(): Decide {
  let decided = false;
  return (batch) => {
    if (decided) return [];
    decided = true;
    const slice = Math.floor(Number(batch.account.cash_quote_units) / SYMBOLS.length);
    return SYMBOLS.map((symbol, i) => ({ side: 'buy', client_id: `b${i}`, symbol, notional_quote_units: String(slice), max_slippage_bps: 10_000 }));
  };
}

function bot(params: Params): Decide {
  const s = new Strategy(hello, params);
  return (batch) => s.onBatch(batch);
}

// ---------------------------------------------------------------- scenarios

function slice(sc: Scenario, from: number, len: number): Scenario {
  return sc.map((bars) => bars.slice(from, from + len));
}

/** Every return inverted around the symbol's first open: a fall becomes the matching rise. */
function mirror(sc: Scenario): Scenario {
  return sc.map((bars) => {
    const p0 = bars[0]!.o;
    const flip = (x: number) => Math.round((p0 * p0) / x);
    return bars.map((b) => ({ o: flip(b.o), h: flip(b.l), l: flip(b.h), c: flip(b.c), od: b.od, cd: b.cd }));
  });
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A rebuilt window: blocks of consecutive source bars (all symbols together), chained by their relative moves, plus a per-bar drift. */
function bootstrap(sc: Scenario, len: number, block: number, seed: number, drift: number): Scenario {
  const rnd = mulberry32(seed);
  const n = sc[0]!.length;
  const idx: number[] = [];
  while (idx.length < len) {
    const start = 1 + Math.floor(rnd() * (n - 1 - block));
    for (let j = 0; j < block && idx.length < len; j++) idx.push(start + j);
  }
  return sc.map((bars) => {
    let prev = bars[idx[0]! - 1]!.c;
    return idx.map((i) => {
      const b = bars[i]!;
      const ref = bars[i - 1]!.c;
      const o = Math.round((prev * b.o) / ref);
      const c = Math.round(((prev * b.c) / ref) * (1 + drift));
      const h = Math.max(o, c, Math.round((prev * b.h) / ref));
      const l = Math.min(o, c, Math.round((prev * b.l) / ref));
      prev = c;
      return { o, h, l, c, od: b.od, cd: b.cd };
    });
  });
}

function scenarios(src: Scenario): { group: string; sc: Scenario }[] {
  const out: { group: string; sc: Scenario }[] = [];
  const LEN = 72;
  const n = src[0]!.length;
  const mir = mirror(src);
  for (let from = 0; from + LEN <= n; from += 2) {
    out.push({ group: 'slide-down', sc: slice(src, from, LEN) });
    out.push({ group: 'slide-up', sc: slice(mir, from, LEN) });
  }
  for (let s = 0; s < 150; s++) {
    out.push({ group: 'boot-down', sc: bootstrap(src, LEN, 8, 1000 + s, 0) });
    out.push({ group: 'boot-up', sc: bootstrap(mir, LEN, 8, 2000 + s, 0) });
    // The dev window drifts about -0.07% a bar: adding it back gives a trendless, choppy market.
    out.push({ group: 'boot-flat', sc: bootstrap(src, LEN, 8, 3000 + s, 0.0007) });
  }
  // A second, independent draw with day-long blocks (more of the sample's multi-hour structure kept).
  for (let s = 0; s < 100; s++) {
    out.push({ group: 'b24-down', sc: bootstrap(src, LEN, 24, 5000 + s, 0) });
    out.push({ group: 'b24-up', sc: bootstrap(mir, LEN, 24, 6000 + s, 0) });
    out.push({ group: 'b24-flat', sc: bootstrap(src, LEN, 24, 7000 + s, 0.0007) });
  }
  return out;
}

const GROUPS = ['slide-down', 'slide-up', 'boot-down', 'boot-up', 'boot-flat', 'b24-down', 'b24-up', 'b24-flat'];

// ---------------------------------------------------------------- report

function quantile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))]!;
}

function report(name: string, params: Params, all: { group: string; sc: Scenario }[], base: number[]): void {
  const groups = GROUPS;
  const cells: string[] = [];
  let worstDd = 0;
  let minTrades = 1e9;
  let allWins = 0;
  const allMargins: number[] = [];
  for (const g of groups) {
    const margins: number[] = [];
    all.forEach((x, i) => {
      if (x.group !== g) return;
      const r = simulate(x.sc, bot(params));
      margins.push(r.pnl - base[i]!);
      if (r.dd > worstDd) worstDd = r.dd;
      if (r.trades < minTrades) minTrades = r.trades;
    });
    margins.sort((a, b) => a - b);
    const wins = margins.filter((m) => m > 0).length;
    allWins += wins;
    allMargins.push(...margins);
    const mean = margins.reduce((a, b) => a + b, 0) / margins.length;
    cells.push(`${g.replace('slide', 'sl').replace('boot', 'bt')}: win ${String(Math.round((100 * wins) / margins.length)).padStart(3)}% med ${quantile(margins, 0.5).toFixed(0).padStart(5)} mean ${mean.toFixed(0).padStart(5)} p10 ${quantile(margins, 0.1).toFixed(0).padStart(5)}`);
  }
  allMargins.sort((a, b) => a - b);
  console.log(`${name.padEnd(22)} ALL win ${String(Math.round((100 * allWins) / allMargins.length)).padStart(3)}% med ${quantile(allMargins, 0.5).toFixed(0).padStart(5)} p10 ${quantile(allMargins, 0.1).toFixed(0).padStart(5)} min ${allMargins[0]!.toFixed(0).padStart(6)} | dd ${worstDd.toFixed(3)} tr>=${minTrades}\n    ${cells.join('\n    ')}`);
}

const VARIANTS: Record<string, Partial<Params>> = {
  // The entry as it ships (DEFAULTS), and its neighbours: a small move in any one number should not change the picture.
  final: {},
  'final-noTimeout': { maxOff: 999 },
  'final-t18': { maxOff: 18 },
  'final-rip0.8': { ripZ: 0.8 },
  'final-rip1.2': { ripZ: 1.2 },
  'final-slow18': { slow: 18 },
  'final-slow30': { slow: 30 },
  'final-e0.9': { baseExp: 0.9, offExp: 0.45 },
  'final-e0.96': { baseExp: 0.96, offExp: 0.48 },
  'final-fadeAll': { offExp: 0 },
  // The first version: a fast EMA gap per symbol.
  v1: { mode: 'ema', slow: 12, band: 0.04, clip: 0.13, ddStop: 0.12 },
  // Slower EMAs, wider band, per asset, basket held.
  'ema8/24-inv': { fast: 8, slow: 24, enterZ: 0.8, exitZ: -0.8, minHist: 12 },
  'ema8/24-cash': { fast: 8, slow: 24, enterZ: 0.8, exitZ: -0.8, minHist: 12, startInvested: false },
  // Breakouts per asset.
  'brk12-inv': { mode: 'brk', look: 12, exitLook: 12, minHist: 8 },
  'brk24-inv': { mode: 'brk', look: 24, exitLook: 24, minHist: 12 },
  'brk12-cash': { mode: 'brk', look: 12, exitLook: 12, minHist: 8, startInvested: false },
  'brk24-cash': { mode: 'brk', look: 24, exitLook: 24, minHist: 12, startInvested: false },
  // One market-level decision, all seven held.
  'mkt-brk12-inv': { mode: 'brk', look: 12, exitLook: 12, minHist: 8, useMkt: true, useAsset: false },
  'mkt-brk24-inv': { mode: 'brk', look: 24, exitLook: 24, minHist: 12, useMkt: true, useAsset: false },
  'mkt-brk24-cash': { mode: 'brk', look: 24, exitLook: 24, minHist: 12, useMkt: true, useAsset: false, startInvested: false },
  // Market gate + concentration in the strongest four.
  'mkt-brk12-top4-inv': { mode: 'brk', look: 12, exitLook: 12, minHist: 8, useMkt: true, useAsset: false, topK: 4, redistribute: true },
  'mkt-brk24-top4-inv': { mode: 'brk', look: 24, exitLook: 24, minHist: 12, useMkt: true, useAsset: false, topK: 4, redistribute: true },
  'mkt-brk24-top4-cash': { mode: 'brk', look: 24, exitLook: 24, minHist: 12, useMkt: true, useAsset: false, topK: 4, redistribute: true, startInvested: false },
  'mkt-brk12-top4-cash': { mode: 'brk', look: 12, exitLook: 12, minHist: 8, useMkt: true, useAsset: false, topK: 4, redistribute: true, startInvested: false },
  // Mean reversion: fade rips (start invested) or buy dips (start flat), per asset or on the basket.
  ...Object.fromEntries(
    [12, 24].flatMap((slow) =>
      [true, false].flatMap((inv) =>
        [true, false].flatMap((mkt) =>
          [
            [1, 0], [1.5, 0], [2, 0], [1, -1], [1.5, -1], [0.5, -1.5], [0, -1.5], [0.5, -1], [0, -1], [99, -1],
          ].map(([sell, buy]) => [
            `rev${slow}-${inv ? 'inv' : 'cash'}-${mkt ? 'mkt' : 'ast'}-s${sell}b${buy}`,
            { mode: 'rev', slow, minHist: 6, startInvested: inv, useMkt: mkt, useAsset: !mkt, revSellZ: sell, revBuyZ: buy, ddStop: 0.15 } as Partial<Params>,
          ]),
        ),
      ),
    ),
  ),
  // The exposure dial around the basket: fade rips (with a timeout), optionally buy dips with a reserve.
  ...Object.fromEntries(
    [12, 24].flatMap((slow) =>
      [1, 0.93, 0.85, 0.6].flatMap((base) =>
        [0.75, 1, 1.5].flatMap((rip) =>
          [6, 12, 999].flatMap((maxOff) =>
            [-99, -1].map((dip) => [
              `dial${slow}-e${base}-r${rip}-t${maxOff}-d${dip}`,
              { mode: 'dial', slow, minHist: 6, baseExp: base, ripZ: rip, maxOff, dipZ: dip, clip: 0.15, band: 0.01, ddStop: 0.15 } as Partial<Params>,
            ]),
          ),
        ),
      ),
    ),
  ),
  // Tail control on the dial: fade to half or to nothing, the timeout, the neutral exposure, where it comes back.
  ...Object.fromEntries(
    [0.9, 0.93, 0.96].flatMap((base) =>
      [0, 0.5].flatMap((off) =>
        [1, 1.25].flatMap((rip) =>
          [12, 18, 999].flatMap((maxOff) =>
            [0, 0.3].map((back) => [
              `fin-e${base}-o${off}-r${rip}-t${maxOff}-k${back}`,
              { mode: 'dial', slow: 24, minHist: 6, baseExp: base, offExp: off * base, ripZ: rip, backZ: back, maxOff, dipZ: -1, clip: 0.15, band: 0.01, ddStop: 0.15 } as Partial<Params>,
            ]),
          ),
        ),
      ),
    ),
  ),
  // No timing at all: always the strongest four (pure rotation).
  'top4-only': { useMkt: false, useAsset: false, topK: 4, redistribute: true, minHist: 12, rankLook: 24, ddStop: 0.5 },
};

const dir = process.argv[2];
if (dir === undefined) throw new Error('usage: node tools/backtest.ts <kit>/dataset [variant ...]');
const src = load(dir);
const full = simulate(src, bot(DEFAULTS));
const fullBh = simulate(src, buyAndHold());
console.log(`full dev window: bot ${full.pnl.toFixed(2)} USDC (${full.trades} trades, dd ${full.dd.toFixed(4)}, exposure ${full.exposure.toFixed(3)}); buy-and-hold ${fullBh.pnl.toFixed(2)} USDC (dd ${fullBh.dd.toFixed(4)})`);
const all = scenarios(src);
const base = all.map((x) => simulate(x.sc, buyAndHold()).pnl);
for (const g of GROUPS) {
  const b = base.filter((_, i) => all[i]!.group === g).sort((a, b2) => a - b2);
  console.log(`buy-and-hold ${g}: n ${b.length} median ${quantile(b, 0.5).toFixed(0)} p10 ${quantile(b, 0.1).toFixed(0)} p90 ${quantile(b, 0.9).toFixed(0)}`);
}
const wanted = process.argv.slice(3);
for (const [name, over] of Object.entries(VARIANTS)) {
  if (wanted.length > 0 && !wanted.includes(name)) continue;
  report(name, { ...DEFAULTS, ...over }, all, base);
}
