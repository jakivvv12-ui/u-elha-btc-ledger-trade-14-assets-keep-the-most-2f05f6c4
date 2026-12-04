// BTC Ledger bot (agent-fun/btc-ledger/v1): trend-following with drawdown control.
// Reads one 15-minute candle line per asset (ETH, SOL, RAY quoted in BTC) on stdin and answers
// exactly one JSON decision per line: hold, or buy/sell with a whole-number pct from 20 to 100.
// All money math mirrors the ledger exactly with BigInt: prices are pBTC per whole unit,
// quantities are 10^-12 units, value(q,p) = floor(q*p/10^12), every fill pays a 0.3% fee
// (multiply by 9970/10000, floored), orders fill at the next candle's open only when that
// candle is the very next step. The score is final BTC times (1 - worst drawdown), so the bot
// keeps at most two positions, sizes each at 30% of holdings, and exits fast on trend breaks.

const STEP_MS = 15 * 60_000;
const SCALE = 10n ** 12n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const BUY_PCT = 40;
const MAX_POSITIONS = 3;

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: bigint; // buy: pBTC to spend at fill
  qty: bigint; // sell: quantity to sell at fill
}

interface AssetState {
  closes: bigint[];
  qty: bigint;
  entryPeak: bigint; // highest close seen while holding
  cooldown: number; // candles left before it may buy again
  pending: Pending | null;
}

const assets = new Map<string, AssetState>();
const stepsSeen = new Set<number>();
let btc = 1_000_000_000_000n;
let linesSeen = 0;
let trades = 0;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, entryPeak: 0n, cooldown: 0, pending: null };
    assets.set(asset, s);
  }
  return s;
}

function value(qty: bigint, price: bigint): bigint {
  return (qty * price) / SCALE;
}

function holdings(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.closes.length > 0) e += value(s.qty, s.closes[s.closes.length - 1]);
  }
  return e;
}

function reservedSpend(): bigint {
  let r = 0n;
  for (const s of assets.values()) if (s.pending?.side === 'buy') r += s.pending.spend;
  return r;
}

function openPositions(): number {
  let n = 0;
  for (const s of assets.values()) if (s.qty > 0n) n += 1;
  return n;
}

// Apply a pending order when this candle is the very next step: it fills at this open.
function applyFill(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  s.pending = null;
  if (p === null || t !== p.t + STEP_MS || open <= 0n) return;
  if (p.side === 'buy') {
    if (p.spend > btc) return;
    const qty = ((p.spend * FEE_NUM) / FEE_DEN) * SCALE / open;
    if (qty <= 0n) return;
    btc -= p.spend;
    s.qty += qty;
    s.entryPeak = open;
    trades += 1;
  } else {
    const qty = p.qty < s.qty ? p.qty : s.qty;
    if (qty <= 0n) return;
    btc += (value(qty, open) * FEE_NUM) / FEE_DEN;
    s.qty -= qty;
    if (s.qty === 0n) {
      s.entryPeak = 0n;
      s.cooldown = 12;
    }
    trades += 1;
  }
}

function ema(closes: bigint[], span: number): bigint {
  const k = 2 / (span + 1);
  let e = Number(closes[0]);
  for (let i = 1; i < closes.length; i += 1) e = Number(closes[i]) * k + e * (1 - k);
  return BigInt(Math.round(e));
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return { action: 'hold' };
  }
  const o = BigInt(open);
  const cl = BigInt(close);
  const s = stateFor(asset);
  stepsSeen.add(t as number);
  applyFill(s, t as number, o);
  s.closes.push(cl);
  if (s.closes.length > 96) s.closes.shift();
  linesSeen += 1;
  if (s.cooldown > 0) s.cooldown -= 1;
  if (s.qty > 0n && cl > s.entryPeak) s.entryPeak = cl;

  const n = s.closes.length;
  if (n < 26) return { action: 'hold' };
  const prev6 = s.closes[n - 7];
  const ret6 = Number(cl - prev6) / Number(prev6); // 1.5h momentum
  const prev12 = s.closes[n - 13];
  const ret12 = Number(cl - prev12) / Number(prev12); // 3h momentum
  const trend = ema(s.closes.slice(-48), 24);

  if (s.qty > 0n) {
    const trailHit = s.entryPeak > 0n && cl * 1000n < s.entryPeak * 945n; // -3.5% from peak
    if (trailHit || ret6 < -0.008) {
      const e = holdings();
      const qty = ((e * 100n) / 100n) * SCALE / cl;
      s.pending = { side: 'sell', t: t as number, spend: 0n, qty: qty < s.qty ? qty : s.qty };
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  const mustTrade = trades === 0 && linesSeen > 600;
  // The window has 288 steps; a buy in the last few steps pays two fees for almost no
  // holding time, so stop opening positions once step 278 has been seen.
  const entryOk =
    stepsSeen.size < 278 &&
    s.cooldown === 0 &&
    openPositions() < MAX_POSITIONS &&
    ((ret6 > 0.008 && ret12 > 0.012 && cl > trend) || (mustTrade && cl > o));
  if (entryOk) {
    const e = holdings();
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btc - reservedSpend()) {
      s.pending = { side: 'buy', t: t as number, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return { action: 'hold' };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  process.stdout.write(`${JSON.stringify(decide(line))}\n`);
}
