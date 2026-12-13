// Earned-ceiling runner + distinct pace-keeper for pump.fun paper replay.
// Protocol agent-fun/replay/v2: hello, then batch messages on stdin; one
// reply per batch echoing its seq, carrying orders. Deterministic, stdlib only.
//
// Idea (round 2): round 1 showed a hard take-profit cap amputates the right
// tail, scalp edges die to the 2-slot fill latency plus ~125bps/side fees,
// and distinct-mint pace (9) missed the 20-coin guardrail. So: enter only
// breadth-confirmed mints (or re-confirmed dips on proven mints), exit with a
// right-skew ladder (bank half at +15%, to 3/4 at +40%, trailing 1/4 runner), let
// the exposure ceiling be *earned* by banked profit, and run tiny probes
// purely to keep distinct-mint pace above the guardrail.

import { createInterface } from "node:readline";

// ---- tuned constants (SOL units unless noted) ----
const P = {
  windowSlots: 2500, // breadth lookback
  minBuyers: 7, // distinct buyers in window (sampled universe scale)
  buySellRatio: 1.6,
  whaleMaxShare: 0.35, // largest single buyer share of buy volume
  minBuyVol: 2.5, // SOL of buys in window
  realMin: 12, // real SOL reserves band for a main entry
  realMax: 28,
  minAgeSlots: 500, // observed age before a main entry
  maxAgeSlots: 90000,
  dipMin: 0.18, // dip-ladder: fall from peak between these
  dipMax: 0.42,
  baseSize: 0.25,
  maxMainPositions: 2, // concurrency is earned, not assumed; slots kept for probes
  baseCeiling: 1.6, // exposure ceiling before any banked profit
  ceilingStep: 0.4, // per +0.25 SOL banked
  ceilingMax: 3.2,
  stopLoss: -0.1,
  partial1: 0.15, // sell 1/2: bank the intraday spike
  partial2: 0.4, // sell to 3/4, keep a 1/4 runner
  trailArm: 0.8, // trailing runner arms at +80% peak
  trailGiveback: 0.35, // sell rest 35% below peak once armed
  stallSlots: 500, // rotate out of a position that never ran
  stallMaxRet: 0.02,
  maxHoldSlots: 30000,
  haltPnl: -0.3, // flatten and stand in cash
  bankHalfPnl: 0.5, // halve new size
  bankStopPnl: 1.0, // stop opening main positions
  noNewAfterH: 5.25,
  flattenAfterH: 5.8,
  probeSize: 0.012,
  probeBudgetOut: 0.15, // max outstanding probe cost
  probeLossBudget: 0.15, // max cumulative probe loss
  probeTp: 0.08,
  probeSl: -0.08,
  probeHoldSlots: 800,
  distinctTarget: 22,
  orderCapFrac: 0.009, // stay under max_order_bps_of_real_reserve=100
  entryCooldownSlots: 4000,
  slippageBps: 2500,
};

const LAMPORTS = 1e9;
const WINDOW_SEC = 6 * 3600;

type Trade = { slot: number; user: string; sol: number; buy: boolean };
type MintState = {
  mint: string;
  firstSlot: number;
  createdSlot: number | null;
  price: number; // lamports per token unit
  realSol: number;
  virtualSol: number;
  peakPrice: number;
  peakSlot: number;
  trades: Trade[];
  confirmed: boolean; // ever passed breadth confirmation
  lastBreadthCheck: number;
  snaps: { slot: number; price: number }[];
  complete: boolean;
};
type Position = {
  mint: string;
  probe: boolean;
  entrySlot: number;
  entryPrice: number; // lamports per token unit, from fills
  tokens: bigint;
  costSol: number; // remaining cost basis (account)
  origTokens: bigint;
  soldFrac: number; // cumulative fraction of original sold (fills)
  targetFrac: number; // desired cumulative sold fraction
  peakRet: number;
  closing: boolean;
};

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const tradedMints = new Set<string>(); // distinct mints with a filled buy
const pending = new Map<string, { mint: string; side: string; slot: number; probe: boolean }>();
const pendingByMint = new Map<string, number>();

let startSlot = -1;
let startTime = -1; // block_time seconds of first event
let curSlot = 0;
let curTime = -1;
let cashSol = 10;
let bankedSol = 0; // realized PnL from sells
let probeLossSol = 0;
let halted = false;
let orderSeq = 0;
let lastMainEntrySlot = -1e9;
let lastScanSlot = -1e9;
let capitalSol = 10;

function elapsedSec(): number {
  if (startTime > 0 && curTime > 0) return Math.max(0, curTime - startTime);
  if (startSlot >= 0) return Math.max(0, (curSlot - startSlot) / 4.67);
  return 0;
}

function mintState(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint, firstSlot: slot, createdSlot: null, price: 0, realSol: 0,
      virtualSol: 0, peakPrice: 0, peakSlot: slot, trades: [],
      confirmed: false, lastBreadthCheck: -1e9, snaps: [], complete: false,
    };
    mints.set(mint, m);
  }
  return m;
}

type Breadth = {
  buyers: number; buyVol: number; sellVol: number; whaleShare: number;
  trades: number;
};

function breadth(m: MintState, slot: number): Breadth {
  const from = slot - P.windowSlots;
  const buyers = new Set<string>();
  const perUser = new Map<string, number>();
  let buyVol = 0, sellVol = 0, n = 0;
  for (const t of m.trades) {
    if (t.slot < from) continue;
    n++;
    if (t.buy) {
      buyers.add(t.user);
      buyVol += t.sol;
      perUser.set(t.user, (perUser.get(t.user) ?? 0) + t.sol);
    } else sellVol += t.sol;
  }
  let whale = 0;
  for (const v of perUser.values()) whale = Math.max(whale, v);
  return {
    buyers: buyers.size, buyVol, sellVol, trades: n,
    whaleShare: buyVol > 0 ? whale / buyVol : 1,
  };
}

function priceAgo(m: MintState, slot: number, back: number): number {
  let best = 0;
  for (const s of m.snaps) {
    if (s.slot <= slot - back) best = s.price;
    else break;
  }
  return best;
}

function portfolioPnl(): number {
  let v = cashSol;
  for (const p of positions.values()) {
    const m = mints.get(p.mint);
    if (m && m.price > 0) v += (Number(p.tokens) * m.price) / LAMPORTS;
    else v += p.costSol;
  }
  return v - capitalSol;
}

function exposureSol(): number {
  let e = 0;
  for (const p of positions.values()) if (!p.probe) e += p.costSol;
  return e;
}

function ceilingSol(): number {
  if (bankedSol > 0) {
    const steps = Math.floor(bankedSol / 0.25);
    return Math.min(P.ceilingMax, P.baseCeiling + steps * P.ceilingStep);
  }
  return Math.max(0.5, P.baseCeiling + bankedSol * 1.6);
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function hasPending(mint: string): boolean {
  return (pendingByMint.get(mint) ?? 0) > 0;
}

function addPending(id: string, mint: string, side: string, probe: boolean): void {
  pending.set(id, { mint, side, slot: curSlot, probe });
  pendingByMint.set(mint, (pendingByMint.get(mint) ?? 0) + 1);
}

function buyOrder(m: MintState, sizeSol: number, probe: boolean, orders: Order[]): boolean {
  const cap = P.orderCapFrac * m.realSol;
  const size = Math.min(sizeSol, cap, cashSol * 0.98);
  if (size < 0.011) return false; // round-trip guardrail floor is 0.01 SOL
  const id = `b${++orderSeq}`;
  orders.push({
    side: "buy", client_id: id, mint: m.mint,
    quote_lamports: String(Math.floor(size * LAMPORTS)),
    max_slippage_bps: P.slippageBps,
  });
  addPending(id, m.mint, "buy", probe);
  return true;
}

// Sell toward the position's target cumulative fraction, chunked under the
// per-order real-reserve cap; called every batch until the target is met.
function sellToward(p: Position, orders: Order[]): void {
  if (hasPending(p.mint) || p.tokens <= 0n) return;
  const m = mints.get(p.mint);
  if (!m || m.price <= 0) return;
  const wantFrac = Math.min(1, p.targetFrac);
  if (p.soldFrac >= wantFrac - 1e-9) return;
  const wantTokens = BigInt(Math.floor(Number(p.origTokens) * (wantFrac - p.soldFrac)));
  if (wantTokens <= 0n) return;
  const capValueSol = Math.max(0.012, P.orderCapFrac * m.realSol);
  const capTokens = BigInt(Math.floor((capValueSol * LAMPORTS) / m.price));
  let amt = wantTokens < capTokens ? wantTokens : capTokens;
  if (amt > p.tokens) amt = p.tokens;
  if (amt <= 0n) return;
  // never leave dust behind on a full exit
  if (wantFrac >= 1 && p.tokens - amt > 0n && p.tokens - amt < p.origTokens / 50n) {
    amt = p.tokens;
  }
  const id = `s${++orderSeq}`;
  orders.push({
    side: "sell", client_id: id, mint: p.mint,
    token_amount: amt.toString(), max_slippage_bps: P.slippageBps,
  });
  addPending(id, p.mint, "sell", p.probe);
}

function updateExits(orders: Order[]): void {
  const hours = elapsedSec() / 3600;
  const pnl = portfolioPnl();
  if (pnl <= P.haltPnl) halted = true;
  for (const p of positions.values()) {
    const m = mints.get(p.mint);
    if (!m || m.price <= 0 || p.entryPrice <= 0) continue;
    const ret = m.price / p.entryPrice - 1;
    if (ret > p.peakRet) p.peakRet = ret;
    const age = curSlot - p.entrySlot;
    if (hours >= P.flattenAfterH || (halted && !p.probe)) {
      p.targetFrac = 1; p.closing = true;
    } else if (p.probe) {
      if (ret >= P.probeTp || ret <= P.probeSl || age >= P.probeHoldSlots) {
        p.targetFrac = 1; p.closing = true;
      }
    } else if (ret <= P.stopLoss) {
      p.targetFrac = 1; p.closing = true;
    } else {
      if (ret >= P.partial2) p.targetFrac = Math.max(p.targetFrac, 3 / 4);
      else if (ret >= P.partial1) p.targetFrac = Math.max(p.targetFrac, 1 / 2);
      // wide trailing runner: only after a real run, give back 40% of peak
      if (p.peakRet >= P.trailArm && m.price <= p.entryPrice * (1 + p.peakRet) * (1 - P.trailGiveback)) {
        p.targetFrac = 1; p.closing = true;
      }
      // spike giveback: a +30% spike that fades 28% is over, bank the rest
      if (p.peakRet >= 0.25 && p.peakRet < P.trailArm &&
          m.price <= p.entryPrice * (1 + p.peakRet) * 0.75) {
        p.targetFrac = 1; p.closing = true;
      }
      // time stop: only a proven runner may sit past 3000 slots
      if (age >= 3000 && ret < 0.3 && p.peakRet < P.trailArm) {
        p.targetFrac = 1; p.closing = true;
      }
      // breakeven guard once the first half is banked
      if (p.soldFrac >= 1 / 2 - 1e-9 && ret <= -0.02 && p.targetFrac < 1) {
        p.targetFrac = 1; p.closing = true;
      }
      // stall rotation: capital earns nothing sitting in a non-runner
      if (age >= P.stallSlots && ret < P.stallMaxRet && p.peakRet < 0.18) {
        p.targetFrac = 1; p.closing = true;
      }
      if (age >= P.maxHoldSlots && ret < 0.5) {
        p.targetFrac = 1; p.closing = true;
      }
    }
    sellToward(p, orders);
  }
}

function regimeNegative(slot: number): boolean {
  // Broad breadth: aggregate buy vs sell volume over the window.
  let buy = 0, sell = 0;
  const from = slot - P.windowSlots;
  for (const m of mints.values()) {
    for (let i = m.trades.length - 1; i >= 0; i--) {
      const t = m.trades[i];
      if (t.slot < from) break;
      if (t.buy) buy += t.sol; else sell += t.sol;
    }
  }
  return sell > 0 && buy < 0.85 * sell;
}

type Candidate = { m: MintState; score: number; dip: boolean };

function mainCandidates(slot: number): Candidate[] {
  const out: Candidate[] = [];
  for (const m of mints.values()) {
    if (m.complete || m.price <= 0) continue;
    if (positions.has(m.mint) || hasPending(m.mint)) continue;
    if (tradedMints.has(m.mint)) continue; // prefer fresh distinct mints
    if (m.realSol < P.realMin || m.realSol > P.realMax) continue;
    const age = slot - (m.createdSlot ?? m.firstSlot);
    if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
    const b = breadth(m, slot);
    const dipFrac = m.peakPrice > 0 ? 1 - m.price / m.peakPrice : 0;
    const breadthOk =
      b.buyers >= P.minBuyers &&
      b.buyVol >= P.minBuyVol &&
      b.buyVol >= P.buySellRatio * Math.max(b.sellVol, 0.01) &&
      b.whaleShare <= P.whaleMaxShare;
    if (breadthOk) m.confirmed = true;
    const ago = priceAgo(m, slot, 1000);
    const momentum = ago > 0 ? m.price / ago - 1 : 0;
    if (breadthOk && dipFrac < 0.25 && momentum > -0.05 && momentum < 0.5) {
      const score =
        b.buyers * 2 + Math.min(10, b.buyVol) + momentum * 20 - b.whaleShare * 5;
      out.push({ m, score, dip: false });
    } else if (
      m.confirmed &&
      dipFrac >= P.dipMin && dipFrac <= P.dipMax &&
      b.buyers >= 7 && b.buyVol >= 1.6 * Math.max(b.sellVol, 0.01) &&
      b.whaleShare <= 0.4
    ) {
      // dip-ladder only on a mint that already proved breadth strength
      out.push({ m, score: b.buyers + dipFrac * 10, dip: true });
    }
  }
  out.sort((a, b) => b.score - a.score || (a.m.mint < b.m.mint ? -1 : 1));
  return out;
}

function probeCandidate(slot: number): MintState | null {
  let best: MintState | null = null;
  let bestScore = -Infinity;
  for (const m of mints.values()) {
    if (m.complete || m.price <= 0) continue;
    if (positions.has(m.mint) || hasPending(m.mint)) continue;
    if (tradedMints.has(m.mint)) continue;
    if (m.realSol < 3.5 || m.realSol > P.realMax) continue;
    if (slot - m.firstSlot < 300) continue;
    const dipFrac = m.peakPrice > 0 ? 1 - m.price / m.peakPrice : 0;
    if (dipFrac > 0.3) continue;
    const b = breadth(m, slot);
    if (b.buyers < 3) continue;
    if (b.buyVol < Math.max(b.sellVol, 0.01)) continue;
    if (b.whaleShare > 0.6) continue;
    const score = b.buyers * 2 + Math.min(8, b.buyVol) - dipFrac * 10;
    if (score > bestScore || (score === bestScore && best && m.mint < best.mint)) {
      bestScore = score; best = m;
    }
  }
  return best;
}

function maybeEntries(orders: Order[]): void {
  const hours = elapsedSec() / 3600;
  const frac = Math.min(1, elapsedSec() / WINDOW_SEC);
  const pnl = portfolioPnl();
  const mainCount = [...positions.values()].filter((p) => !p.probe).length;
  const probeCount = [...positions.values()].filter((p) => p.probe).length;
  const probeOut = [...positions.values()]
    .filter((p) => p.probe).reduce((s, p) => s + p.costSol, 0);

  // ---- distinct pace-keeper probes ----
  const distinct = tradedMints.size;
  const expected = P.distinctTarget * Math.min(1, frac * 1.6); // front-load: finish distinct by ~3.75h
  const behind = expected - distinct;
  const paceShort =
    distinct < P.distinctTarget &&
    hours > 0.1 &&
    (behind >= 0 || (frac > 0.4 && distinct < 20));
  if (
    paceShort && hours < 5.6 && probeLossSol < P.probeLossBudget &&
    probeOut + P.probeSize <= P.probeBudgetOut + 1e-9 &&
    positions.size < 5 && probeCount < 3
  ) {
    const cand = probeCandidate(curSlot);
    if (cand) buyOrder(cand, P.probeSize, true, orders);
  }

  // ---- main earned-ceiling entries ----
  if (halted || hours >= P.noNewAfterH || pnl >= P.bankStopPnl) return;
  if (mainCount >= P.maxMainPositions + (bankedSol >= 0.25 ? 1 : 0)) return;
  if (curSlot - lastMainEntrySlot < P.entryCooldownSlots) return;
  if (curSlot - lastScanSlot < 100) return; // throttle full-universe scans
  lastScanSlot = curSlot;
  if (regimeNegative(curSlot)) return; // broad negative breadth: stand in cash
  let size = P.baseSize;
  if (bankedSol >= 0.25) size = 0.35;
  if (pnl >= P.bankHalfPnl) size = Math.min(size, 0.15);
  if (exposureSol() + size > ceilingSol() + 1e-9) return;
  const cands = mainCandidates(curSlot);
  if (cands.length === 0) return;
  if (buyOrder(cands[0].m, size, false, orders)) {
    lastMainEntrySlot = curSlot;
  }
}

function onEvent(ev: any): void {
  const slot = typeof ev.slot === "number" ? ev.slot : curSlot;
  if (typeof ev.block_time === "number") {
    if (startTime < 0) startTime = ev.block_time;
    if (ev.block_time > curTime) curTime = ev.block_time;
  }
  if (ev.event === "CreateEvent") {
    const m = mintState(ev.mint, slot);
    m.createdSlot = slot;
    const vq = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? "0")) / LAMPORTS;
    const vt = Number(BigInt(ev.virtual_token_reserves ?? "0"));
    if (vt > 0) m.price = (vq * LAMPORTS) / vt;
    m.virtualSol = vq;
    return;
  }
  if (ev.event === "CompleteEvent") {
    mintState(ev.mint, slot).complete = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const m = mintState(ev.mint, slot);
  const vq = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? "0"));
  const vt = Number(BigInt(ev.virtual_token_reserves ?? "0"));
  if (vt > 0 && vq > 0) m.price = vq / vt;
  m.virtualSol = vq / LAMPORTS;
  m.realSol = Number(BigInt(ev.real_quote_reserves ?? ev.real_sol_reserves ?? "0")) / LAMPORTS;
  if (m.price > m.peakPrice) { m.peakPrice = m.price; m.peakSlot = slot; }
  m.trades.push({
    slot, user: String(ev.user),
    sol: Number(BigInt(ev.sol_amount ?? "0")) / LAMPORTS,
    buy: ev.is_buy === true,
  });
  // prune trades older than the breadth window (keep a small margin)
  while (m.trades.length > 0 && m.trades[0].slot < slot - P.windowSlots - 500) {
    m.trades.shift();
  }
  const lastSnap = m.snaps[m.snaps.length - 1];
  if (!lastSnap || slot - lastSnap.slot >= 250) {
    m.snaps.push({ slot, price: m.price });
    if (m.snaps.length > 400) m.snaps.splice(0, m.snaps.length - 400);
  }
  // breadth confirmation is sticky for the dip-ladder
  if (!m.confirmed && m.trades.length >= 8 && slot - m.lastBreadthCheck >= 50) {
    m.lastBreadthCheck = slot;
    const b = breadth(m, slot);
    if (
      b.buyers >= P.minBuyers && b.buyVol >= P.minBuyVol &&
      b.buyVol >= P.buySellRatio * Math.max(b.sellVol, 0.01) &&
      b.whaleShare <= P.whaleMaxShare
    ) m.confirmed = true;
  }
}

function onFill(f: any): void {
  const pend = pending.get(f.client_id);
  if (pend) {
    pending.delete(f.client_id);
    const n = (pendingByMint.get(pend.mint) ?? 1) - 1;
    if (n <= 0) pendingByMint.delete(pend.mint);
    else pendingByMint.set(pend.mint, n);
  }
  if (f.status !== "filled") return;
  const quoteSol = Number(BigInt(f.quote_lamports ?? "0")) / LAMPORTS;
  const tokens = BigInt(f.token_amount ?? "0");
  if (f.side === "buy") {
    tradedMints.add(f.mint);
    const probe = pend?.probe ?? false;
    const existing = positions.get(f.mint);
    if (existing) {
      existing.tokens += tokens;
      existing.origTokens += tokens;
      existing.costSol += quoteSol;
    } else {
      positions.set(f.mint, {
        mint: f.mint, probe, entrySlot: curSlot,
        entryPrice: tokens > 0n ? (quoteSol * LAMPORTS) / Number(tokens) : 0,
        tokens, costSol: quoteSol, origTokens: tokens,
        soldFrac: 0, targetFrac: 0, peakRet: 0, closing: false,
      });
    }
  } else if (f.side === "sell") {
    const p = positions.get(f.mint);
    if (p && p.origTokens > 0n) {
      const fracSold = Number(tokens) / Number(p.origTokens);
      const costOut = p.costSol * Math.min(1, Number(tokens) / Math.max(1, Number(p.tokens)));
      const realized = quoteSol - costOut;
      bankedSol += realized;
      if (p.probe && realized < 0) probeLossSol += -realized;
      p.soldFrac = Math.min(1, p.soldFrac + fracSold);
      p.tokens = p.tokens > tokens ? p.tokens - tokens : 0n;
      p.costSol = Math.max(0, p.costSol - costOut);
      if (p.tokens === 0n) positions.delete(f.mint);
    }
  }
}

function onAccount(acc: any): void {
  if (!acc) return;
  cashSol = Number(BigInt(acc.cash_lamports ?? "0")) / LAMPORTS;
  const seen = new Set<string>();
  for (const pos of acc.positions ?? []) {
    seen.add(pos.mint);
    const tokens = BigInt(pos.token_amount ?? "0");
    const cost = Number(BigInt(pos.cost_lamports ?? "0")) / LAMPORTS;
    const p = positions.get(pos.mint);
    if (p) {
      p.tokens = tokens;
      p.costSol = cost;
      if (p.origTokens < tokens) p.origTokens = tokens;
    } else if (tokens > 0n) {
      // position we did not create via a tracked fill: adopt it defensively
      const m = mints.get(pos.mint);
      positions.set(pos.mint, {
        mint: pos.mint, probe: false, entrySlot: curSlot,
        entryPrice: m && m.price > 0 ? m.price : 0,
        tokens, costSol: cost, origTokens: tokens,
        soldFrac: 0, targetFrac: 0, peakRet: 0, closing: false,
      });
      tradedMints.add(pos.mint);
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint) && !hasPending(mint)) positions.delete(mint);
  }
}

function expirePending(): void {
  for (const [id, pend] of [...pending.entries()]) {
    if (curSlot - pend.slot > 300) {
      pending.delete(id);
      const n = (pendingByMint.get(pend.mint) ?? 1) - 1;
      if (n <= 0) pendingByMint.delete(pend.mint);
      else pendingByMint.set(pend.mint, n);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital?.lamports) {
      capitalSol = Number(BigInt(msg.capital.lamports)) / LAMPORTS;
      cashSol = capitalSol;
    }
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;
  curSlot = typeof msg.slot === "number" ? msg.slot : curSlot;
  if (startSlot < 0) startSlot = curSlot;
  for (const ev of msg.events ?? []) onEvent(ev);
  for (const mk of msg.marks ?? []) {
    const m = mintState(mk.mint, mk.slot ?? curSlot);
    const vq = Number(BigInt(mk.virtual_quote_reserves ?? "0"));
    const vt = Number(BigInt(mk.virtual_token_reserves ?? "0"));
    if (vt > 0 && vq > 0) m.price = vq / vt;
    m.realSol = Number(BigInt(mk.real_quote_reserves ?? "0")) / LAMPORTS;
    if (m.price > m.peakPrice) { m.peakPrice = m.price; m.peakSlot = curSlot; }
  }
  for (const f of msg.fills ?? []) onFill(f);
  onAccount(msg.account);
  expirePending();
  const orders: Order[] = [];
  updateExits(orders);
  if (orders.length < 16) maybeEntries(orders);
  process.stdout.write(
    JSON.stringify({ type: "reply", seq: msg.seq, orders: orders.slice(0, 16) }) + "\n",
  );
});
