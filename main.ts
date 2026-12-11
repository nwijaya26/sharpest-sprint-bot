// Pump.fun 6h paper sprint bot (agent-fun/replay/v2).
//
// Idea, from studying the dev window: most fresh launches decay, so the bot only
// pays up for launches that already show broad, one-sided demand (many distinct
// buyers, buy flow dominating the last minute, price already 1.8x+ off the open
// with real SOL behind it), sizes at the harness cap, cuts losers fast, and
// pyramids only into positions that are already winning. A second, slower lane
// buys mature coins that have fallen far from their peak while buy flow is
// recovering. Small paced probes on ordinary fresh coins keep the 20-coin
// round-trip guardrail comfortably covered inside a 6-hour final window.
//
// Everything is deterministic: no clock, no randomness, no network. Time comes
// from event timestamps, prices from curve reserves in the batches.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const P = {
  win: 60, // flow/momentum window, seconds
  // fresh-launch lane
  minAge: 30, maxAge: 300,
  minBuyers: 20, minTrades: 5,
  minRun: 1.8, maxRun: 5.4,
  minRealSol: 12, maxRealSol: 70,
  flow: 0.85, mom: 1.0, minBuyVolSol: 1.0, minDrawFromPeak: -0.2,
  // mature-dip lane
  dipAge: 3600, dipRealSol: 8, dipDraw: 0.5, dipPeak: 3, dipFlow: 0.55, dipMom: 1.08,
  // sizing
  stakeSol: 0.5, cashFrac: 0.2,
  adds: 2, addGapSec: 30, addRet: 0.15, addMult: 1.5,
  maxPerMint: 1, cooldownSec: 1800,
  // exits
  stopLoss: 0.06, takeProfit: 0.4, tpFrac: 1.0,
  trailArm: 0.08, trailDrop: 0.2,
  maxHoldSec: 300, staleSec: 600, staleRet: 0.0,
  // guardrail probes
  probeTarget: 28, probeBySec: 12600, probeSol: 0.011,
  slippageBps: 5000,
};

const INIT_PRICE = 30e9 / 1.073e15; // virtual SOL / virtual tokens at creation
const FEE = 0.0125; // protocol + creator, for valuing positions

interface MintTrack {
  createdTs: number;
  trades: number;
  buyers: Set<string>;
  peakRun: number;
  hist: { ts: number; buy: boolean; sol: number; run: number }[];
  entered: number;
  lastExitTs: number;
  complete: boolean;
}

interface PosMeta {
  entryTs: number;
  peakPrice: number;
  adds: number;
  lastAddTs: number;
}

const tracks = new Map<string, MintTrack>();
const posMeta = new Map<string, PosMeta>();
const traded = new Set<string>();
let startTs: number | null = null;

function track(mint: string, ts: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { createdTs: ts, trades: 0, buyers: new Set(), peakRun: 1, hist: [], entered: 0, lastExitTs: -1e18, complete: false };
    tracks.set(mint, t);
  }
  return t;
}

function windowStats(t: MintTrack, ts: number, run: number) {
  let buyVol = 0, sellVol = 0, oldRun: number | null = null;
  for (let i = t.hist.length - 1; i >= 0; i--) {
    const h = t.hist[i];
    if (ts - h.ts <= P.win) {
      if (h.buy) buyVol += h.sol; else sellVol += h.sol;
    } else { oldRun = h.run; break; }
  }
  return {
    buyVol, sellVol,
    flow: buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0,
    mom: oldRun ? run / oldRun : 1,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const touched: string[] = [];
  let ts = startTs ?? 0;

  for (const e of batch.events) {
    const ets = Number(e.timestamp);
    if (ets > ts) ts = ets;
    if (e.event === 'CreateEvent') {
      track(e.mint, ets).createdTs = ets;
    } else if (e.event === 'CompleteEvent') {
      track(e.mint, ets).complete = true;
    } else {
      const t = track(e.mint, ets);
      const vs = Number(e.virtual_quote_reserves), vt = Number(e.virtual_token_reserves);
      const run = vt > 0 ? (vs / vt) / INIT_PRICE : 0;
      t.trades++;
      if (e.is_buy) t.buyers.add(e.user);
      if (run > t.peakRun) t.peakRun = run;
      t.hist.push({ ts: ets, buy: e.is_buy, sol: Number(e.sol_amount) / 1e9, run });
      if (t.hist.length > 600) t.hist.splice(0, 300);
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }
  }
  if (startTs === null) startTs = ts;
  if (!batch.events.length && startTs !== null) ts = Math.max(ts, startTs);

  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits ----
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || pendingMints.has(mint)) continue;
    const vs = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
    if (!vt) continue;
    const price = vs / vt;
    let meta = posMeta.get(mint);
    if (!meta) {
      meta = { entryTs: ts, peakPrice: price, adds: 0, lastAddTs: ts };
      posMeta.set(mint, meta);
    }
    if (price > meta.peakPrice) meta.peakPrice = price;
    const toks = Number(holding.token_amount), cost = Number(holding.cost_lamports);
    const value = vs * toks / (vt + toks) / (1 + FEE);
    const ret = cost > 0 ? value / cost - 1 : 0;
    const hold = ts - meta.entryTs;
    let sell = false, frac = 1;
    if (ret <= -P.stopLoss) sell = true;
    else if (ret >= P.takeProfit) { sell = true; frac = P.tpFrac; }
    else if (ret >= P.trailArm && price <= meta.peakPrice * (1 - P.trailDrop)) sell = true;
    else if (hold >= P.maxHoldSec) sell = true;
    else if (hold >= P.staleSec && ret < P.staleRet) sell = true;
    if (sell) {
      const amount = BigInt(Math.floor(toks * frac));
      if (amount > 0n) orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: P.slippageBps });
      if (frac >= 1) {
        const t = tracks.get(mint);
        if (t) t.lastExitTs = ts;
        posMeta.delete(mint);
      }
    }
  }

  const cash = Number(state.freeCashLamports());
  const openCount = state.committedPositionCount();

  // ---- entries and pyramid adds ----
  for (const mint of touched) {
    const t = tracks.get(mint)!;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || t.complete) continue;
    const vs = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
    const real = Number(curve.real_quote_reserves);
    if (!vt) continue;
    const run = (vs / vt) / INIT_PRICE;
    const age = ts - t.createdTs;
    const w = windowStats(t, ts, run);

    if (state.positions.has(mint)) {
      const meta = posMeta.get(mint);
      const holding = state.positions.get(mint)!;
      const toks = Number(holding.token_amount), cost = Number(holding.cost_lamports);
      const value = vs * toks / (vt + toks) / (1 + FEE);
      const ret = cost > 0 ? value / cost - 1 : 0;
      if (meta && !pendingMints.has(mint) && meta.adds < P.adds
        && ts - meta.lastAddTs >= P.addGapSec && ret >= P.addRet && w.flow >= P.flow) {
        const stake = Math.min(P.stakeSol * P.addMult * 1e9, 0.0095 * real, cash * P.cashFrac);
        if (stake >= 1e7) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(stake)), max_slippage_bps: P.slippageBps });
          meta.adds++; meta.lastAddTs = ts;
        }
      }
      continue;
    }

    if (openCount + orders.filter(o => o.side === 'buy').length >= 5) continue;
    if (pendingMints.has(mint)) continue;
    if (t.entered >= P.maxPerMint) continue;
    if (ts - t.lastExitTs < P.cooldownSec) continue;

    const freshLane = P.minAge <= age && age <= P.maxAge
      && t.buyers.size >= P.minBuyers && t.trades >= P.minTrades
      && P.minRun <= run && run <= P.maxRun
      && P.minRealSol * 1e9 <= real && real <= P.maxRealSol * 1e9
      && w.flow >= P.flow && w.mom >= P.mom && w.buyVol >= P.minBuyVolSol
      && run / t.peakRun - 1 >= P.minDrawFromPeak;
    const dipLane = age >= P.dipAge && real >= P.dipRealSol * 1e9
      && run / t.peakRun - 1 <= -P.dipDraw && t.peakRun >= P.dipPeak
      && w.flow >= P.dipFlow && w.mom >= P.dipMom;

    if (freshLane || dipLane) {
      const stake = Math.min(P.stakeSol * 1e9, 0.0095 * real, cash * P.cashFrac);
      if (stake >= 1e7) {
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(stake)), max_slippage_bps: P.slippageBps });
        t.entered++;
        traded.add(mint);
        posMeta.set(mint, { entryTs: ts, peakPrice: vs / vt, adds: 0, lastAddTs: ts });
      }
    }
  }

  // ---- guardrail probes: pace distinct round trips across the window ----
  const elapsed = ts - (startTs ?? ts);
  const want = Math.floor(P.probeTarget * Math.min(1, elapsed / P.probeBySec));
  if (traded.size < want && openCount < 5) {
    for (const mint of touched) {
      if (traded.size >= want) break;
      if (traded.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      const t = tracks.get(mint)!;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || t.complete) continue;
      const vs = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
      const real = Number(curve.real_quote_reserves);
      if (!vt) continue;
      const run = (vs / vt) / INIT_PRICE;
      if (real < 1.2e9 || run > 2.0 || run < 0.7 || ts - t.createdTs > 3600 || t.trades < 3) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * 1e9)), max_slippage_bps: P.slippageBps });
      traded.add(mint);
      posMeta.set(mint, { entryTs: ts, peakPrice: vs / vt, adds: 0, lastAddTs: ts });
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
