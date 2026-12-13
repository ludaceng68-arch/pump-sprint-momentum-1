// Pump.fun paper sprint bot, entry 1 (agent-fun/replay/v2): conservative sizing.
// NDJSON stdin (hello, batch per slot, done); one reply per batch echoing seq,
// orders buy{quote_lamports} / sell{token_amount} + max_slippage_bps. Fills land
// after latency_slots vs post-trade reserves; buys capped per mint by
// caps.max_order_bps_of_real_reserve of decision-time real SOL reserve; curve +
// tx fees apply, some orders fail. u64 amounts are strings; money BigInt,
// signals float. Deterministic, no network. Strategy: memecoin momentum + hard
// risk control — coins mostly die, PnL is a few fast runners, bar is net > 0
// after fees, so trade rarely, small, only into proven strength (see README).
const SOL = 1_000_000_000n, LPS = 1e9;
const P = { sizeBps: 400, maxPos: 3, minReal: 8, maxReal: 60, look: 375, minMom: 0.35, maxVsCreate: 3, minBuys: 8, minShare: 0.65, minVol: 2, minAge: 150, maxAge: 6750, stop: -0.22, trailArm: 0.40, trailDrop: 0.25, trailDropTp: 0.30, partialTp: 0.70, tp: 1.60, maxSpike: 0.60, spikeSlots: 75, sustained: 1.15, fadeDrop: 0.15, fadeHold: 750, timeStop: 4500, timeStopGain: 0.10, maxHold: 9000, pauseDd: 0.06, breakerDd: 0.08, buySlip: 800, sellSlip: 1200, minSpend: SOL / 20n, reserveFrac: 0.04, capFrac: 0.8 };
let capital = 10n * SOL, maxOpen = 4, maxOrderBps = 1000, maxOrders = 8, orderSeq = 0, pendingBuys = 0, lastSeq = -Infinity;
const mints = new Map(), pending = new Map(), pendingMint = new Set();
// Bad harness numerics degrade to 0 instead of poisoning signals with NaN.
const num = (v: any): number => { const n = typeof v === 'number' || (typeof v === 'string' && v !== '') ? Number(v) : NaN; return Number.isFinite(n) ? n : 0; };
const big = (v: any): bigint => { try { if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v); if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v)); } catch {} return 0n; };
const priceOf = (vq: any, vt: any): number => { const t = num(vt), p = t > 0 ? num(vq) / t : 0; return Number.isFinite(p) && p > 0 ? p : 0; };
function mintState(mint: string, slot: number, price: number): any { let m = mints.get(mint); if (!m) { m = { createSlot: slot, createPrice: price, price, realSol: 0, hist: [], head: 0, completed: false, traded: false, tpDone: false, peak: price, entrySlot: -1, lastSlot: slot }; mints.set(mint, m); } return m; }
function firstAfter(m: any, slot: number): number { let lo = m.head, hi = m.hist.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (m.hist[mid].slot <= slot) lo = mid + 1; else hi = mid; } return lo; } // first live hist index, slot-ordered
function refPriceAt(m: any, slot: number): number { const i = firstAfter(m, slot); return i > m.head ? m.hist[i - 1].price : i < m.hist.length ? m.hist[i].price : 0; }
function windowStats(m: any, slot: number): any { const from = slot - P.look; let buySol = 0, sellSol = 0, buys = 0; for (let i = firstAfter(m, from); i < m.hist.length; i++) { const h = m.hist[i]; buySol += h.buySol; sellSol += h.sellSol; buys += h.buys; } return { buySol, sellSol, buys, refPrice: refPriceAt(m, from) }; }
function pushHist(m: any, h: any, slot: number): void { m.hist.push(h); const cutoff = slot - P.look * 2; while (m.hist.length - m.head > 2 && m.hist[m.head].slot < cutoff) m.head++; if (m.head >= 1024) { m.hist.splice(0, m.head); m.head = 0; } } // keep ~2 lookbacks, O(1) head advance
function register(orders: any[], o: any): void { orders.push(o); pending.set(o.client_id, { mint: o.mint, side: o.side }); pendingMint.add(o.mint); if (o.side === 'buy') pendingBuys++; }
function decide(batch: any): any[] {
  const slot = num(batch.slot), account = batch.account ?? { cash_lamports: '0', positions: [] }, cash = big(account.cash_lamports);
  const positions = Array.isArray(account.positions) ? account.positions : [], held = new Map(), touched = new Map();
  for (const p of positions) if (p && typeof p.mint === 'string') held.set(p.mint, p);
  for (const ev of Array.isArray(batch.events) ? batch.events : []) {
    if (!ev || typeof ev.mint !== 'string') continue;
    if (ev.event === 'CreateEvent') { const pr = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves), m = mintState(ev.mint, slot, pr); m.createSlot = slot; if (pr > 0) { m.createPrice = pr; m.price = pr; } m.lastSlot = slot; }
    else if (ev.event === 'TradeEvent') {
      const pr = priceOf(ev.virtual_quote_reserves, ev.virtual_token_reserves), m = mintState(ev.mint, slot, pr);
      if (pr > 0) m.price = pr; m.realSol = num(ev.real_quote_reserves) / LPS; m.lastSlot = slot;
      let t = touched.get(ev.mint); if (!t) { t = { buySol: 0, sellSol: 0, buys: 0 }; touched.set(ev.mint, t); }
      const q = num(ev.quote_amount ?? ev.sol_amount) / LPS; if (ev.is_buy) { t.buySol += q; t.buys += 1; } else t.sellSol += q;
    } else if (ev.event === 'CompleteEvent') { const m = mints.get(ev.mint); if (m) m.completed = true; }
  }
  for (const [mint, t] of touched) { const m = mints.get(mint); pushHist(m, { slot, price: m.price, ...t }, slot); if (held.has(mint) && m.price > m.peak) m.peak = m.price; }
  for (const mark of Array.isArray(batch.marks) ? batch.marks : []) {
    if (!mark || typeof mark.mint !== 'string') continue; const m = mints.get(mark.mint); if (!m) continue;
    const pr = priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves);
    if (pr > 0) { m.price = pr; if (held.has(mark.mint) && pr > m.peak) m.peak = pr; } m.realSol = num(mark.real_quote_reserves) / LPS;
  }
  for (const f of Array.isArray(batch.fills) ? batch.fills : []) {
    if (!f) continue; const p = pending.get(f.client_id);
    if (p) { pending.delete(f.client_id); pendingMint.delete(p.mint); if (p.side === 'buy' && pendingBuys > 0) pendingBuys--; }
    const m = typeof f.mint === 'string' ? mints.get(f.mint) : undefined;
    if (m && f.side === 'buy' && f.status === 'filled' && m.entrySlot < 0) { m.entrySlot = slot; m.peak = Math.max(m.peak, m.price); }
  }
  let equity = Number(cash); // cash + positions at last price, for the brake
  for (const p of positions) { const m = p && typeof p.mint === 'string' ? mints.get(p.mint) : undefined; if (m) equity += m.price * num(p.token_amount); }
  const dd = capital > 0n ? 1 - equity / Number(capital) : 0, orders: any[] = [], room = () => orders.length < maxOrders;
  for (const p of positions) { // exits first
    if (!room()) break; if (!p || typeof p.mint !== 'string') continue;
    const m = mints.get(p.mint); if (!m || pendingMint.has(p.mint)) continue;
    const qty = num(p.token_amount); if (!(qty > 0)) continue;
    const priced = m.price > 0; // no valid mark: gain exits must not fire on a phantom -100%
    const avgCost = num(p.cost_lamports) / qty, gain = priced && avgCost > 0 ? m.price / avgCost - 1 : 0;
    const heldSlots = m.entrySlot >= 0 ? slot - m.entrySlot : 0, drop = m.tpDone ? P.trailDropTp : P.trailDrop;
    const trail = priced && avgCost > 0 && m.peak / avgCost - 1 >= P.trailArm ? m.price <= m.peak * (1 - drop) : false;
    const w = windowStats(m, slot), fade = priced && heldSlots >= P.fadeHold && w.refPrice > 0 && m.price < w.refPrice * (1 - P.fadeDrop) && gain < P.trailArm;
    const exit = dd >= P.breakerDd || m.completed || heldSlots >= P.maxHold || (priced && (gain <= P.stop || gain >= P.tp || trail || fade || (heldSlots >= P.timeStop && gain < P.timeStopGain)));
    if (exit) register(orders, { side: 'sell', client_id: `s${++orderSeq}`, mint: p.mint, token_amount: String(p.token_amount), max_slippage_bps: P.sellSlip });
    else if (!m.tpDone && gain >= P.partialTp) { const half = big(p.token_amount) / 2n; if (half > 0n) { register(orders, { side: 'sell', client_id: `t${++orderSeq}`, mint: p.mint, token_amount: half.toString(), max_slippage_bps: P.sellSlip }); m.tpDone = true; } } // bank half, rest rides wider trail
  }
  if (room() && dd < P.pauseDd && positions.length + pendingBuys < Math.min(P.maxPos, maxOpen)) { // entry: strongest momentum
    let best: any = null;
    for (const mint of touched.keys()) {
      const m = mints.get(mint), age = slot - m.createSlot;
      if (m.completed || m.traded || held.has(mint) || pendingMint.has(mint)) continue;
      if (!(m.price > 0) || age < P.minAge || age > P.maxAge || m.realSol < P.minReal || m.realSol > P.maxReal) continue; // never enter on a missing/zero mark
      if (m.createPrice > 0 && m.price / m.createPrice > P.maxVsCreate) continue;
      const w = windowStats(m, slot), vol = w.buySol + w.sellSol;
      if (!w.refPrice || w.buys < P.minBuys || vol < P.minVol || w.buySol / vol < P.minShare) continue;
      const mom = m.price / w.refPrice - 1, n = m.hist.length, floor = w.refPrice * P.sustained;
      if (mom < P.minMom || n - m.head < 3) continue;
      if (m.hist[n - 1].price < floor || m.hist[n - 2].price < floor || m.hist[n - 3].price < floor) continue;
      const si = firstAfter(m, slot - P.spikeSlots) - 1, spikeRef = si >= m.head ? m.hist[si].price : 0;
      if (spikeRef > 0 && m.price / spikeRef - 1 > P.maxSpike) continue;
      if (!best || mom > best.mom) best = { mint, m, mom };
    }
    if (best && Number.isFinite(best.m.realSol) && best.m.realSol > 0) {
      const reserve = best.m.realSol * LPS; let spend = (capital * BigInt(P.sizeBps)) / 10000n; // 4% capital, <=4% reserve, <=80% cap, <=half cash
      for (const cap of [BigInt(Math.floor(reserve * P.reserveFrac)), BigInt(Math.floor(reserve * (maxOrderBps / 10000) * P.capFrac)), cash / 2n]) if (cap < spend) spend = cap;
      if (spend >= P.minSpend) { register(orders, { side: 'buy', client_id: `b${++orderSeq}`, mint: best.mint, quote_lamports: spend.toString(), max_slippage_bps: P.buySlip }); best.m.traded = true; best.m.entrySlot = slot; best.m.peak = best.m.price; }
    }
  }
  if (mints.size > 4000) for (const [mint, m] of mints) { if (!held.has(mint) && slot - m.lastSlot > 20000) mints.delete(mint); if (mints.size <= 3000) break; } // bound memory
  return orders;
}
const posInt = (v: any, fb: number): number => { const n = Math.trunc(num(v)); return n > 0 ? n : fb; }; // caps stay positive
function handle(msg: any): void {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') { const cap = big(msg.capital?.lamports); if (cap > 0n) capital = cap; maxOpen = posInt(msg.caps?.max_open_positions, maxOpen); maxOrderBps = posInt(msg.caps?.max_order_bps_of_real_reserve, maxOrderBps); maxOrders = posInt(msg.caps?.max_orders_per_batch, maxOrders); }
  else if (msg.type === 'batch') { // duplicate/out-of-order: reply, never re-decide
    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : null; let orders: any[] = [];
    if (seq === null || seq > lastSeq) { if (seq !== null) lastSeq = seq; try { orders = decide(msg); } catch { orders = []; } }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') process.exit(0);
}
let buf = ''; process.stdin.setEncoding('utf8'); // offset line splitting: each stdin byte copied once
process.stdin.on('data', (chunk: string) => { buf += chunk; let start = 0, i: number; while ((i = buf.indexOf('\n', start)) >= 0) { const line = buf.slice(start, i); start = i + 1; if (!line.trim()) continue; let msg: any; try { msg = JSON.parse(line); } catch { continue; } handle(msg); } buf = start > 0 ? buf.slice(start) : buf; });
process.stdin.on('end', () => process.exit(0));
