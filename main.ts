// Entry 1 (u-azazex, top 10 paid, bar: net PnL > 0): conservative sizing.
// Pump.fun paper sprint bot (agent-fun/replay/v2, pumpfun-replay/v2).
//
// Protocol: newline-delimited JSON. Harness -> bot on stdin:
//   hello  once: {capital:{lamports}, caps:{max_open_positions,
//          max_order_bps_of_real_reserve, max_orders_per_batch},
//          latency_slots, fees:{protocol_bps_fallback, creator_bps_fallback,
//          base_fee_lamports, priority_fee_lamports, failed_tx_bps}, ...}
//   batch  per slot with universe events: {seq, slot, events[], marks[],
//          fills[], account:{cash_lamports, positions[]}}
//   done   once, last; exit without replying.
// Bot -> harness on stdout: exactly one reply per batch, echoing seq:
//   {type:"reply", seq, orders:[{side:"buy", client_id, mint,
//     quote_lamports, max_slippage_bps} | {side:"sell", client_id, mint,
//     token_amount, max_slippage_bps}]}
// Orders decided at slot s fill at s + latency_slots against post-trade
// bonding-curve reserves; buys are capped per mint per reply at
// caps.max_order_bps_of_real_reserve of decision-time real SOL reserve;
// curve fees ~protocol+creator bps, plus base+priority tx fee per order,
// and a seeded share of orders fail (tx fee paid, nothing traded).
// u64 amounts are decimal strings; money below is BigInt, signals float.
//
// Strategy (original; memecoin momentum + hard risk control):
// Pump.fun coins mostly die; the PnL is in a few fast runners, and the
// reward bar is net PnL > 0 after every fee, so the bot trades rarely,
// small, and only into strength that is already proven by other buyers:
//   Entry (all must hold, evaluated on the batch's last trade per mint):
//     - liquidity: real SOL reserve in [5, 60] SOL (below 5 the curve is
//       too thin to exit; near ~85 it completes and closes on us);
//     - momentum: price up >= +30% vs ~150 s ago (375 slots) but not
//       already > 3x its create price (not chasing the vertical part);
//     - flow: >= 8 buys and >= 65% buy share of quote volume over the
//       same window, >= 2 SOL total volume (real demand, not one wallet);
//     - age: mint created 1-45 min ago (fresh enough to run, old enough
//       that the first sniper dump is visible in the flow numbers).
//   Sizing: 5% of starting capital per position, also <= 4% of the
//     mint's real reserve and <= 80% of the harness order cap; at most
//     4 open positions and 1 new buy per batch, strongest momentum first
//     (relative strength, as in the BTC Ledger bot, at memecoin speed).
//     Two anti-chase guards from the first synthetic run: the price must
//     have held above +15% over the lookback for its last few batches
//     (not one spike trade), and a > +60% vertical in the last ~30 s is
//     refused (the latency fill would land far above the signal price).
//   Exits: sell half at +80% once (bank the runner, let the rest ride
//     a wider 30% trailing stop); sell 100% on a -25% stop from average
//     cost, a 25% trailing stop below peak once up +40%, +160% take
//     profit, a momentum fade (price 15% below its ~150 s-ago level
//     after holding ~5 min: slow bleeds exit before the hard stop),
//     a 30 min time stop if not up +10%, and a hard exit at 60 min
//     (a 6 h replay rewards recycling capital, not marrying a coin).
//   Portfolio brake: no new buys once equity is 6% below starting
//     capital; sell everything at -8% (drawdown breaker, BTC Ledger
//     lesson: protect the > 0 bar first). One entry per mint, ever:
//     re-buying a coin that already stopped us out is how paper sprints
//     bleed fees. Deterministic: no clock, no randomness, no network.

const SOL = 1_000_000_000n;

// --- Parameters (round numbers, set from the market structure above) ---
const P = {
  sizeBpsOfCapital: 400,        // 5% of starting capital per position
  maxPositions: 3,
  minRealSol: 8,                // liquidity floor, SOL of real reserve
  maxRealSol: 60,               // stay away from curve completion
  lookbackSlots: 375,           // ~150 s at 400 ms/slot
  minMomentum: 0.35,            // +30% over the lookback
  maxVsCreate: 3.0,             // not already 3x create price
  minBuys: 8,
  minBuyShare: 0.65,
  minVolumeSol: 2,
  minAgeSlots: 150,             // ~1 min
  maxAgeSlots: 6750,            // ~45 min
  stopLoss: -0.22,
  trailArm: 0.40,
  trailDrop: 0.25,
  trailDropAfterTp: 0.30,       // wider trail for the runner remainder
  partialTp: 0.70,              // sell half at +80%, once
  takeProfit: 1.60,
  maxSpike75: 0.60,             // refuse > +60% in the last 75 slots
  fadeDrop: 0.15,               // momentum-fade exit vs lookback price
  fadeMinHoldSlots: 750,        // ~5 min before the fade exit can fire
  timeStopSlots: 4500,          // ~30 min
  timeStopMinGain: 0.10,
  maxHoldSlots: 9000,           // ~60 min
  buyPauseDd: 0.06,             // equity 6% under start: no new buys
  breakerDd: 0.08,              // equity 8% under start: sell everything
  buySlippageBps: 800,
  sellSlippageBps: 1200,
};

interface Hist { slot: number; price: number; buySol: number; sellSol: number; buys: number }
interface Mint {
  createSlot: number; createPrice: number; price: number; realSol: number;
  hist: Hist[]; completed: boolean; traded: boolean; tpDone: boolean;
  peakPrice: number; entrySlot: number; lastSlot: number;
}

let capital = 10n * SOL;
let maxOpen = 4;
let maxOrderBps = 1000;
let maxOrdersPerBatch = 8;
let orderSeq = 0;
const mints = new Map<string, Mint>();
const pending = new Map<string, { mint: string; side: string }>(); // client_id -> order
const pendingMint = new Set<string>();

function mintState(mint: string, slot: number, price: number): Mint {
  let m = mints.get(mint);
  if (!m) {
    m = { createSlot: slot, createPrice: price, price, realSol: 0, hist: [],
          completed: false, traded: false, tpDone: false, peakPrice: price, entrySlot: -1, lastSlot: slot };
    mints.set(mint, m);
  }
  return m;
}

const num = (v: unknown): number => (typeof v === 'string' ? Number(BigInt(v)) : Number(v ?? 0));
const priceOf = (vq: unknown, vt: unknown): number => {
  const t = num(vt); return t > 0 ? num(vq) / t : 0; // lamports per token unit
};

function windowStats(m: Mint, slot: number) {
  const from = slot - P.lookbackSlots;
  let buySol = 0, sellSol = 0, buys = 0, refPrice = 0;
  for (const h of m.hist) {
    if (h.slot <= from) { refPrice = h.price; continue; }
    buySol += h.buySol; sellSol += h.sellSol; buys += h.buys;
    if (!refPrice) refPrice = h.price;
  }
  return { buySol, sellSol, buys, refPrice };
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  const account = batch.account ?? { cash_lamports: '0', positions: [] };
  const cash = BigInt(account.cash_lamports ?? '0');
  const positions: any[] = account.positions ?? [];
  const held = new Map<string, any>(positions.map((p: any) => [p.mint, p]));

  // --- fold this batch's events into per-mint state (last trade wins) ---
  const touched = new Map<string, { buySol: number; sellSol: number; buys: number }>();
  for (const ev of batch.events ?? []) {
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
      m.realSol = num(ev.real_quote_reserves) / 1e9;
      m.lastSlot = slot;
      const t = touched.get(ev.mint) ?? { buySol: 0, sellSol: 0, buys: 0 };
      const q = num(ev.quote_amount ?? ev.sol_amount) / 1e9;
      if (ev.is_buy) { t.buySol += q; t.buys += 1; } else { t.sellSol += q; }
      touched.set(ev.mint, t);
    } else if (ev.event === 'CompleteEvent') {
      const m = mints.get(ev.mint); if (m) m.completed = true;
    }
  }
  for (const [mint, t] of touched) {
    const m = mints.get(mint)!;
    m.hist.push({ slot, price: m.price, ...t });
    while (m.hist.length > 2 && m.hist[0].slot < slot - P.lookbackSlots * 2) m.hist.shift();
    if (held.has(mint) && m.price > m.peakPrice) m.peakPrice = m.price;
  }
  for (const mark of batch.marks ?? []) {
    const m = mints.get(mark.mint); if (!m) continue;
    const pr = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (pr > 0) { m.price = pr; if (held.has(mark.mint) && pr > m.peakPrice) m.peakPrice = pr; }
    m.realSol = num(mark.real_quote_reserves) / 1e9;
  }
  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) { pending.delete(f.client_id); pendingMint.delete(p.mint); }
    const m = mints.get(f.mint);
    if (m && f.side === 'buy' && f.status === 'filled' && m.entrySlot < 0) {
      m.entrySlot = slot; m.peakPrice = Math.max(m.peakPrice, m.price);
    }
  }

  // --- equity mark (cash + positions at last price) for the brake ---
  let equity = Number(cash);
  for (const p of positions) {
    const m = mints.get(p.mint);
    if (m) equity += m.price * num(p.token_amount);
  }
  const dd = 1 - equity / Number(capital);

  const orders: any[] = [];
  const room = () => orders.length < maxOrdersPerBatch;

  // --- exits first: stops, trailing, take-profit, time, breaker ---
  for (const p of positions) {
    if (!room()) break;
    const m = mints.get(p.mint);
    if (!m || pendingMint.has(p.mint)) continue;
    const qty = num(p.token_amount); if (qty <= 0) continue;
    const avgCost = num(p.cost_lamports) / qty;
    const gain = avgCost > 0 ? m.price / avgCost - 1 : 0;
    const heldSlots = m.entrySlot >= 0 ? slot - m.entrySlot : 0;
    const drop = m.tpDone ? P.trailDropAfterTp : P.trailDrop;
    const trail = avgCost > 0 && m.peakPrice / avgCost - 1 >= P.trailArm
      ? m.price <= m.peakPrice * (1 - drop) : false;
    const w = windowStats(m, slot);
    const fade = heldSlots >= P.fadeMinHoldSlots && w.refPrice > 0 &&
      m.price < w.refPrice * (1 - P.fadeDrop) && gain < P.trailArm;
    const exit =
      dd >= P.breakerDd || m.completed ||
      gain <= P.stopLoss || gain >= P.takeProfit || trail || fade ||
      (heldSlots >= P.timeStopSlots && gain < P.timeStopMinGain) ||
      heldSlots >= P.maxHoldSlots;
    if (exit) {
      const id = `s${++orderSeq}`;
      orders.push({ side: 'sell', client_id: id, mint: p.mint,
                    token_amount: String(p.token_amount), max_slippage_bps: P.sellSlippageBps });
      pending.set(id, { mint: p.mint, side: 'sell' }); pendingMint.add(p.mint);
    } else if (!m.tpDone && gain >= P.partialTp) {
      // Bank half the runner; the remainder rides the wider trail.
      const half = BigInt(p.token_amount) / 2n;
      if (half > 0n) {
        const id = `t${++orderSeq}`;
        orders.push({ side: 'sell', client_id: id, mint: p.mint,
                      token_amount: half.toString(), max_slippage_bps: P.sellSlippageBps });
        pending.set(id, { mint: p.mint, side: 'sell' }); pendingMint.add(p.mint);
        m.tpDone = true;
      }
    }
  }

  // --- entries: strongest qualifying momentum, one new buy per batch ---
  const openCount = positions.length + [...pending.values()].filter((p) => p.side === 'buy').length;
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
      // Sustained, not one spike: last few batch prices all held the gain.
      const recent = m.hist.slice(-3);
      if (recent.length < 3 || recent.some((h) => h.price < w.refPrice * 1.15)) continue;
      // No vertical chase: latency fills land above a blow-off top.
      let spikeRef = 0;
      for (const h of m.hist) { if (h.slot <= slot - 75) spikeRef = h.price; else break; }
      if (spikeRef > 0 && m.price / spikeRef - 1 > P.maxSpike75) continue;
      if (!best || mom > best.mom) best = { mint, m, mom };
    }
    if (best) {
      const byCapital = (capital * BigInt(P.sizeBpsOfCapital)) / 10000n;
      const byReserve = BigInt(Math.floor(best.m.realSol * 1e9 * 0.04));
      const byCap = BigInt(Math.floor(best.m.realSol * 1e9 * (maxOrderBps / 10000) * 0.8));
      let spend = byCapital;
      if (byReserve < spend) spend = byReserve;
      if (byCap < spend) spend = byCap;
      if (spend > cash / 2n) spend = cash / 2n;
      if (spend >= SOL / 20n) { // >= 0.05 SOL, else fees eat the trade
        const id = `b${++orderSeq}`;
        orders.push({ side: 'buy', client_id: id, mint: best.mint,
                      quote_lamports: spend.toString(), max_slippage_bps: P.buySlippageBps });
        pending.set(id, { mint: best.mint, side: 'buy' }); pendingMint.add(best.mint);
        best.m.traded = true; best.m.entrySlot = slot; best.m.peakPrice = best.m.price;
      }
    }
  }

  // --- prune dead mints so a 6 h replay stays in memory bounds ---
  if (mints.size > 4000) {
    for (const [mint, m] of mints) {
      if (!held.has(mint) && slot - m.lastSlot > 20000) mints.delete(mint);
      if (mints.size <= 3000) break;
    }
  }
  return orders;
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  let i: number;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === 'hello') {
      if (msg.capital?.lamports) capital = BigInt(msg.capital.lamports);
      if (msg.caps?.max_open_positions) maxOpen = msg.caps.max_open_positions;
      if (msg.caps?.max_order_bps_of_real_reserve) maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      if (msg.caps?.max_orders_per_batch) maxOrdersPerBatch = msg.caps.max_orders_per_batch;
    } else if (msg.type === 'batch') {
      let orders: any[] = [];
      try { orders = decide(msg); } catch { orders = []; }
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
