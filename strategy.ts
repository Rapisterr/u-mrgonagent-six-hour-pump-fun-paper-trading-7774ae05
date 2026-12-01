// Two-leg pump.fun bot for agent-fun/replay/v2.
//
// Leg A — reserve-ladder rider (the profit engine). From the kit dev window
// (Nov 2-3 2026, 1222 coins): completers spike to ~14.7x within 3 slots of
// creation, so they cannot be bought cheap; the typical coin then bleeds back
// to its create price, so momentum and dip-buying both lose. But coins that
// climb the real-reserve ladder keep running: a 0.02 SOL probe at 40 SOL of
// real reserve, then a 0.6 SOL conviction add at 55 SOL, take-profit +40%
// and stop -20% on the filled cost basis. The probe doubles as the volume
// leg for the 20-coin guardrail: it fires on ~48 coins per 24h, and the
// probe's take-profit is effectively off (10x) while a higher tier is still
// open, so the add is never stolen by the probe's own exit. A tier counts
// as bought only when its buy FILL arrives, never at send time — otherwise
// the +40% take-profit would fire on the probe's cheap basis right after
// the add fills. Ladder leg alone: +1.36 SOL on dev (48 coins).
//
// Leg B — launch sniper (the volume leg). Buys launches in their first 3
// slots that pass a rug filter (few distinct buyers, small creator buy, no
// creator sell, >= 0.3 SOL real reserve), 0.03 SOL a coin, TP +30% / SL -20% /
// max 30 slots, tight 200 bps buy slippage (a free option against buying a
// frenzy top: the fill is refused when the price jumps). Near breakeven on
// dev and trades ~214 coins per 24h, so the combined bot clears the 20-coin
// guardrail with margin in every 6h slice (24/21/25/39 guardrail coins).
// Sniper positions are capped at 2 open slots so they can never crowd out
// ladder entries.
//
// Locked result (grade-local, dev, process driver): net +1.351 SOL,
// 262 distinct mints, 273 round trips, max drawdown 9.9%, compliant.
// Parameter sweep around the locked point is flat (+0.65 to +1.38 SOL),
// so this is a plateau, not a sharp peak — but the edge is concentrated
// (top 3 coins = 26% of gains; net without them +0.46 SOL), and the final
// window is different data, so the dev number is a signal, not a promise.
//
// Pure function of the batches: no clock, no randomness, no I/O.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Leg A: ladder.
  tiers: number[];
  tierStake: number[];
  tierStepUp: number;
  nearHigh: number;
  highWindow: number;
  stopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  rqFade: number;
  maxHold: number;
  holdIfUp: number;
  maxExposureSol: number;
  /** Most probe (tier-0) positions open at once: probes must never crowd out high-tier entries. */
  maxProbeSlots: number;
  buySlipBps: number;
  cooldown: number;
  minBuySol: number;
  // Leg B: sniper.
  sniperOn: boolean;
  sniperStakeSol: number;
  sniperMaxAge: number;
  sniperMinRealSol: number;
  sniperMaxRealSol: number;
  sniperMaxDevBuySol: number;
  sniperMaxBuyers: number;
  sniperSkipDevSold: boolean;
  sniperTp: number;
  sniperSl: number;
  sniperMaxHold: number;
  sniperBuySlipBps: number;
  sniperMaxSlots: number;
  sniperExitOnDevSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  tiers: [40, 55],
  tierStake: [0.02, 0.6],
  tierStepUp: 0,
  nearHigh: 0.8,
  highWindow: 100,
  stopLoss: 0.2,
  takeProfit: 0.4,
  trail: 1,
  trailArm: 0.1,
  rqFade: 1,
  maxHold: 100000,
  holdIfUp: 0.3,
  maxExposureSol: 3,
  maxProbeSlots: 2,
  buySlipBps: 1500,
  cooldown: 300,
  minBuySol: 0.01,
  sniperOn: true,
  sniperStakeSol: 0.03,
  sniperMaxAge: 3,
  sniperMinRealSol: 0.3,
  sniperMaxRealSol: 30,
  sniperMaxDevBuySol: 2.5,
  sniperMaxBuyers: 3,
  sniperSkipDevSold: true,
  sniperTp: 0.3,
  sniperSl: 0.2,
  sniperMaxHold: 30,
  sniperBuySlipBps: 200,
  sniperMaxSlots: 2,
  sniperExitOnDevSell: true,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Tick {
  slot: number;
  price: number;
  rq: number;
}

interface CoinState {
  ticks: Tick[];
  tierBought: number;
  lastBuyPrice: number;
  coolUntil: number;
  peakRq: number;
  exitTier: number;
  // Sniper tracking.
  createSlot: number | null;
  creator: Pubkey | null;
  devBuy: number;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: number;
  soldByOthers: number;
  trades: number;
  lastTradeSlot: number;
  sniperDone: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  peakRq: number;
  leg: 'ladder' | 'sniper';
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, CoinState>();
  const held = new Map<Pubkey, Held>();
  /** Ladder tier whose buy was SENT but has not filled yet, by mint. tierBought only moves on fills. */
  const sentTier = new Map<Pubkey, number>();
  const keep = p.highWindow + 5;

  const coinOf = (mint: Pubkey): CoinState => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        ticks: [], tierBought: -1, lastBuyPrice: 0, coolUntil: -1e12, peakRq: 0, exitTier: -1,
        createSlot: null, creator: null, devBuy: 0, devSold: false, buyers: new Set(),
        bought: 0, soldByOthers: 0, trades: 0, lastTradeSlot: -1, sniperDone: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  const sellValue = (tokens: number, vq: number, vt: number): number => {
    if (tokens <= 0 || vt <= 0) return 0;
    return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      // Fold fills in first: a ladder tier counts as bought only once its buy filled.
      // (Updating tierBought at send time made the take-profit switch on the probe's
      // cheap cost basis the moment an add was sent, liquidating the position.)
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled') {
          const t = sentTier.get(f.mint);
          if (t !== undefined) {
            const c = coinOf(f.mint);
            c.tierBought = t;
            const h = held.get(f.mint);
            if (h !== undefined && h.leg === 'ladder') {
              h.opened = now;
              h.peakValue = 0;
            }
            sentTier.delete(f.mint);
          }
        }
      }
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createSlot = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.ticks.push({ slot: e.slot, price, rq });
          if (rq > c.peakRq) c.peakRq = rq;
          c.trades++;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            c.bought += sol;
            if (c.creator !== null && e.user === c.creator) {
              if (e.slot === c.createSlot) c.devBuy += sol;
            } else c.buyers.add(e.user);
          } else {
            if (c.creator !== null && e.user === c.creator) c.devSold = true;
            else c.soldByOthers += sol;
          }
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first (both legs).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) {
              if (h.leg === 'ladder') {
                // A probe exit must not cool down the higher tier: the coin may
                // re-enter at the next tier as soon as it gets there.
                c.coolUntil = c.tierBought < p.tiers.length - 1 ? now : now + p.cooldown;
                c.exitTier = Math.max(c.exitTier, c.tierBought);
              } else {
                c.sniperDone = true;
              }
            } else if (h.leg === 'ladder') c.tierBought = -1;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        if (rq > h.peakRq) h.peakRq = rq;
        const tokens = Number(pos.token_amount);
        const value = sellValue(tokens, vq, vt) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        const tp =
          h.leg === 'ladder'
            ? coinOf(mint).tierBought < p.tiers.length - 1
              ? 10 // probe leg: never take profit while a higher tier is still open to add
              : p.takeProfit
            : p.sniperTp;
        const sl = h.leg === 'ladder' ? p.stopLoss : p.sniperSl;
        let exit = h.exiting;
        if (!exit && tp > 0 && value >= cost * (1 + tp)) exit = true;
        if (!exit && value < cost * (1 - sl)) exit = true;
        if (h.leg === 'ladder') {
          if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
          if (!exit && h.peakRq > 0 && rq < h.peakRq * (1 - p.rqFade)) exit = true;
          if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        } else {
          if (!exit && now - h.opened >= p.sniperMaxHold) exit = true;
          if (!exit && p.sniperExitOnDevSell && coinOf(mint).devSold) exit = true;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Ladder entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        const h = held.get(mint);
        if (h !== undefined && h.leg === 'sniper') continue;
        const nextTier = h === undefined ? Math.max(0, c.exitTier + 1) : c.tierBought + 1;
        if (nextTier >= p.tiers.length) continue;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (rq < p.tiers[nextTier]!) continue;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (now < c.coolUntil) continue;
          if (nextTier === 0) {
            // Count probe-only positions (bought at tier 0, never added to a higher tier).
            let probes = 0;
            for (const [mm, hh] of held) if (hh.leg === 'ladder' && coins.get(mm)!.tierBought === 0) probes++;
            if (probes >= p.maxProbeSlots) continue;
          }
          // The near-high filter applies only to first entries: a re-entry at a
          // higher tier after a probe exit must not be blocked by the dip that
          // stopped the probe out.
          if (nextTier === 0) {
            let high = 0;
            for (const t of c.ticks) if (t.price > high) high = t.price;
            if (high > 0 && price < high * p.nearHigh) continue;
          }
        } else {
          if (h.exiting || !h.filled) continue;
          if (p.tierStepUp > 0 && price < c.lastBuyPrice * (1 + p.tierStepUp)) continue;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.tierStake[nextTier]!, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, peakRq: rq, leg: 'ladder' });
          sentTier.set(mint, nextTier);
          c.lastBuyPrice = price;
          slotsLeft--;
        } else {
          h.invested += amount;
          sentTier.set(mint, nextTier);
          c.lastBuyPrice = price;
        }
      }

      // Sniper entries (volume leg). Capped at sniperMaxSlots open so the ladder keeps room.
      if (p.sniperOn) {
        let sniperOpen = 0;
        for (const h of held.values()) if (h.leg === 'sniper') sniperOpen++;
        for (const po of state.pending.values()) if (po.order.side === 'buy' && held.get(po.order.mint)?.leg === 'sniper') sniperOpen++;
        for (const mint of traded) {
          if (orders.length >= cap) break;
          if (sniperOpen >= p.sniperMaxSlots) break;
          if (slotsLeft <= 0) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (pendingByMint.has(mint) || held.has(mint)) continue;
          const c = coins.get(mint)!;
          if (c.sniperDone || c.createSlot === null) continue;
          const age = now - c.createSlot;
          if (age < 0 || age > p.sniperMaxAge) continue;
          if (c.devSold && p.sniperSkipDevSold) continue;
          if (c.devBuy > p.sniperMaxDevBuySol) continue;
          if (c.buyers.size > p.sniperMaxBuyers) continue;
          const rq = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rq < p.sniperMinRealSol || rq > p.sniperMaxRealSol) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.sniperStakeSol);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          const lamports = BigInt(Math.floor(amount * LAMPORTS));
          orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.sniperBuySlipBps });
          free -= amount + tx;
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, peakRq: rq, leg: 'sniper' });
          slotsLeft--;
          sniperOpen++;
        }
      }
      return orders;
    },
  };
}
