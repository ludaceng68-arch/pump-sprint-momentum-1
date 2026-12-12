// Synthetic replay self-test: mock harness for agent-fun/replay/v2.
// Feeds hello/batch/done, fills orders next batch at last price with
// 1.25% curve fee + tx fee, checks reply shape, caps and the ledger.
import { spawn } from 'node:child_process';

const botFile = process.argv[2];
const SOL = 1e9;
const bot = spawn('node', [botFile], { stdio: ['pipe', 'pipe', 'inherit'] });
let outBuf = '', replies = [], errors = [];
bot.stdout.setEncoding('utf8');
bot.stdout.on('data', (c) => {
  outBuf += c; let i;
  while ((i = outBuf.indexOf('\n')) >= 0) {
    const line = outBuf.slice(0, i); outBuf = outBuf.slice(i + 1);
    if (line.trim()) { try { replies.push(JSON.parse(line)); } catch { errors.push('bad json: ' + line); } }
  }
});

const VT = 1e15; // virtual token reserves (units)
function mint(name, realSol, priceFn) {
  return { name, realSol, price: 0.03, priceFn, created: false };
}
const mints = [
  mint('RUNNERmint1111111111111111111111111111111', 12, (b) =>
    b < 20 ? 0.03 : b < 90 ? 0.03 * Math.pow(1.022, b - 20) : 0.03 * Math.pow(1.022, 70) * Math.pow(0.985, b - 90)),
  mint('RUGmint22222222222222222222222222222222222', 9, (b) =>
    b < 30 ? 0.03 : b < 70 ? 0.03 * Math.pow(1.02, b - 30) : 0.03 * Math.pow(1.02, 40) * Math.pow(0.94, b - 70)),
  mint('NOISEmint333333333333333333333333333333333', 20, (b) => 0.03 * (1 + 0.02 * Math.sin(b / 5))),
  mint('THINmint4444444444444444444444444444444444', 1.5, (b) => 0.03 * Math.pow(1.03, Math.max(0, b - 10))),
];

let cash = 10 * SOL;
const positions = new Map(); // mint -> {qty, cost}
let pendingOrders = [], fillsLog = [], maxOpenSeen = 0, totalSpent = 0;

function account() {
  return { cash_lamports: String(Math.floor(cash)),
    positions: [...positions].filter(([, p]) => p.qty > 0)
      .map(([m, p]) => ({ mint: m, token_amount: String(Math.floor(p.qty)), cost_lamports: String(Math.floor(p.cost)) })) };
}
function send(o) { bot.stdin.write(JSON.stringify(o) + '\n'); }
const tick = () => new Promise((r) => setTimeout(r, 2));

send({ type: 'hello', protocol: 'agent-fun/replay/v2', seed: '42',
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded',
              exclude_cashback: true, sample: { hash: 'sha256', modulus: 1, residue: 0 } },
  capital: { lamports: String(10 * SOL) },
  caps: { max_open_positions: 6, max_order_bps_of_real_reserve: 1000, max_orders_per_batch: 8, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000',
          priority_fee_lamports: '100000', failed_tx_bps: 100 } });

const BATCHES = 400, STEP = 25;
for (let b = 0; b < BATCHES; b++) {
  const slot = 100000 + b * STEP;
  // fill pending orders at current prices
  const fills = [];
  for (const o of pendingOrders) {
    const m = mints.find((x) => x.name === o.mint);
    const txFee = 105000;
    if (o.side === 'buy') {
      const spend = Number(o.quote_lamports);
      if (spend > cash) { errors.push(`overspend ${spend} > cash ${cash}`); }
      if (spend > m.realSol * SOL * 0.10 + 1) errors.push(`order cap breached on ${o.mint}`);
      const qty = (spend * 0.9875) / m.price;
      cash -= spend + txFee; totalSpent += spend;
      const p = positions.get(o.mint) ?? { qty: 0, cost: 0 };
      p.qty += qty; p.cost += spend; positions.set(o.mint, p);
      fills.push({ client_id: o.client_id, mint: o.mint, side: 'buy', status: 'filled', reason: null,
        decided_slot: slot - STEP, slot, quote_lamports: String(spend), token_amount: String(Math.floor(qty)),
        fee_lamports: String(Math.floor(spend * 0.0125)), tx_fee_lamports: String(txFee), fee_fallback: false });
    } else {
      const p = positions.get(o.mint); const qty = Math.min(Number(o.token_amount), p?.qty ?? 0);
      const proceeds = qty * m.price * 0.9875;
      cash += proceeds - txFee;
      if (p) { p.cost *= (p.qty - qty) / Math.max(p.qty, 1); p.qty -= qty; }
      fills.push({ client_id: o.client_id, mint: o.mint, side: 'sell', status: 'filled', reason: null,
        decided_slot: slot - STEP, slot, quote_lamports: String(Math.floor(proceeds)), token_amount: String(Math.floor(qty)),
        fee_lamports: String(Math.floor(qty * m.price * 0.0125)), tx_fee_lamports: String(txFee), fee_fallback: false });
    }
    fillsLog.push(`${o.side} ${o.mint.slice(0, 6)} @batch${b}`);
  }
  pendingOrders = [];
  maxOpenSeen = Math.max(maxOpenSeen, [...positions.values()].filter((p) => p.qty > 0).length);

  const events = [], marks = [];
  for (const m of mints) {
    m.price = m.priceFn(b);
    const vq = String(Math.floor(m.price * VT)), vt = String(VT);
    if (!m.created) {
      m.created = true;
      events.push({ event: 'CreateEvent', mint: m.name, slot, virtual_quote_reserves: vq, virtual_token_reserves: vt,
                    real_quote_reserves: String(m.realSol * SOL) });
    }
    for (let k = 0; k < 3; k++) {
      events.push({ event: 'TradeEvent', mint: m.name, slot, is_buy: k < 2,
        quote_amount: String(0.35 * SOL), sol_amount: String(0.35 * SOL),
        virtual_quote_reserves: vq, virtual_token_reserves: vt,
        real_quote_reserves: String(m.realSol * SOL), real_token_reserves: vt });
    }
    if (positions.get(m.name)?.qty > 0)
      marks.push({ mint: m.name, slot, virtual_quote_reserves: vq, virtual_token_reserves: vt,
                   real_quote_reserves: String(m.realSol * SOL), real_token_reserves: vt });
  }
  send({ type: 'batch', seq: b, slot, events, marks, fills, account: account() });
  for (let w = 0; w < 500 && replies.length <= b; w++) await tick();
  const r = replies[replies.length - 1];
  if (!r || r.seq !== b) { errors.push(`missing/wrong reply seq at batch ${b}`); break; }
  if (r.type !== 'reply' || !Array.isArray(r.orders)) errors.push(`bad reply shape batch ${b}`);
  if (r.orders.length > 8) errors.push(`too many orders batch ${b}`);
  for (const o of r.orders) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(o.client_id)) errors.push('bad client_id ' + o.client_id);
    if (o.side === 'buy' && !/^\d+$/.test(o.quote_lamports)) errors.push('bad quote_lamports');
    if (o.side === 'sell' && !/^\d+$/.test(o.token_amount)) errors.push('bad token_amount');
    pendingOrders.push(o);
  }
}
// flatten remaining at last price, 1.25% fee
let finalCash = cash;
for (const [name, p] of positions) {
  if (p.qty > 0) finalCash += p.qty * mints.find((m) => m.name === name).price * 0.9875;
}
send({ type: 'done', seq: BATCHES, reason: 'end_of_data', account: account() });
await new Promise((r) => setTimeout(r, 300));
bot.kill();

console.log('replies:', replies.length, '/', BATCHES);
console.log('fills:', fillsLog.join(' | ') || 'none');
console.log('max open positions:', maxOpenSeen, ' total spent SOL:', (totalSpent / SOL).toFixed(3));
console.log('final equity SOL:', (finalCash / SOL).toFixed(4), ' net PnL SOL:', ((finalCash - 10 * SOL) / SOL).toFixed(4));
console.log('open at end:', [...positions].filter(([, p]) => p.qty > 0).map(([m]) => m.slice(0, 6)).join(',') || 'none');
console.log(errors.length ? 'ERRORS:\n' + errors.join('\n') : 'CHECKS: PASS (shape, seq, caps, no overspend)');
process.exit(errors.length ? 1 : 0);
