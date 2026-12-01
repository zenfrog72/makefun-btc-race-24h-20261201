// BTC 24h race bot (bars-replay/v1).
//
// Strategy sketch: position size follows a slow momentum regime (up / neutral /
// down) with hysteresis, so the book leans long only while the hour-scale trend
// supports it. Fresh entries prefer weakness — pullbacks below the 30-bar mean
// or off the 40-bar high that are already turning up — while strong tapes get a
// larger core. Orders execute in ~100-110 USDC tranches toward a target weight
// adjusted by dip/rip tilts and profit milestones, with a hard stop, a trailing
// exit and staged take-profits. A separate pace projection watches the fill
// count against the pace needed for 25 trades in 240 bars and, when the bot
// falls behind, forces small trades (including short-lived bounce probes in
// downtrends) so activity never stalls. Decisions use only closes up to the
// current batch: no clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

type Regime = 'up' | 'neu' | 'down';
type EntryMode = 'pull' | 'boom' | 'climb' | null;

interface BounceEpisode {
  age: number;
  stage: number;
  size: number;
  probe: boolean;
}

const MICRO_PER_USDC = 1_000_000n;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 10_000;

// ---- persistent strategy state ----
const closes: number[] = [];
let ema10: number | null = null;
let ema30: number | null = null;
let regime: Regime = 'neu';
let pendingRegime: Regime | null = null;
let pendingCount = 0;
let downSince = -1;
let strongTape = false;
let tilt = 0;
let milestoneTilt = 0;
let milestonePending = 0;
const milestonesHit = new Set<number>();
let bounce: BounceEpisode | null = null;
let lastTradeBar = -99;
let lastForceBar = -99;
let peakClose = 0;
let coolUntil = -1;
let weakUntil = -1;
let reentryWeakUntil = -1;
let exitTranche: number | null = null;
let entryMode: EntryMode = null;
let losingEpisodes = 0;
let episodeCost = 0n;
let episodeProceeds = 0n;
const tradeBars: number[] = [];
const flipBars: number[] = [];

function buyOrder(symbol: string, notionalMicro: bigint): OrderInput {
  return { side: 'buy', symbol, notional_quote_units: notionalMicro, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

function buyUsdc(symbol: string, amountUsdc: number): OrderInput {
  return buyOrder(symbol, BigInt(Math.floor(amountUsdc * 1_000_000)));
}

function sellOrder(symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

// Quantity worth roughly `usdc` at the latest close, rounded up, never more than held.
function qtyForUsdc(state: BarsState, symbol: string, heldQty: bigint, usdc: number): bigint {
  const currentValue = state.value(symbol, heldQty);
  if (currentValue <= 0n) return heldQty;
  const wantMicro = BigInt(Math.round(usdc)) * MICRO_PER_USDC;
  const q = (heldQty * wantMicro + currentValue - 1n) / currentValue;
  return q > heldQty ? heldQty : q;
}

// Momentum in bps over k bars; before enough history exists, measure from the first close.
function momentumBps(j: number, k: number): number {
  const ref = j < k ? closes[0] : closes[j - k];
  return 10000 * (closes[j] / ref - 1);
}

// Raw regime from 60-bar momentum, with different exit thresholds per current regime.
function rawRegime(mom60: number): Regime {
  if (regime === 'up') return mom60 <= -12 ? (mom60 <= -66 ? 'down' : 'neu') : 'up';
  if (regime === 'down') return mom60 >= 5 ? (mom60 >= 42 ? 'up' : 'neu') : 'down';
  return mom60 >= 42 ? 'up' : mom60 <= -66 ? 'down' : 'neu';
}

function decide(state: BarsState, symbol: string, qtyDivisor: number, j: number): OrderInput[] {
  const c = closes[j];
  const e10 = ema10 ?? c;
  const e30 = ema30 ?? c;

  const mom10 = momentumBps(j, 10);
  const mom60 = momentumBps(j, 60);
  const mom120 = j >= 120 ? momentumBps(j, 120) : null;
  const dev30 = 10000 * (c / e30 - 1);
  const upbar = j >= 1 && c > closes[j - 1];
  const upbar2 = upbar && j >= 2 && closes[j - 1] > closes[j - 2];
  const hiStart = Math.max(0, j - 39);
  let hi40 = closes[hiStart];
  for (let t = hiStart + 1; t <= j; t++) hi40 = Math.max(hi40, closes[t]);
  const pullFromHi = 10000 * (c / hi40 - 1);

  // Regime flips need three consecutive raw readings to stick.
  const raw = rawRegime(mom60);
  if (raw !== regime) {
    if (pendingRegime === raw) pendingCount++;
    else {
      pendingRegime = raw;
      pendingCount = 1;
    }
    if (pendingCount >= 3) {
      regime = raw;
      flipBars.push(j);
      pendingRegime = null;
      pendingCount = 0;
      if (raw === 'down') downSince = j;
    }
  } else {
    pendingRegime = null;
    pendingCount = 0;
  }

  let flipsRecent = 0;
  for (const f of flipBars) if (j - f <= 120) flipsRecent++;
  const chop = flipsRecent >= 3;

  // Strong-tape flag: set on decisive momentum, cleared when it fades.
  if (strongTape && ((mom120 !== null && mom120 <= -5) || mom60 <= -30)) strongTape = false;
  else if (!strongTape && (mom60 >= 95 || (mom120 !== null && mom120 >= 23))) strongTape = true;

  // Pace projection: 25 fills per 240 bars is the activity yardstick.
  let recent200 = 0;
  let recent240 = 0;
  for (const t of tradeBars) {
    if (j - t <= 200) recent200++;
    if (j - t < 240) recent240++;
  }
  const elapsed240 = Math.min(j + 1, 240);
  const paceDebt = (25 * elapsed240) / 240 - recent240;
  const paceNeeded = 25 - recent240;
  const paceRemain = j < 240 ? 239 - j : 240;
  const paceBehind = j >= 45 && paceDebt >= 2.0;
  const paceSevere = j >= 45 && paceDebt >= 4.5;
  const paceGuarantee = j < 240 && paceNeeded > 0 && paceRemain <= paceNeeded * 4 + 12;
  const pacing = (j > 90 && recent200 < 18) || paceBehind ? 1 : 0;

  // Execution knobs tighten slightly while pacing.
  const tranche = pacing ? 100 : 110;
  const band = pacing ? 100 : 105;
  const bounceDev = pacing ? 32 : 40;
  const pullDev = pacing ? 10 : 16;
  const ripDev = (strongTape ? 82 : 42) - (pacing ? 8 : 0);
  const dipDev = 36 - (pacing ? 6 : 0);

  const position = state.positions.get(symbol);
  const qty = position?.qty ?? 0n;
  const costMicro = position?.cost ?? 0n;
  const qtyBtc = Number(qty) / qtyDivisor;
  const costUsdc = Number(costMicro) / 1_000_000;
  const cashUsdc = Number(state.cash) / 1_000_000;
  const gain = qty > 0n ? 10000 * (c / (costUsdc / qtyBtc) - 1) : 0;
  const curValUsdc = qtyBtc * c;

  // Dip/rip tilts shift the target weight; milestone tilt unwinds on weakness.
  if (tilt > 0 && dev30 >= -4) tilt = 0;
  if (tilt < 0 && dev30 <= 8) tilt = 0;
  if (dev30 <= -dipDev && regime !== 'down') tilt = 64;
  if (dev30 >= ripDev && regime !== 'down') tilt = -144;
  if (milestoneTilt < 0 && (dev30 <= -7 || (qty > 0n && gain <= 25))) {
    milestoneTilt = 0;
    milestonesHit.clear();
  }
  if (qty > 0n && c > peakClose) peakClose = c;

  // Bounce episodes (downtrend counter-trades) run their own exit ladder.
  // The ladder sells half at +50 bps, then exits at +65 bps or locks in the gain if it fades to +15 bps.
  if (bounce !== null) {
    bounce.age++;
    const bounceGain = gain;
    if (bounceGain <= -49 || bounce.age >= (bounce.probe ? 20 : 40)) {
      bounce = null;
      coolUntil = j + 8;
      return qty > 0n ? [sellOrder(symbol, qty)] : [];
    }
    if (bounce.probe && mom10 >= 20 && dev30 >= -30 && c > e10) {
      bounce.probe = false;
      bounce.size = 470;
    }
    if (bounce.stage === 0 && bounceGain >= 50) {
      bounce.stage = 1;
      let q = qty / 2n;
      if (state.value(symbol, q) < 100_000_000n) q = qty;
      return [sellOrder(symbol, q)];
    }
    if (bounce.stage === 1 && (bounceGain >= 65 || bounceGain <= 15)) {
      if (bounce.probe && bounceGain >= 65 && mom10 >= 15 && regime !== 'down') {
        bounce = null;
        entryMode = 'pull';
        return [];
      }
      bounce = null;
      return qty > 0n ? [sellOrder(symbol, qty)] : [];
    }
    if (regime === 'up' && bounceGain >= 10) {
      bounce = null;
      entryMode = 'pull';
      return [];
    }
    if (bounce.stage === 0 && bounce.age >= 1 && bounceGain > -15) {
      const rem = bounce.size - costUsdc;
      if (rem >= 100) {
        const amt = Math.min(Math.max(tranche, 100), rem, cashUsdc);
        if (amt >= 100) return [buyUsdc(symbol, amt)];
      }
    }
    return [];
  }

  // Downtrend entries: recovery thrusts and oversold bounces, both as bounce episodes.
  if (regime === 'down' && qty === 0n && j > coolUntil && mom10 >= 28 && dev30 >= -25 && c > e10) {
    bounce = { age: 0, stage: 0, size: 470, probe: false };
    const amt = Math.min(Math.max(tranche, 235), 470, cashUsdc);
    return amt >= 100 ? [buyUsdc(symbol, amt)] : [];
  }
  if (regime === 'down' && qty === 0n && j > coolUntil && dev30 <= -bounceDev && (upbar2 || (paceBehind && upbar))) {
    bounce = { age: 0, stage: 0, size: 300, probe: false };
    const amt = Math.min(Math.max(tranche, 150), 300, cashUsdc);
    return amt >= 100 ? [buyUsdc(symbol, amt)] : [];
  }

  // Pace forcing: when fills lag the projection, manufacture the next trade.
  const tierB = paceSevere || paceGuarantee;
  const forceSpacing = paceGuarantee ? 2 : paceDebt >= 4 ? 3 : paceDebt >= 2.5 ? 5 : 8;
  if ((paceBehind || paceGuarantee) && j - lastForceBar >= forceSpacing) {
    if (qty > 0n && curValUsdc >= 220 && gain >= (tierB ? -35 : -10)) {
      lastForceBar = j;
      return [sellOrder(symbol, qtyForUsdc(state, symbol, qty, 110))];
    }
    if (paceGuarantee && qty > 0n && gain >= -50 && paceNeeded >= 2) {
      lastForceBar = j;
      return [sellOrder(symbol, qty)];
    }
    if (qty === 0n && cashUsdc >= 110) {
      if (regime === 'down') {
        const okA = upbar && dev30 <= -25;
        const okB = dev30 <= 2 && j > coolUntil - (paceGuarantee ? 6 : 4);
        if (tierB ? okB : okA) {
          lastForceBar = j;
          bounce = { age: 0, stage: 0, size: 220, probe: true };
          return [buyOrder(symbol, 110_000_000n)];
        }
      } else {
        const okA = upbar && dev30 <= 10;
        const okB = dev30 <= 5 || (regime === 'up' && dev30 <= 30);
        if (tierB ? okB : okA) {
          lastForceBar = j;
          entryMode = 'pull';
          return [buyOrder(symbol, 110_000_000n)];
        }
      }
    }
  }

  // Core exits: hard stop, trailing-stop arming, milestone take-profits.
  if (qty > 0n) {
    if (gain <= -90) {
      coolUntil = j + 8;
      weakUntil = j + 25;
      return [sellOrder(symbol, qty)];
    }
    const trail = gain >= 110 ? 22 : entryMode === 'climb' ? 36 : 55;
    if (gain > 5 && peakClose > 0 && 10000 * (c / peakClose - 1) <= -trail) {
      coolUntil = j + 8;
      weakUntil = j + 25;
      exitTranche = 450;
    }
    if (milestonePending >= 100 && curValUsdc >= 200) {
      milestonePending -= 100;
      lastTradeBar = j;
      return [sellOrder(symbol, qtyForUsdc(state, symbol, qty, 100))];
    }
    const milestones = [55, 90, 125, 160];
    for (let mi = 0; mi < milestones.length; mi++) {
      if (gain >= milestones[mi] && !milestonesHit.has(mi) && curValUsdc >= 320) {
        milestonesHit.add(mi);
        milestoneTilt -= 200;
        milestonePending = 100;
        lastTradeBar = j;
        return [sellOrder(symbol, qtyForUsdc(state, symbol, qty, 100))];
      }
    }
  }

  // Target weight from regime, tilts and risk brakes; trade only outside the dead band.
  let base = regime === 'up' ? (strongTape ? 880 : 528) : regime === 'neu' ? 650 : 0;
  if (regime === 'up' && chop) base = Math.min(base, 300);
  if (losingEpisodes >= 2) base *= 0.4;
  let target = base + tilt + milestoneTilt;
  if (qty > 0n && mom10 <= -35) target = Math.min(target, 144);
  if (qty > 0n && mom10 <= -50) {
    target = 0;
    coolUntil = Math.max(coolUntil, j + 8);
    weakUntil = Math.max(weakUntil, j + 20);
  }
  target = Math.min(950, Math.max(0, target));
  if (j <= coolUntil) target = Math.min(target, costUsdc);
  if (exitTranche !== null) {
    if (qty <= 0n) exitTranche = null;
    else target = 0;
  }
  let diff = target - costUsdc;
  if (Math.abs(diff) < band) return [];
  if (j - lastTradeBar < 1) return [];

  // Buy side: classify the entry, gate it, then step one tranche toward target.
  if (diff > 0) {
    const aligned = e10 > e30;
    const pull = (dev30 <= -pullDev || pullFromHi <= -18) && (upbar || paceSevere);
    const boom = mom10 >= 35 && mom60 >= 50;
    const climbCap = 32 + (mom120 !== null && mom120 >= 25 ? 20 : 0) + (pacing ? 10 : 0);
    const climbTrend = mom120 !== null ? mom120 >= 20 : j >= 60 && mom60 >= 55;
    // The 999 bps floor keeps the climb entry switched off by calibration.
    const climb =
      regime === 'up' && aligned && j >= 55 && climbTrend && mom10 >= 999 && mom10 <= 35 && dev30 <= climbCap;
    const recovery =
      regime === 'up' &&
      downSince >= 0 &&
      j - downSince >= 50 &&
      mom10 >= 10 &&
      dev30 <= 55 &&
      (mom120 === null || mom120 >= 0);

    if (costUsdc === 0) {
      entryMode = pull
        ? 'pull'
        : boom
          ? 'boom'
          : climb || recovery
            ? 'climb'
            : pacing && dev30 <= 5
              ? 'pull'
              : pacing && j > 150 && dev30 <= -15 && upbar
                ? 'pull'
                : null;
      if (entryMode === null) return [];
      if (j <= weakUntil && entryMode !== 'pull') return [];
      if (j <= reentryWeakUntil && entryMode !== 'pull' && dev30 > 5) return [];
      if (entryMode === 'climb' || entryMode === 'boom') diff = Math.min(diff, 316);
    } else {
      const pyramid = gain >= 12 && dev30 <= 20 && mom10 >= -15;
      if (mom10 <= -25 && dev30 > -45) return [];
      const paceAdd = pacing === 1 && (gain >= -20 || dev30 <= -30);
      if (!(pull || boom || dev30 <= -pullDev + 8 || tilt > 0 || pyramid || paceAdd)) return [];
    }

    const tr = entryMode === 'boom' && costUsdc < 316 ? 152 : entryMode === 'pull' ? 110 : tranche;
    const amt = Math.min(tr, diff, cashUsdc);
    if (amt < 100) return [];
    lastTradeBar = j;
    return [buyUsdc(symbol, amt)];
  }

  // Sell side: trim toward target, or exit fully when the target is ~zero.
  const want = -diff;
  let qval = Math.min(exitTranche !== null ? exitTranche : tranche, want);
  if (qval < 100) qval = want;
  const q = target <= 5 ? qty : qtyForUsdc(state, symbol, qty, qval);
  lastTradeBar = j;
  return [sellOrder(symbol, q)];
}

await runBars({
  onBatch(state, batch) {
    const head = state.hello.symbols[0];
    const symbol = head.symbol;
    const bar = batch.bars.find((b) => b.symbol === symbol);
    if (bar === undefined) return [];

    const priceDivisor = 10 ** head.price_scale;
    const qtyDivisor = 10 ** head.qty_scale;
    const close = Number(BigInt(bar.c)) / priceDivisor;
    closes.push(close);
    const j = closes.length - 1;

    // Exponential means, seeded with the first close.
    const k10 = 2 / (10 + 1);
    const k30 = 2 / (30 + 1);
    ema10 = ema10 === null ? close : ema10 + k10 * (close - ema10);
    ema30 = ema30 === null ? close : ema30 + k30 * (close - ema30);

    // Fold fills into the episode ledger (sell notionals are proceeds, fees already out).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      tradeBars.push(j);
      if (fill.side === 'buy') episodeCost += BigInt(fill.notional_quote_units);
      else episodeProceeds += BigInt(fill.notional_quote_units);
    }

    // Close the episode once flat: remember losses, cool off re-entries, reset per-episode marks.
    const heldNow = state.positions.get(symbol);
    const flatNow = heldNow === undefined || heldNow.qty === 0n;
    if (flatNow && episodeCost > 0n) {
      const lost = episodeProceeds < episodeCost;
      losingEpisodes = lost ? losingEpisodes + 1 : 0;
      episodeCost = 0n;
      episodeProceeds = 0n;
      if (lost) reentryWeakUntil = j + 40;
      peakClose = 0;
      milestonesHit.clear();
      milestoneTilt = 0;
      entryMode = null;
    }

    if (state.warmingUp || j < 10) return [];

    return decide(state, symbol, qtyDivisor, j);
  },
});
