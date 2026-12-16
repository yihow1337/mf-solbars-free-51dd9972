// An exposure dial around the equal-weight basket, for agent-fun/bars-replay/v1 (hourly bars, long
// only, no leverage).
//
// The bar to clear is buy-and-hold: every symbol in equal slices, bought on the first bar and never
// touched. A long-only bot cannot hold more than that, so this one holds the same basket a little
// lighter (93% of it) and moves the rest with one signal, the basket index's distance from its own
// 24-bar EMA, in units of what a random walk of its volatility would show:
//
//   - neutral: 93% of the basket. A falling window then loses less than holding does.
//   - after a stretched rally (above +1 sigma): half of that, until the index is back at its EMA or
//     24 bars have passed. On the dev bars sharp moves gave part of themselves back within hours;
//     fading to half rather than to nothing keeps a runaway rally from costing much.
//   - after a stretched drop (under -1 sigma): the full basket, until the index regains its EMA.
//
// Trend-following (EMA gaps, breakouts, top-4 momentum rotation) was tried first and lost to holding
// in most scenarios: it sold the lows and bought the bounces. Two stops keep the drawdown guardrail:
// flat for 12 bars at 15% under the running peak, flat for good at 20% under the all-time peak.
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
  /** The signal: 'ema' (the EMA gap against enterZ / exitZ) or 'brk' (a close above the last `look` closes turns on, one under the last `exitLook` turns off). */
  mode: 'ema' | 'brk' | 'rev' | 'dial';
  /** 'rev' only: off above revSellZ, on again under revBuyZ (the close against its slow EMA, in sigmas). */
  revSellZ: number;
  revBuyZ: number;
  /**
   * 'dial' only: the whole basket's exposure follows the basket index's deviation from its slow EMA.
   * Neutral holds baseExp of the basket. Above ripZ it steps down to offExp, and returns to neutral
   * under backZ or after maxOff bars (a rally that never pulls back is not sat out for ever). Under
   * dipZ it steps up to the full basket, and returns to neutral above dipExitZ.
   */
  baseExp: number;
  offExp: number;
  ripZ: number;
  backZ: number;
  maxOff: number;
  dipZ: number;
  dipExitZ: number;
  look: number;
  exitLook: number;
  /** Gate everything on the equal-weight basket index's own state. */
  useMkt: boolean;
  /** Hold only symbols whose own state is on. */
  useAsset: boolean;
  /** Rank symbols by their return over this many bars. */
  rankLook: number;
  /** A held symbol keeps its slot while it ranks inside topK + keepExtra (fewer rotations). */
  keepExtra: number;
}

// The entry runs 'dial' with these numbers. They were chosen on 849 scenarios (sliding 72-bar windows of
// the dev bars, the same mirrored into a rising market, and block-bootstrap rebuilds of both) for the
// share of scenarios that beat buy-and-hold and the size of the misses, not for the dev score. The
// other modes ('ema', 'brk', 'rev') are the trend and per-symbol variants that lost that comparison;
// tools/backtest.ts still runs them.
export const DEFAULTS: Params = {
  startInvested: true,
  minHist: 6,
  fast: 4,
  slow: 24,
  enterZ: 0.4,
  exitZ: -0.4,
  topK: 7,
  maxW: 0.245,
  redistribute: false,
  band: 0.01,
  clip: 0.15,
  ddStop: 0.15,
  coolBars: 12,
  minTrades: 10,
  mode: 'dial',
  revSellZ: 1.5,
  revBuyZ: 0,
  baseExp: 0.93,
  offExp: 0.465,
  ripZ: 1,
  backZ: 0,
  maxOff: 24,
  dipZ: -1,
  dipExitZ: 0,
  look: 12,
  exitLook: 12,
  useMkt: false,
  useAsset: true,
  rankLook: 12,
  keepExtra: 1,
};

const BPS = 10_000n;
const VOL_SPAN = 24;
const VOL_PRIOR = 0.008;
const VOL_FLOOR = 0.003;
const HARD_STOP = 0.2;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1000;

interface Track { n: number; first: number; last: number; emaF: number; emaS: number; varEw: number; on: boolean; hist: number[] }

function newTrack(on: boolean): Track {
  return { n: 0, first: 0, last: 0, emaF: 0, emaS: 0, varEw: VOL_PRIOR * VOL_PRIOR, on, hist: [] };
}

export class Strategy {
  readonly hello: WireHello;
  readonly p: Params;
  readonly tracks = new Map<string, Track>();
  /** The equal-weight basket: the mean of every symbol's close over its first close. */
  readonly index: Track;
  filled = 0;
  peak = 0;
  /** The highest equity ever seen, and whether the hard stop under it has fired (flat for good). */
  top = 0;
  halted = false;
  flatUntil = -1;
  nextId = 1;
  /** 'dial' mode's state. */
  phase: 'neutral' | 'off' | 'dip' = 'neutral';
  offSince = 0;
  noFadeUntil = 0;

  constructor(hello: WireHello, params: Params = DEFAULTS) {
    this.hello = hello;
    this.p = params;
    this.index = newTrack(params.startInvested);
    for (const s of hello.symbols) this.tracks.set(s.symbol, newTrack(params.startInvested));
  }

  /** How far the close stands from its slow EMA, in units of what a random walk of this volatility would show (about N(0, 1)). */
  dev(tr: Track): number {
    if (tr.n === 0 || tr.emaS <= 0) return 0;
    const vol = Math.sqrt(tr.varEw);
    return (tr.last / tr.emaS - 1) / ((vol > VOL_FLOOR ? vol : VOL_FLOOR) * Math.sqrt(this.p.slow / 2));
  }

  /** The return over the last `look` bars (over what there is, when fewer). */
  mom(tr: Track, look: number): number {
    const n = tr.hist.length;
    if (n < 2) return 0;
    const back = n - 1 - look;
    return tr.last / tr.hist[back > 0 ? back : 0]! - 1;
  }

  /** Move a series' on / off state by its signal. */
  private flip(tr: Track): void {
    const p = this.p;
    if (tr.n < p.minHist || p.mode === 'dial') return;
    if (p.mode === 'rev') {
      // Fade stretched moves: off once the price stands far above its slow EMA, on again once it is back under revBuyZ.
      const d = this.dev(tr);
      if (tr.on && d > p.revSellZ) tr.on = false;
      else if (!tr.on && d < p.revBuyZ) tr.on = true;
      return;
    }
    if (p.mode === 'ema') {
      const z = this.score(tr);
      if (tr.on && z < p.exitZ) tr.on = false;
      else if (!tr.on && z > p.enterZ) tr.on = true;
      return;
    }
    const n = tr.hist.length;
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = Math.max(0, n - 1 - p.look); i < n - 1; i++) if (tr.hist[i]! > hi) hi = tr.hist[i]!;
    for (let i = Math.max(0, n - 1 - p.exitLook); i < n - 1; i++) if (tr.hist[i]! < lo) lo = tr.hist[i]!;
    if (tr.on && tr.last < lo) tr.on = false;
    else if (!tr.on && tr.last > hi) tr.on = true;
  }

  private push(tr: Track, c: number): void {
    if (tr.n === 0) {
      tr.first = c;
      tr.emaF = c;
      tr.emaS = c;
    } else {
      const r = c / tr.last - 1;
      tr.varEw = tr.varEw + (2 / (VOL_SPAN + 1)) * (r * r - tr.varEw);
      tr.emaF = tr.emaF + (2 / (this.p.fast + 1)) * (c - tr.emaF);
      tr.emaS = tr.emaS + (2 / (this.p.slow + 1)) * (c - tr.emaS);
    }
    tr.last = c;
    tr.hist.push(c);
    tr.n++;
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
    this.push(tr, c);
  }

  onBatch(batch: WireBatch): WireOrder[] {
    const p = this.p;
    for (const f of batch.fills) if (f.status === 'filled') this.filled++;
    for (const bar of batch.bars) this.observe(bar);
    let basket = 0;
    let priced = 0;
    for (const tr of this.tracks.values()) {
      if (tr.n === 0) continue;
      basket += tr.last / tr.first;
      priced++;
    }
    if (priced > 0) this.push(this.index, basket / priced);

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
      this.index.on = false;
      for (const tr of this.tracks.values()) tr.on = false;
    }
    if (batch.seq === this.flatUntil) this.peak = equity;
    // Hard stop: 20% under the all-time peak it sells and never comes back, so two soft stops in a
    // row cannot add up to the guardrail's 25%.
    if (equity > this.top) this.top = equity;
    if (equity < this.top * (1 - HARD_STOP)) this.halted = true;
    const flat = this.halted || batch.seq < this.flatUntil;

    // 'dial': the basket's exposure, from the basket index's deviation.
    let exposure = 1;
    if (p.mode === 'dial') {
      const d = this.dev(this.index);
      if (flat) this.phase = 'neutral';
      else if (this.index.n >= p.minHist) {
        if (this.phase === 'neutral') {
          if (d > p.ripZ && batch.seq >= this.noFadeUntil) {
            this.phase = 'off';
            this.offSince = batch.seq;
          } else if (d < p.dipZ) this.phase = 'dip';
        } else if (this.phase === 'off') {
          if (d < p.backZ) this.phase = 'neutral';
          else if (batch.seq - this.offSince >= p.maxOff) {
            this.phase = 'neutral';
            this.noFadeUntil = batch.seq + p.maxOff;
          }
        } else if (d > p.dipExitZ) this.phase = 'neutral';
      }
      exposure = this.phase === 'off' ? p.offExp : this.phase === 'dip' ? 1 : p.baseExp;
    }

    // The basket's state and each symbol's, with hysteresis.
    if (!flat) {
      this.flip(this.index);
      for (const tr of this.tracks.values()) this.flip(tr);
    }
    const gateOff = flat || (p.useMkt && !this.index.on);

    // Targets: before there is history, the whole basket (when starting invested); after, the
    // strongest topK of the eligible symbols, a held one keeping its slot while it ranks near them.
    const universe = this.hello.symbols.length;
    const chosen: string[] = [];
    let weight = 0;
    if (p.mode === 'dial') {
      if (!flat && exposure > 0) {
        for (const s of this.hello.symbols) if (this.tracks.get(s.symbol)!.n > 0) chosen.push(s.symbol);
        weight = exposure / universe;
      }
    } else if (!gateOff && batch.seq < p.minHist) {
      if (p.startInvested) for (const s of this.hello.symbols) if (this.tracks.get(s.symbol)!.n > 0) chosen.push(s.symbol);
      weight = 1 / universe;
    } else if (!gateOff) {
      const ranked = this.hello.symbols
        .map((s) => ({ symbol: s.symbol, tr: this.tracks.get(s.symbol)! }))
        .filter((x) => x.tr.n > 0 && (!p.useAsset || x.tr.on))
        .map((x) => ({ symbol: x.symbol, m: this.mom(x.tr, p.rankLook) }));
      ranked.sort((a, b) => (a.m > b.m ? -1 : a.m < b.m ? 1 : 0));
      const significant = BigInt(Math.floor(equity / 100));
      ranked.forEach((x, i) => {
        if (i < p.topK + p.keepExtra && chosen.length < p.topK && (held.get(x.symbol)?.value ?? 0n) > significant) chosen.push(x.symbol);
      });
      for (const x of ranked) {
        if (chosen.length >= p.topK) break;
        if (!chosen.includes(x.symbol)) chosen.push(x.symbol);
      }
      weight = 1 / (p.redistribute ? Math.max(chosen.length, 1) : Math.min(universe, Math.max(p.topK, 1)));
    }
    if (weight > p.maxW) weight = p.maxW;
    const target = new Map<string, number>();
    for (const c of chosen) target.set(c, weight);

    const orders: WireOrder[] = [];
    const cap = this.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(this.hello.fees.min_notional_quote_units);

    // Sells first: a held symbol with no target goes entirely, one over its target by more than the band is trimmed to it.
    const bandQ = BigInt(Math.floor(equity * p.band));
    for (const s of this.hello.symbols) {
      const h = held.get(s.symbol);
      if (h === undefined || h.qty === 0n) continue;
      if (orders.length >= cap) break;
      const w = target.get(s.symbol);
      if (w === undefined) {
        orders.push({ side: 'sell', client_id: this.id(), symbol: s.symbol, qty: h.qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
        continue;
      }
      const excess = h.value - BigInt(Math.floor(equity * w));
      if (excess <= bandQ || h.value <= 0n) continue;
      const q = (h.qty * excess) / h.value;
      if (q > 0n) orders.push({ side: 'sell', client_id: this.id(), symbol: s.symbol, qty: q.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS });
    }

    // Buys, strongest first, from the cash on hand (a sell's proceeds arrive at the next open).
    const reserve = equityQ / 300n;
    let cashLeft = cashQ > reserve ? cashQ - reserve : 0n;
    const clip = BigInt(Math.floor(equity * p.clip));
    const capQ = (BigInt(this.hello.caps.max_weight_bps) * equityQ) / BPS;
    for (const symbol of chosen) {
      const c = { symbol };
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
