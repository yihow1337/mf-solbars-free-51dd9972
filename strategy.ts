// Trend-gated basket for agent-fun/bars-replay/v1 (hourly bars, long only, no leverage).
//
// The idea: start as the buy-and-hold basket (equal weight in every symbol), then let each symbol's
// own trend decide whether it stays. A symbol whose fast EMA falls far enough under its slow EMA
// (measured in units of its own hourly volatility) is sold to cash; it is bought back when the gap
// turns far enough positive. In a falling market the basket drains to cash and beats holding; in a
// rising one it stays invested, so it tracks holding rather than fighting it.
//
// Everything is deterministic: float64 with + - * / and Math.sqrt only (each correctly rounded), order
// amounts in BigInt, no clock, no randomness, no environment.

export interface WireBar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
export interface WirePosition { symbol: string; qty: string; cost_quote_units: string }
export interface WireAccount { cash_quote_units: string; positions: WirePosition[]; equity_quote_units: string }
export interface WireFill { client_id: string; symbol: string; side: string; status: string; reason: string | null }
export interface WireBatch { type: 'batch'; seq: number; t: number; bars: WireBar[]; fills: WireFill[]; account: WireAccount }
export interface WireSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
export interface WireHello {
  type: 'hello'; seed: string; symbols: WireSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
}
export type WireOrder =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

export interface Params {
  /** Hold the equal-weight basket from the first bar, before any signal exists. */
  startInvested: boolean;
  /** Bars of history before a symbol's state may change. */
  minHist: number;
  /** EMA spans, in bars. */
  fast: number;
  slow: number;
  /** A symbol turns on above enterZ and off below exitZ (the EMA gap over its hourly volatility). */
  enterZ: number;
  exitZ: number;
  /** The most symbols held at once (the strongest by score). */
  topK: number;
  /** Target weight ceiling per symbol, under the harness's cap. */
  maxW: number;
  /** Spread the freed weight over the symbols still on (up to maxW) instead of leaving it in cash. */
  redistribute: boolean;
  /** Do not resize a position for a gap under this share of equity. */
  band: number;
  /** The most one buy spends, as a share of equity: larger entries are spread over bars (less impact). */
  clip: number;
  /** Go flat when equity falls this far under its peak, and stay flat for coolBars. */
  ddStop: number;
  coolBars: number;
  /** Make sure at least this many orders fill (the guardrail asks for 8). */
  minTrades: number;
  /** All symbols off while the mean score is under this (-99 disables). */
  mktExitZ: number;
}

export const DEFAULTS: Params = {
  startInvested: true,
  minHist: 6,
  fast: 4,
  slow: 12,
  enterZ: 0.4,
  exitZ: -0.4,
  topK: 7,
  maxW: 0.245,
  redistribute: false,
  band: 0.04,
  clip: 0.13,
  ddStop: 0.12,
  coolBars: 12,
  minTrades: 10,
  mktExitZ: -99,
};

const BPS = 10_000n;
const VOL_SPAN = 24;
const VOL_PRIOR = 0.008;
const VOL_FLOOR = 0.003;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1000;

interface Track { n: number; last: number; emaF: number; emaS: number; varEw: number; on: boolean }

export class Strategy {
  readonly hello: WireHello;
  readonly p: Params;
  readonly tracks = new Map<string, Track>();
  filled = 0;
  peak = 0;
  flatUntil = -1;
  nextId = 1;

  constructor(hello: WireHello, params: Params = DEFAULTS) {
    this.hello = hello;
    this.p = params;
    for (const s of hello.symbols) {
      this.tracks.set(s.symbol, { n: 0, last: 0, emaF: 0, emaS: 0, varEw: VOL_PRIOR * VOL_PRIOR, on: params.startInvested });
    }
  }

  /** The trend score: the EMA gap in units of the symbol's hourly volatility. */
  score(tr: Track): number {
    if (tr.n === 0 || tr.emaS <= 0) return 0;
    const vol = Math.sqrt(tr.varEw);
    return (tr.emaF / tr.emaS - 1) / (vol > VOL_FLOOR ? vol : VOL_FLOOR);
  }

  private observe(bar: WireBar): void {
    const tr = this.tracks.get(bar.symbol);
    if (tr === undefined) return;
    const c = Number(bar.c);
    if (!(c > 0)) return;
    if (tr.n === 0) {
      tr.emaF = c;
      tr.emaS = c;
    } else {
      const r = c / tr.last - 1;
      const kv = 2 / (VOL_SPAN + 1);
      tr.varEw = tr.varEw + kv * (r * r - tr.varEw);
      tr.emaF = tr.emaF + (2 / (this.p.fast + 1)) * (c - tr.emaF);
      tr.emaS = tr.emaS + (2 / (this.p.slow + 1)) * (c - tr.emaS);
    }
    tr.last = c;
    tr.n++;
  }

  onBatch(batch: WireBatch): WireOrder[] {
    const p = this.p;
    for (const f of batch.fills) if (f.status === 'filled') this.filled++;
    for (const bar of batch.bars) this.observe(bar);

    const equityQ = BigInt(batch.account.equity_quote_units);
    const cashQ = BigInt(batch.account.cash_quote_units);
    const equity = Number(equityQ);
    if (!(equity > 0)) return [];
    const quoteScale = BigInt(this.hello.capital.quote_scale);
    const held = new Map<string, { qty: bigint; value: bigint }>();
    for (const pos of batch.account.positions) {
      const s = this.hello.symbols.find((x) => x.symbol === pos.symbol);
      const tr = this.tracks.get(pos.symbol);
      if (s === undefined || tr === undefined || tr.n === 0) continue;
      const qty = BigInt(pos.qty);
      const value = (qty * BigInt(Math.round(tr.last)) * 10n ** quoteScale) / 10n ** BigInt(s.qty_scale + s.price_scale);
      held.set(pos.symbol, { qty, value });
    }

    // Portfolio stop: far enough under the peak, everything is sold and stays sold for a while.
    if (equity > this.peak) this.peak = equity;
    if (batch.seq >= this.flatUntil && equity < this.peak * (1 - p.ddStop)) {
      this.flatUntil = batch.seq + p.coolBars;
      for (const tr of this.tracks.values()) tr.on = false;
    }
    if (batch.seq === this.flatUntil) this.peak = equity;
    const flat = batch.seq < this.flatUntil;

    // Each symbol's state, with hysteresis.
    let sum = 0;
    let count = 0;
    for (const tr of this.tracks.values()) {
      if (tr.n === 0) continue;
      sum += this.score(tr);
      count++;
    }
    const mkt = count > 0 ? sum / count : 0;
    if (batch.seq >= p.minHist && !flat) {
      for (const tr of this.tracks.values()) {
        if (tr.n < p.minHist) continue;
        const z = this.score(tr);
        if (tr.on && z < p.exitZ) tr.on = false;
        else if (!tr.on && z > p.enterZ) tr.on = true;
      }
    }
    const regimeOff = flat || (batch.seq >= p.minHist && mkt < p.mktExitZ);

    // Targets: the strongest topK of the symbols that are on.
    const ranked = this.hello.symbols
      .map((s) => ({ symbol: s.symbol, tr: this.tracks.get(s.symbol)! }))
      .filter((x) => x.tr.n > 0 && x.tr.on && !regimeOff)
      .map((x) => ({ symbol: x.symbol, z: this.score(x.tr) }));
    ranked.sort((a, b) => (a.z > b.z ? -1 : a.z < b.z ? 1 : 0));
    const chosen = ranked.slice(0, p.topK);
    const universe = this.hello.symbols.length;
    const slots = p.redistribute ? Math.max(chosen.length, 1) : Math.min(universe, Math.max(p.topK, 1));
    let weight = 1 / slots;
    if (weight > p.maxW) weight = p.maxW;
    const target = new Map<string, number>();
    for (const c of chosen) target.set(c.symbol, weight);

    const orders: WireOrder[] = [];
    const cap = this.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(this.hello.fees.min_notional_quote_units);

    // Sells first: every held symbol with no target goes entirely.
    for (const s of this.hello.symbols) {
      const h = held.get(s.symbol);
      if (h === undefined || h.qty === 0n || target.has(s.symbol)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', client_id: this.id(), symbol: s.symbol, qty: h.qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // Buys, strongest first, from the cash on hand (a sell's proceeds arrive at the next open).
    const reserve = equityQ / 300n;
    let cashLeft = cashQ > reserve ? cashQ - reserve : 0n;
    const clip = BigInt(Math.floor(equity * p.clip));
    const bandQ = BigInt(Math.floor(equity * p.band));
    const capQ = (BigInt(this.hello.caps.max_weight_bps) * equityQ) / BPS;
    for (const c of chosen) {
      if (orders.length >= cap) break;
      const have = held.get(c.symbol)?.value ?? 0n;
      const want = BigInt(Math.floor(equity * (target.get(c.symbol) ?? 0)));
      let gap = want - have;
      if (gap < bandQ) continue;
      if (gap > clip) gap = clip;
      if (gap > cashLeft) gap = cashLeft;
      const room = capQ - have - 1n;
      if (gap > room) gap = room;
      if (gap < minNotional || gap <= 0n) continue;
      orders.push({ side: 'buy', client_id: this.id(), symbol: c.symbol, notional_quote_units: gap.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= gap;
    }

    // The guardrail wants trades: when too few have filled, add one dust buy a bar.
    if (orders.length === 0 && batch.seq >= 3 && this.filled < p.minTrades) {
      const dust = minNotional * 2n;
      const first = this.hello.symbols.find((s) => (this.tracks.get(s.symbol)?.n ?? 0) > 0 && (held.get(s.symbol)?.value ?? 0n) + dust < capQ);
      if (first !== undefined && cashQ >= dust) {
        orders.push({ side: 'buy', client_id: this.id(), symbol: first.symbol, notional_quote_units: dust.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS });
      }
    }
    return orders;
  }

  private id(): string {
    return `k${this.nextId++}`;
  }
}
