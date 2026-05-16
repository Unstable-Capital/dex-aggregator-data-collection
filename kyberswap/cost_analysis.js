import { readFileSync, readdirSync } from 'fs';

const outDir = './output/kyberswap';
const files = readdirSync(outDir).filter(f => f.endsWith('.ndjson')).sort();

// Only use the 3 valid files (one per chain)
const byChain = {};
for (const f of files) {
  const lines = readFileSync(`${outDir}/${f}`, 'utf8').trim().split('\n');
  const records = lines.map(l => JSON.parse(l));
  if (records.length === 0) continue;
  const chain = records[0].chain;
  byChain[chain] = records;
}

// Infura credit costs (from docs)
// https://docs.metamask.io/services/get-started/pricing/credit-cost/
const INFURA_CREDITS = {
  eth_getLogs: 75,
  eth_getTransactionReceipt: 40,
  eth_call: 40,       // symbol(), decimals(), fee(), token0(), token1()
  eth_blockNumber: 20,
  eth_getCode: 40,
};

const CHAIN_CONFIG = {
  mainnet:  { blockTime: 12, blocksPerHour: 300 },
  base:     { blockTime: 2,  blocksPerHour: 1800 },
  arbitrum: { blockTime: 0.25, blocksPerHour: 14400 },
};

console.log('=== KyberSwap 1-Hour Collection: RPC Cost Analysis ===\n');

let totalCredits = 0;
let totalCalls = 0;

for (const [chain, records] of Object.entries(byChain)) {
  const cfg = CHAIN_CONFIG[chain];
  const numSwaps = records.length;

  // Count unique tokens and pools for eth_call lookups
  const tokens = new Set();
  const pools = new Set();
  for (const r of records) {
    tokens.add(r.swap.srcToken);
    tokens.add(r.swap.dstToken);
    for (const h of (r.hops || [])) {
      tokens.add(h.tokenIn);
      tokens.add(h.tokenOut);
      pools.add(h.pool);
    }
  }

  // getLogs calls: chunked by 2000 blocks
  const getLogsCalls = Math.ceil(cfg.blocksPerHour / 2000);

  // getTransactionReceipt: 1 per swap
  const receiptCalls = numSwaps;

  // eth_call for token info: 2 calls per unique token (symbol + decimals)
  const tokenCalls = tokens.size * 2;

  // eth_call for pool fee: 1 per unique pool (only UniV3)
  const poolFeeCalls = pools.size;

  // eth_blockNumber: 1 at start
  const blockNumCalls = 1;

  // eth_getNetwork: 1 at start
  const networkCalls = 1;

  const calls = {
    eth_blockNumber: blockNumCalls + networkCalls,
    eth_getLogs: getLogsCalls,
    eth_getTransactionReceipt: receiptCalls,
    eth_call_tokens: tokenCalls,
    eth_call_pools: poolFeeCalls,
  };

  const credits = {
    eth_blockNumber: calls.eth_blockNumber * INFURA_CREDITS.eth_blockNumber,
    eth_getLogs: calls.eth_getLogs * INFURA_CREDITS.eth_getLogs,
    eth_getTransactionReceipt: calls.eth_getTransactionReceipt * INFURA_CREDITS.eth_getTransactionReceipt,
    eth_call_tokens: calls.eth_call_tokens * INFURA_CREDITS.eth_call,
    eth_call_pools: calls.eth_call_pools * INFURA_CREDITS.eth_call,
  };

  const chainTotalCalls = Object.values(calls).reduce((s, v) => s + v, 0);
  const chainTotalCredits = Object.values(credits).reduce((s, v) => s + v, 0);

  console.log(`--- ${chain} ---`);
  console.log(`  swaps: ${numSwaps} | unique tokens: ${tokens.size} | unique pools: ${pools.size}`);
  console.log(`  blocks scanned: ${cfg.blocksPerHour}`);
  console.log(`  RPC calls:`);
  for (const [method, count] of Object.entries(calls)) {
    console.log(`    ${method.padEnd(30)} ${String(count).padStart(5)} calls × ${INFURA_CREDITS[method.replace('_tokens', '').replace('_pools', '')] || 40} = ${credits[method].toLocaleString()} credits`);
  }
  console.log(`  chain total: ${chainTotalCalls} calls, ${chainTotalCredits.toLocaleString()} credits`);

  totalCredits += chainTotalCredits;
  totalCalls += chainTotalCalls;
}

console.log(`\n--- TOTAL (all 3 chains, 1 hour) ---`);
console.log(`  total RPC calls: ${totalCalls.toLocaleString()}`);
console.log(`  total credits: ${totalCredits.toLocaleString()}`);
console.log(`  % of 15M daily budget: ${(totalCredits / 15_000_000 * 100).toFixed(2)}%`);
console.log(`  hours collectible per day: ${Math.floor(15_000_000 / totalCredits)}`);

// Wall time estimation
// Infura rate limit: 10 req/sec on developer plan
const INFURA_RPS = 10;
const seqTimeSeconds = totalCalls / INFURA_RPS;
// But we batch receipts 20 at a time concurrently, so effective throughput is higher
// getLogs: sequential (small count)
// receipts: 20 concurrent = 200 effective req/sec
// eth_calls: can batch similarly
const receipts = Object.values(byChain).reduce((s, r) => s + r.length, 0);
const otherCalls = totalCalls - receipts;
const effectiveTimeSeconds = (receipts / (INFURA_RPS * 20)) + (otherCalls / INFURA_RPS);

console.log(`\n--- Wall time ---`);
console.log(`  sequential (${INFURA_RPS} RPS): ${(seqTimeSeconds / 60).toFixed(1)} min`);
console.log(`  with batching (20 concurrent receipts): ${(effectiveTimeSeconds / 60).toFixed(1)} min`);

// Actual observed wall time from the runs
console.log(`  actual observed: ~8 min (mainnet ~2min, base ~5min, arbitrum ~1min)`);

// Scaling projections
console.log(`\n--- Scaling projections (at current volume) ---`);
const creditsPerHour = totalCredits;
console.log(`  1 hour:  ${creditsPerHour.toLocaleString()} credits`);
console.log(`  1 day:   ${(creditsPerHour * 24).toLocaleString()} credits (${(creditsPerHour * 24 / 15_000_000 * 100).toFixed(1)}% of budget)`);
console.log(`  1 week:  ${(creditsPerHour * 24 * 7).toLocaleString()} credits`);

// With token/pool cache warm
const cachedTokenCalls = Object.values(byChain).reduce((s, records) => {
  const t = new Set();
  for (const r of records) for (const h of (r.hops || [])) { t.add(h.tokenIn); t.add(h.tokenOut); }
  return s + t.size;
}, 0);
const warmCacheCredits = totalCredits - (cachedTokenCalls * 2 + Object.values(byChain).reduce((s, records) => {
  const p = new Set();
  for (const r of records) for (const h of (r.hops || [])) p.add(h.pool);
  return s + p.size;
}, 0)) * INFURA_CREDITS.eth_call;

console.log(`\n--- With warm token/pool cache ---`);
console.log(`  first hour: ${creditsPerHour.toLocaleString()} credits (cold cache)`);
console.log(`  subsequent hours: ~${(totalCredits - (cachedTokenCalls * 2 * INFURA_CREDITS.eth_call)).toLocaleString()} credits (only new tokens need lookup)`);
