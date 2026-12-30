// mom-prediction-racer: conservative live prediction market bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Strategy (deliberately more conservative than the starter, because scoring is
// MPPM(gamma=10): variance is penalized at (gamma/2)*sigma^2, so avoiding
// drawdowns matters more than chasing upside):
//   * At most 4 contracts, each capped at 5% of equity (hard cap 8% via env),
//     so total deployed cash stays near or below ~20% of equity.
//   * Only mid-priced contracts (0.30-0.70, spread <= 0.03): tail contracts
//     near 0 or 1 are lottery-like and blow up daily variance.
//   * Stronger momentum confirmation: 6-vs-20 average must diverge by 1%
//     (starter: 4-vs-12 at 0.4%), cutting whipsaw trades and fees.
//   * Hard exits: sell everything if price falls to 0.22 (stop-loss) or
//     rises to 0.88 (take-profit, before resolution binary risk dominates).
//   * 30-minute per-symbol order cooldown and at most 24 orders/day.
//   * Daily loss halt: after a 3% equity drop from the UTC day start, no new
//     buys for the rest of the day (exits still allowed).
//   * Peak-drawdown circuit breaker: position size halves once equity is 2%
//     below its running peak, and new buys stop entirely at 4% below peak,
//     so a losing streak shrinks exposure instead of averaging into it.
// Every order is tagged client_order_id "mf1.<commit8>.<n>" (RACE_COMMIT8 env),
// CT_API_KEY is read only from the environment, and DRY_RUN=1 prints the plan
// (or would-be orders) without placing anything.
// Runs on your own machine/server during the seven-day race window, tagging every order
// with client_order_id "mf1.<commit8>.<n>" for repo-to-tape attribution.
//
// Uses real predicted.gg OpenAPI endpoints only: GET /v1/account, GET /v1/positions,
// and POST /v1/orders (with required asset_class="prediction" and time_in_force="gtc").
// Prices come from Polymarket's public API, with no key, unless you set PRICE_FEED_URL,
// REFERENCE_PRICES or REFERENCE_PRICE: predicted.gg sends no market prices. With no
// TRADE_SYMBOLS the bot picks its own contracts from GET /v1/instruments, once a day.
//
// Required environment variables (never commit keys):
//   PREDICTED_API_URL or CT_API_URL  Base URL of the predicted.gg API (default "https://api.predicted.gg")
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional environment variables:
//   TRADE_SYMBOLS                    Comma-separated symbols (default: up to 4 open YES contracts, picked daily)
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}" placeholder)
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Seconds between strategy ticks (default "60": 20 prices take 19 minutes)
//   MAX_POSITION_FRAC                Max equity fraction per symbol (default "0.05", hard-capped at "0.08")
//   ONCE                             Set to "1" to run a single evaluation cycle and exit
//   DRY_RUN                          Set to "1" to print the plan / would-be orders and place nothing;
//                                    without CT_API_KEY it prints the plan and exits

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'prediction';
const TIME_IN_FORCE = 'gtc';
// What one contract is worth at a price of 1: a contract settles at $1 or $0.
const UNIT_MULTIPLIER = 1;
// Decimals a partial sell is rounded down to; a full close sends the exact quantity held.
const QTY_DECIMALS = 2;
// How far the fast average must sit from the slow one, as a fraction, before the bot acts.
const SIGNAL_THRESHOLD = 0.01;
// How the bot picks contracts when TRADE_SYMBOLS is not set.
const PICKS = 4;
const TRADED_SUFFIX = '_YES.POLYMARKET';
const PICK_MIN_PRICE = 0.30;
const PICK_MAX_PRICE = 0.70;
const PICK_MAX_SPREAD = 0.03;
// Risk limits (see header): hard exit prices, order pacing, and the daily loss halt.
const STOP_LOSS_PRICE = 0.22;
const TAKE_PROFIT_PRICE = 0.88;
const ORDER_COOLDOWN_MS = 30 * 60_000;
// Floor on the gap between any two orders (across symbols), so one cycle can
// never burst several orders at the API at once; forced exits are exempt.
const MIN_ORDER_GAP_MS = 5_000;
const MAX_ORDERS_PER_DAY = 24;
const DAILY_LOSS_HALT_FRAC = 0.03;
const DRAWDOWN_HALVE_FRAC = 0.02;
const DRAWDOWN_HALT_FRAC = 0.04;
const MIN_TRADE_FRAC = 0.004;
// A contract picked on any day of the seven-day race ends after it.
const MIN_DAYS_TO_END = 8;
const DAY_MS = 86_400_000;
// How many of Polymarket's most traded markets are searched for a contract, and how long until one not found is looked for again.
const MARKETS_READ = 500;
const LOOKUP_MS = 900_000;

/** ISO timestamp prefix shared by log lines, so race logs line up across restarts. */
const stamp = () => new Date().toISOString();

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Your own price for `symbol`, from PRICE_FEED_URL, REFERENCE_PRICES or REFERENCE_PRICE. */
async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/**
 * predicted.gg's symbol for one side of a Polymarket market, made from the market's slug the way predicted.gg makes it:
 * its API does not send the token id Polymarket prices a contract by, so the bot finds the contract by this name.
 */
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Looks the symbols up among Polymarket's markets, the most traded of the last 24 hours first. */
async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  // Gamma sends some lists as arrays and some as a string of JSON.
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < MARKETS_READ && found.size < wanted.size; offset += 100) {
    const markets = await fetchJson(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) found.set(symbol, { symbol, token: tokens[i], volume: Number(m.volume24hr) || 0, endsAt: Date.parse(m.endDate) });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

/** The best bid and ask of every token on Polymarket's order book, in one call; a token with one side missing is left out. */
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await fetchJson('https://clob.polymarket.com/books', { method: 'POST', body: JSON.stringify(tokens.map((t) => ({ token_id: t }))) });
  for (const doc of docs) {
    const bid = Math.max(...(doc.bids ?? []).map((l) => Number(l.price)));
    const ask = Math.min(...(doc.asks ?? []).map((l) => Number(l.price)));
    if (Number.isFinite(bid) && Number.isFinite(ask)) books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2 });
  }
  return books;
}

/** The public price source: the middle of the best bid and ask on Polymarket's order book, in one call for every contract. */
async function fetchPublicPrices(state, symbols) {
  const unknown = symbols.filter((s) => !state.tokens.has(s));
  if (unknown.length > 0 && Date.now() >= state.nextLookup) {
    for (const [symbol, c] of await findContracts(unknown)) state.tokens.set(symbol, c.token);
    state.nextLookup = Date.now() + LOOKUP_MS;
  }
  const known = symbols.filter((s) => state.tokens.has(s));
  const books = await fetchBooks(known.map((s) => state.tokens.get(s)));
  const prices = new Map();
  for (const symbol of known) {
    const book = books.get(state.tokens.get(symbol));
    if (book) prices.set(symbol, book.mid);
  }
  return prices;
}

/** The contracts to trade: open YES contracts, the most traded first, priced in the middle range, with a tight book and an end after the race. */
async function pickContracts(state) {
  const listed = [];
  let cursor = '';
  do {
    const page = await apiJson(state.baseUrl, state.apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
    for (const i of page.items) {
      if (i.tradable && !i.close_only && i.symbol.endsWith(TRADED_SUFFIX)) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  if (listed.length === 0) return [];
  const contracts = [...(await findContracts(listed)).values()]
    .filter((c) => c.endsAt > Date.now() + MIN_DAYS_TO_END * DAY_MS)
    .sort((a, b) => b.volume - a.volume);
  const books = await fetchBooks(contracts.map((c) => c.token));
  const picks = contracts
    .filter(({ token }) => {
      const book = books.get(token);
      return book && book.mid >= PICK_MIN_PRICE && book.mid <= PICK_MAX_PRICE && book.ask - book.bid <= PICK_MAX_SPREAD;
    })
    .slice(0, PICKS);
  for (const c of picks) state.tokens.set(c.symbol, c.token);
  return picks.map((c) => c.symbol);
}

/** What to trade this cycle: TRADE_SYMBOLS when set, else the day's picks and every YES contract still held. */
async function currentSymbols(state, positions) {
  if (state.symbols.length > 0) return state.symbols;
  if (Date.now() >= state.nextPick) {
    try {
      const picks = await pickContracts(state);
      if (picks.length > 0) {
        state.picks = picks;
        state.nextPick = Date.now() + DAY_MS;
        console.log(`[${new Date().toISOString()}] picked ${picks.length} contracts: ${picks.join(', ')}`);
      } else {
        console.warn(`[${new Date().toISOString()}] no open contract to pick yet; trying again next cycle`);
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] picking contracts failed, trying again next cycle: ${err.message}`);
    }
  }
  const held = [...positions].filter(([symbol, pos]) => pos.qty > 0 && symbol.endsWith(TRADED_SUFFIX)).map(([symbol]) => symbol);
  return [...new Set([...held, ...state.picks])];
}

/** Simple short-vs-long moving-average momentum signal with conservative risk sizing for MPPM(gamma=10); null until it has 20 prices. */
function computeSignal(closes) {
  if (closes.length < 20) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const fast = mean(closes.slice(-6));
  const slow = mean(closes.slice(-20));
  const diff = (fast - slow) / slow;
  if (diff > SIGNAL_THRESHOLD) return 1;
  if (diff < -SIGNAL_THRESHOLD) return -1;
  return 0;
}

/** A quantity rounded down to QTY_DECIMALS, as the decimal string an order takes. */
function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  // UTC-day bookkeeping for the daily loss halt and the daily order cap.
  const dayKey = new Date().toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.ordersToday = 0;
  }
  state.peakEquity = Math.max(state.peakEquity, equity);
  const drawdown = 1 - equity / state.peakEquity;
  const dailyHalt = equity < state.dayStartEquity * (1 - DAILY_LOSS_HALT_FRAC);
  const drawdownHalt = drawdown >= DRAWDOWN_HALT_FRAC;
  const buysHalted = dailyHalt || drawdownHalt;
  // Size down into a drawdown before the hard halt: half size past -2% from peak.
  const effectiveMaxPosFrac = drawdown >= DRAWDOWN_HALVE_FRAC ? state.maxPosFrac / 2 : state.maxPosFrac;
  if (buysHalted) console.warn(`[${new Date().toISOString()}] buy halt active (${dailyHalt ? 'daily loss' : 'peak drawdown'}): equity ${equity.toFixed(2)}, day start ${state.dayStartEquity.toFixed(2)}, peak ${state.peakEquity.toFixed(2)}; exits only`);
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      {
        qty: Number(p.qty ?? 0),
        qtyText: String(p.qty ?? '0'),
      },
    ]),
  );

  const symbols = await currentSymbols(state, positions);
  const heldCount = [...positions.values()].filter((pos) => pos.qty > 0).length;
  let publicPrices = null;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(state, symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }

    // After three missed cycles the earlier prices are stale: the 20 are gathered again.
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    hist.push(price);
    if (hist.length > 32) hist.shift();
    state.history.set(symbol, { at: Date.now(), prices: hist });

    // Hard exits override the momentum signal: cut losers, bank near-certain winners.
    const forcedExit = pos.qty > 0 && (price <= STOP_LOSS_PRICE || price >= TAKE_PROFIT_PRICE);
    const signal = forcedExit ? -1 : computeSignal(hist);
    if (signal === null) continue; // Just started: hold what is open until there is a signal.
    const unitValue = price * UNIT_MULTIPLIER;
    const currentValue = pos.qty * unitValue;
    const targetNotional = signal > 0 ? equity * effectiveMaxPosFrac : 0;
    const deltaNotional = targetNotional - currentValue;
    if (Math.abs(deltaNotional) < equity * MIN_TRADE_FRAC) continue;
    if (deltaNotional > 0) {
      if (buysHalted) continue;
      // At most PICKS simultaneous positions: 4 x 5% keeps ~80% of equity in cash.
      if (pos.qty <= 0 && heldCount >= PICKS) continue;
      if (state.ordersToday >= MAX_ORDERS_PER_DAY) continue;
    }
    const lastOrderAt = state.lastOrderAt.get(symbol) ?? 0;
    if (!forcedExit && Date.now() - lastOrderAt < ORDER_COOLDOWN_MS) continue;
    if (!forcedExit && Date.now() - (state.lastOrderAnyAt ?? 0) < MIN_ORDER_GAP_MS) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (deltaNotional > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: deltaNotional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = targetNotional === 0 ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(deltaNotional) / unitValue));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    if (state.dryRun) {
      state.lastOrderAt.set(symbol, Date.now());
      state.lastOrderAnyAt = Date.now();
      state.ordersToday += 1;
      console.log(`[${new Date().toISOString()}] [dry-run] would ${orderRequest.side} ${orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty} ${symbol} id=${clientOrderId} price=${price}`);
      continue;
    }
    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      // Refused: the market is closed, say, or has left the list. The other symbols still get their turn.
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    state.lastOrderAt.set(symbol, Date.now());
    state.lastOrderAnyAt = Date.now();
    state.ordersToday += 1;
    console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const dryRun = process.env.DRY_RUN === '1';
  if (dryRun && !process.env.CT_API_KEY?.trim()) {
    // No key, no network, no orders: just print the plan this bot would run.
    console.log('[dry-run] mom-prediction-racer plan (no CT_API_KEY set, nothing placed):');
    console.log(`[dry-run] api=${baseUrl} asset_class=${ASSET_CLASS} tif=${TIME_IN_FORCE}`);
    console.log(`[dry-run] up to ${PICKS} contracts priced ${PICK_MIN_PRICE}-${PICK_MAX_PRICE} (spread <= ${PICK_MAX_SPREAD}), each <= 5% of equity`);
    console.log(`[dry-run] momentum 6-vs-20, threshold ${SIGNAL_THRESHOLD}; stop-loss ${STOP_LOSS_PRICE}, take-profit ${TAKE_PROFIT_PRICE}`);
    console.log(`[dry-run] cooldown ${ORDER_COOLDOWN_MS / 60000}min/symbol, max ${MAX_ORDERS_PER_DAY} orders/day, daily loss halt at -${DAILY_LOSS_HALT_FRAC * 100}%, size halves at -${DRAWDOWN_HALVE_FRAC * 100}% from peak, buys halt at -${DRAWDOWN_HALT_FRAC * 100}%`);
    console.log('[dry-run] orders would be tagged client_order_id=mf1.<RACE_COMMIT8>.<n>; set CT_API_KEY and RACE_COMMIT8 to run live');
    return;
  }
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxPosFrac = Math.min(0.08, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.05')));
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  // Whatever you set wins: the public source is read only when none of the three is there.
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = process.env.ONCE === '1';

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    // Starts at the clock, so a restarted bot never reuses a client_order_id (predicted.gg refuses a reused one).
    dryRun,
    lastOrderAt: new Map(),
    lastOrderAnyAt: 0,
    dayKey: '',
    dayStartEquity: 0,
    peakEquity: 0,
    ordersToday: 0,
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    // The day's picks, when TRADE_SYMBOLS is not set, and the Polymarket token of every contract found so far.
    picks: [],
    nextPick: 0,
    tokens: new Map(),
    nextLookup: 0,
  };
  console.log(`[${stamp()}] Starting predicted-predictions-week-01 bot (asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',') || 'picked daily'}, commit8=${commit8}, maxPosFrac=${maxPosFrac}, dryRun=${dryRun})`);

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
