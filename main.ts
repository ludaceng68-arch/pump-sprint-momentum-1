// Pump.fun paper sprint bot, entry 1 (agent-fun/replay/v2): conservative sizing.
// Protocol: NDJSON on stdin (hello once, batch per slot, done last); exactly
// one reply per batch on stdout echoing seq, orders buy{quote_lamports} /
// sell{token_amount} with max_slippage_bps. Orders fill after latency_slots
// against post-trade curve reserves; buys capped per mint by
// caps.max_order_bps_of_real_reserve of decision-time real SOL reserve;
// curve + tx fees apply and some orders fail. u64 amounts are decimal
// strings; money is BigInt, signals float. Deterministic, no network.
//
// Strategy: memecoin momentum + hard risk control. Coins mostly die; PnL is
// in a few fast runners and the bar is net PnL > 0 after fees, so trade
// rarely, small, only into proven strength. Entry needs all of: real SOL
// reserve in [8,60]; price +35% vs ~150s ago but <3x create price; >=8 buys,
// >=65% buy share, >=2 SOL volume in window; age 1-45 min; last 3 batch
// prices held +15% vs lookback (sustained, not one spike); no >+60% vertical
// in last ~30s (latency fill would land above signal). Size 4% of capital,
// <=4% of mint reserve, <=80% of harness cap; max 3 positions, 1 buy/batch,
// strongest momentum first. Exits: sell half at +70% once, remainder rides
// 30% trail; full exit on -22% stop, 25% trail after +40%, +160% TP,
// momentum fade after ~5 min, 30 min time stop if <+10%, hard exit 60 min.
// Brake: no buys at -6% equity, sell all at -8%. One entry per mint, ever.
// Robustness: harness numerics validated (bad values degrade to 0, never
// throw inside decide); binary-search history windows; head-offset pruning.

const SOL = 1_000_000_000n, LAMPORTS_PER_SOL = 1e9;
const P = {
  sizeBpsOfCapital: 400, maxPositions: 3, minRealSol: 8, maxRealSol: 60,
  lookbackSlots: 375, minMomentum: 0.35, maxVsCreate: 3.0, minBuys: 8,
  minBuyShare: 0.65, minVolumeSol: 2, minAgeSlots: 150, maxAgeSlots: 6750,
  stopLoss: -0.22, trailArm: 0.40, trailDrop: 0.25, trailDropAfterTp: 0.30,
  partialTp: 0.70, takeProfit: 1.60, maxSpike75: 0.60, spikeSlots: 75,
  sustainedGain: 1.15, fadeDrop: 0.15, fadeMinHoldSlots: 750,
  timeStopSlots: 4500, timeStopMinGain: 0.10, maxHoldSlots: 9000,
  buyPauseDd: 0.06, breakerDd: 0.08, buySlippageBps: 800, sellSlippageBps: 1200,
  minSpendLamports: SOL / 20n, reserveFrac: 0.04, orderCapFrac: 0.8,
};
interface Hist { slot: number; price: number; buySol: number; sellSol: number; buys: number }
interface Mint {
  createSlot: number; createPrice: number; price: number; realSol: number;
  hist: Hist[]; histHead: number; completed: boolean; traded: boolean;
  tpDone: boolean; peakPrice: number; entrySlot: number; lastSlot: number;
}
let capital = 10n * SOL, maxOpen = 4, maxOrderBps = 1000, maxOrdersPerBatch = 8;
let orderSeq = 0, pendingBuys = 0, lastDecidedSeq = -Infinity;
const mints = new Map<string, Mint>();
const pending = new Map<string, { mint: string; side: string }>();
const pendingMint = new Set<string>();

function mintState(mint: string, slot: number, price: number): Mint {
  let m = mints.get(mint);
  if (!m) {
    m = { createSlot: slot, createPrice: price, price, realSol: 0, hist: [], histHead: 0,
      completed: false, traded: false, tpDone: false, peakPrice: price, entrySlot: -1, lastSlot: slot };
    mints.set(mint, m);
  }
  return m;
}
// Bad harness numerics degrade to 0 instead of poisoning signals with NaN.
const num = (v: unknown): number => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string' && v !== '') { const n = Number(v); return Number.isFinite(n) ? n : 0; }
  return 0;
};
const big = (v: unknown): bigint => {
  try {
    if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
    if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  } catch { /* fall through */ }
  return 0n;
};
const priceOf = (vq: unknown, vt: unknown): number => {
  const t = num(vt); if (!(t > 0)) return 0;
  const p = num(vq) / t;
  return Number.isFinite(p) && p > 0 ? p : 0;
};
// First live history index with slot > `slot` (hist is slot-ordered).
function firstAfter(m: Mint, slot: number): number {
  let lo = m.histHead, hi = m.hist.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (m.hist[mid].slot <= slot) lo = mid + 1; else hi = mid; }
  return lo;
}
function refPriceAt(m: Mint, slot: number): number {
  const i = firstAfter(m, slot);
  if (i > m.histHead) return m.hist[i - 1].price;
  return i < m.hist.length ? m.hist[i].price : 0;
}
function windowStats(m: Mint, slot: number) {
  const from = slot - P.lookbackSlots;
  let buySol = 0, sellSol = 0, buys = 0;
  for (let i = firstAfter(m, from); i < m.hist.length; i++) {
    const h = m.hist[i]; buySol += h.buySol; sellSol += h.sellSol; buys += h.buys;
  }
  return { buySol, sellSol, buys, refPrice: refPriceAt(m, from) };
}
function pushHist(m: Mint, h: Hist, slot: number): void {
  m.hist.push(h);
  const cutoff = slot - P.lookbackSlots * 2; // keep ~2 lookbacks, O(1) head advance
  while (m.hist.length - m.histHead > 2 && m.hist[m.histHead].slot < cutoff) m.histHead++;
  if (m.histHead >= 1024) { m.hist.splice(0, m.histHead); m.histHead = 0; }
}
function registerOrder(orders: any[], order: any): void {
  orders.push(order);
  pending.set(order.client_id, { mint: order.mint, side: order.side });
  pendingMint.add(order.mint);
  if (order.side === 'buy') pendingBuys++;
}

function decide(batch: any): any[] {
  const slot: number = num(batch.slot);
  const account = batch.account ?? { cash_lamports: '0', positions: [] };
  const cash = big(account.cash_lamports);
  const positions: any[] = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map<string, any>();
  for (const p of positions) if (p && typeof p.mint === 'string') held.set(p.mint, p);

  const touched = new Map<string, { buySol: number; sellSol: number; buys: number }>();
  for (const ev of Array.isArray(batch.events) ? batch.events : []) {
    if (!ev || typeof ev.mint !== 'string') continue;
    if (ev.event === 'CreateEvent') {
      const pr = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      const m = mintState(ev.mint, slot, pr);
      m.createSlot = slot; if (pr > 0) { m.createPrice = pr; m.price = pr; }
      m.lastSlot = slot;
    } else if (ev.event === 'TradeEvent') {
      const pr = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves);
      const m = mintState(ev.mint, slot, pr);
      if (pr > 0) m.price = pr;
      m.realSol = num(ev.real_quote_reserves) / LAMPORTS_PER_SOL;
      m.lastSlot = slot;
      let t = touched.get(ev.mint);
      if (!t) { t = { buySol: 0, sellSol: 0, buys: 0 }; touched.set(ev.mint, t); }
      const q = num(ev.quote_amount ?? ev.sol_amount) / LAMPORTS_PER_SOL;
      if (ev.is_buy) { t.buySol += q; t.buys += 1; } else { t.sellSol += q; }
    } else if (ev.event === 'CompleteEvent') {
      const m = mints.get(ev.mint); if (m) m.completed = true;
    }
  }
  for (const [mint, t] of touched) {
    const m = mints.get(mint)!;
    pushHist(m, { slot, price: m.price, buySol: t.buySol, sellSol: t.sellSol, buys: t.buys }, slot);
    if (held.has(mint) && m.price > m.peakPrice) m.peakPrice = m.price;
  }
  for (const mark of Array.isArray(batch.marks) ? batch.marks : []) {
    if (!mark || typeof mark.mint !== 'string') continue;
    const m = mints.get(mark.mint); if (!m) continue;
    const pr = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (pr > 0) { m.price = pr; if (held.has(mark.mint) && pr > m.peakPrice) m.peakPrice = pr; }
    m.realSol = num(mark.real_quote_reserves) / LAMPORTS_PER_SOL;
  }
  for (const f of Array.isArray(batch.fills) ? batch.fills : []) {
    if (!f) continue;
    const p = pending.get(f.client_id);
    if (p) {
      pending.delete(f.client_id); pendingMint.delete(p.mint);
      if (p.side === 'buy' && pendingBuys > 0) pendingBuys--;
    }
    const m = typeof f.mint === 'string' ? mints.get(f.mint) : undefined;
    if (m && f.side === 'buy' && f.status === 'filled' && m.entrySlot < 0) {
      m.entrySlot = slot; m.peakPrice = Math.max(m.peakPrice, m.price);
    }
  }

  let equity = Number(cash); // cash + positions at last price, for the brake
  for (const p of positions) {
    const m = p && typeof p.mint === 'string' ? mints.get(p.mint) : undefined;
    if (m) equity += m.price * num(p.token_amount);
  }
  const dd = capital > 0n ? 1 - equity / Number(capital) : 0;
  const orders: any[] = [];
  const room = () => orders.length < maxOrdersPerBatch;

  for (const p of positions) { // exits first
    if (!room()) break;
    if (!p || typeof p.mint !== 'string') continue;
    const m = mints.get(p.mint);
    if (!m || pendingMint.has(p.mint)) continue;
    const qty = num(p.token_amount); if (!(qty > 0)) continue;
    const avgCost = num(p.cost_lamports) / qty;
    const gain = avgCost > 0 ? m.price / avgCost - 1 : 0;
    const heldSlots = m.entrySlot >= 0 ? slot - m.entrySlot : 0;
    const drop = m.tpDone ? P.trailDropAfterTp : P.trailDrop;
    const trail = avgCost > 0 && m.peakPrice / avgCost - 1 >= P.trailArm
      ? m.price <= m.peakPrice * (1 - drop) : false;
    const w = windowStats(m, slot);
    const fade = heldSlots >= P.fadeMinHoldSlots && w.refPrice > 0 &&
      m.price < w.refPrice * (1 - P.fadeDrop) && gain < P.trailArm;
    const exit = dd >= P.breakerDd || m.completed || gain <= P.stopLoss ||
      gain >= P.takeProfit || trail || fade ||
      (heldSlots >= P.timeStopSlots && gain < P.timeStopMinGain) || heldSlots >= P.maxHoldSlots;
    if (exit) {
      registerOrder(orders, { side: 'sell', client_id: `s${++orderSeq}`, mint: p.mint,
        token_amount: String(p.token_amount), max_slippage_bps: P.sellSlippageBps });
    } else if (!m.tpDone && gain >= P.partialTp) {
      const half = big(p.token_amount) / 2n; // bank half, remainder rides wider trail
      if (half > 0n) {
        registerOrder(orders, { side: 'sell', client_id: `t${++orderSeq}`, mint: p.mint,
          token_amount: half.toString(), max_slippage_bps: P.sellSlippageBps });
        m.tpDone = true;
      }
    }
  }

  const openCount = positions.length + pendingBuys; // entries: strongest momentum
  if (room() && dd < P.buyPauseDd && openCount < Math.min(P.maxPositions, maxOpen)) {
    let best: { mint: string; m: Mint; mom: number } | null = null;
    for (const mint of touched.keys()) {
      const m = mints.get(mint)!;
      if (m.completed || m.traded || held.has(mint) || pendingMint.has(mint)) continue;
      const age = slot - m.createSlot;
      if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
      if (m.realSol < P.minRealSol || m.realSol > P.maxRealSol) continue;
      if (m.createPrice > 0 && m.price / m.createPrice > P.maxVsCreate) continue;
      const w = windowStats(m, slot);
      if (!w.refPrice || w.buys < P.minBuys) continue;
      const vol = w.buySol + w.sellSol;
      if (vol < P.minVolumeSol || w.buySol / vol < P.minBuyShare) continue;
      const mom = m.price / w.refPrice - 1;
      if (mom < P.minMomentum) continue;
      const n = m.hist.length;
      if (n - m.histHead < 3) continue;
      const floor = w.refPrice * P.sustainedGain;
      if (m.hist[n - 1].price < floor || m.hist[n - 2].price < floor || m.hist[n - 3].price < floor) continue;
      const spikeIdx = firstAfter(m, slot - P.spikeSlots) - 1;
      const spikeRef = spikeIdx >= m.histHead ? m.hist[spikeIdx].price : 0;
      if (spikeRef > 0 && m.price / spikeRef - 1 > P.maxSpike75) continue;
      if (!best || mom > best.mom) best = { mint, m, mom };
    }
    if (best && Number.isFinite(best.m.realSol) && best.m.realSol > 0) {
      const reserveLamports = best.m.realSol * LAMPORTS_PER_SOL;
      const byCapital = (capital * BigInt(P.sizeBpsOfCapital)) / 10000n;
      const byReserve = BigInt(Math.floor(reserveLamports * P.reserveFrac));
      const byCap = BigInt(Math.floor(reserveLamports * (maxOrderBps / 10000) * P.orderCapFrac));
      let spend = byCapital;
      if (byReserve < spend) spend = byReserve;
      if (byCap < spend) spend = byCap;
      if (spend > cash / 2n) spend = cash / 2n;
      if (spend >= P.minSpendLamports) {
        registerOrder(orders, { side: 'buy', client_id: `b${++orderSeq}`, mint: best.mint,
          quote_lamports: spend.toString(), max_slippage_bps: P.buySlippageBps });
        best.m.traded = true; best.m.entrySlot = slot; best.m.peakPrice = best.m.price;
      }
    }
  }

  if (mints.size > 4000) { // prune dead mints, bound memory on long replays
    for (const [mint, m] of mints) {
      if (!held.has(mint) && slot - m.lastSlot > 20000) mints.delete(mint);
      if (mints.size <= 3000) break;
    }
  }
  return orders;
}

const posInt = (v: unknown, fallback: number): number => { // caps stay positive
  const n = Math.trunc(num(v));
  return n > 0 ? n : fallback;
};
function handle(msg: any): void {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    const cap = big(msg.capital?.lamports);
    if (cap > 0n) capital = cap;
    maxOpen = posInt(msg.caps?.max_open_positions, maxOpen);
    maxOrderBps = posInt(msg.caps?.max_order_bps_of_real_reserve, maxOrderBps);
    maxOrdersPerBatch = posInt(msg.caps?.max_orders_per_batch, maxOrdersPerBatch);
  } else if (msg.type === 'batch') {
    // Duplicated/out-of-order batch still gets its one reply, but is not
    // re-decided (would double-fold trades and could re-fire exits).
    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : null;
    let orders: any[] = [];
    if (seq === null || seq > lastDecidedSeq) {
      if (seq !== null) lastDecidedSeq = seq;
      try { orders = decide(msg); } catch { orders = []; }
    }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    process.exit(0);
  }
}
let buf = ''; // offset line splitting: each stdin byte copied once
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let start = 0, i: number;
  while ((i = buf.indexOf('\n', start)) >= 0) {
    const line = buf.slice(start, i);
    start = i + 1;
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
  buf = start > 0 ? buf.slice(start) : buf;
});
process.stdin.on('end', () => process.exit(0));
