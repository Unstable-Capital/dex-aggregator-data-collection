import { createReadStream } from 'fs';
import { createInterface } from 'readline';

const file = './output/kyberswap/kyberswap_2026-01-01_2026-04-01.ndjson';

const WETH = {
  1:     '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  8453:  '0x4200000000000000000000000000000000000006',
  42161: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};
const CHAIN_IDS = { mainnet: 1, base: 8453, arbitrum: 42161 };
const ETH_ADDRS = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0x0000000000000000000000000000000000000000']);
const TOKEN_ALIASES = { '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca': '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' };

function norm(token, chain) {
  const t = token.toLowerCase();
  if (ETH_ADDRS.has(t)) return WETH[CHAIN_IDS[chain]] || t;
  return TOKEN_ALIASES[t] || t;
}

// === 1. SELF_SWAP investigation ===
const selfSwapTokens = {};
const selfSwapExamples = [];

// === 2. SPLIT pass rate investigation ===
const splitFailReasons = {};
const splitFailExamples = [];

// === 3. INPUT_MISMATCH by month ===
const monthlyInputMismatch = {};
const monthlyTotal = {};

// === 4. OUTPUT_MISMATCH magnitude distribution ===
const outMismatchBuckets = { '<1%': 0, '1-5%': 0, '5-10%': 0, '10-25%': 0, '>25%': 0 };

let count = 0;
const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });

for await (const line of rl) {
  let r;
  try { r = JSON.parse(line); } catch { continue; }
  if (!r.hops || r.hops.length === 0) continue;
  count++;

  const chain = r.chain;
  const src = norm(r.swap.srcToken, chain);
  const dst = norm(r.swap.dstToken, chain);

  // Month tracking
  const month = r.blockNumber ? `${chain}:block` : 'unknown'; // need block→month mapping
  // Approximate: use block ranges from the collection output
  // mainnet: Jan=24136053-24350000, Feb=24350000-24560000, Mar=24560000-24781026
  // base: Jan=40218127-41510000, Feb=41510000-42810000, Mar=42810000-44106126
  let monthLabel;
  if (chain === 'mainnet') {
    if (r.blockNumber < 24350000) monthLabel = 'Jan';
    else if (r.blockNumber < 24560000) monthLabel = 'Feb';
    else monthLabel = 'Mar';
  } else {
    if (r.blockNumber < 41510000) monthLabel = 'Jan';
    else if (r.blockNumber < 42810000) monthLabel = 'Feb';
    else monthLabel = 'Mar';
  }
  const mkey = `${chain}:${monthLabel}`;
  monthlyTotal[mkey] = (monthlyTotal[mkey] || 0) + 1;

  // === SELF_SWAP ===
  for (let i = 0; i < r.hops.length; i++) {
    const h = r.hops[i];
    if (norm(h.tokenIn, chain) === norm(h.tokenOut, chain)) {
      const key = `${h.tokenInSymbol} (${h.tokenIn.slice(0, 14)}) via ${h.protocol}`;
      selfSwapTokens[key] = (selfSwapTokens[key] || 0) + 1;
      if (selfSwapExamples.length < 10) {
        selfSwapExamples.push({
          chain, tx: r.txHash.slice(0, 18),
          swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
          hop: `hop${i}: ${h.amountInDisplay} ${h.tokenInSymbol} → ${h.amountOutDisplay} ${h.tokenOutSymbol}`,
          pool: h.pool,
          protocol: h.protocol,
          executor: h.executor,
        });
      }
    }
  }

  // === SPLIT failures ===
  // Classify
  const allTokens = new Set();
  for (const h of r.hops) {
    allTokens.add(norm(h.tokenIn, chain));
    allTokens.add(norm(h.tokenOut, chain));
  }
  const intermediates = [...allTokens].filter(t => t !== src && t !== dst);
  const edgePairs = {};
  for (const h of r.hops) {
    const key = `${norm(h.tokenIn, chain)}->${norm(h.tokenOut, chain)}`;
    edgePairs[key] = (edgePairs[key] || 0) + 1;
  }
  const hasParallel = Object.values(edgePairs).some(c => c > 1);
  const isSplit = intermediates.length === 0 && r.hops.length > 1;

  if (isSplit) {
    // Check for failures
    const dstOut = r.hops.filter(h => norm(h.tokenOut, chain) === dst).reduce((s, h) => s + BigInt(h.amountOut), 0n);
    const returned = BigInt(r.swap.returnAmount);
    const srcIn = r.hops.filter(h => norm(h.tokenIn, chain) === src).reduce((s, h) => s + BigInt(h.amountIn), 0n);
    const spent = BigInt(r.swap.spentAmount);

    let fail = null;
    if (returned > 0n && dstOut !== returned) {
      const pct = Math.abs(Number((dstOut - returned) * 10000n / returned) / 100);
      if (pct > 0.5) fail = `OUTPUT_MISMATCH(${pct.toFixed(1)}%)`;
    }
    if (!fail && spent > 0n && srcIn !== spent) {
      const pct = Math.abs(Number((srcIn - spent) * 10000n / spent) / 100);
      if (pct > 0.5) fail = `INPUT_MISMATCH(${pct.toFixed(1)}%)`;
    }

    if (fail) {
      const reason = fail.split('(')[0];
      splitFailReasons[reason] = (splitFailReasons[reason] || 0) + 1;
      if (splitFailExamples.length < 10) {
        splitFailExamples.push({
          chain, tx: r.txHash.slice(0, 18), monthLabel,
          swap: `${r.swap.spentDisplay} ${r.swap.srcSymbol} → ${r.swap.returnDisplay} ${r.swap.dstSymbol}`,
          hops: r.hops.length,
          fail,
          hopDetails: r.hops.map(h => `${h.amountInDisplay} ${h.tokenInSymbol}→${h.amountOutDisplay} ${h.tokenOutSymbol} via ${h.protocol}`),
          executor: r.hops[0]?.executor,
        });
      }
    }
  }

  // === INPUT_MISMATCH by month ===
  const spent2 = BigInt(r.swap.spentAmount);
  const returned2 = BigInt(r.swap.returnAmount);
  if (spent2 > 0n) {
    const srcIn2 = r.hops.filter(h => norm(h.tokenIn, chain) === src).reduce((s, h) => s + BigInt(h.amountIn), 0n);
    if (srcIn2 !== spent2) {
      const pct = Math.abs(Number((srcIn2 - spent2) * 10000n / spent2) / 100);
      if (pct > 0.5) {
        monthlyInputMismatch[mkey] = (monthlyInputMismatch[mkey] || 0) + 1;
      }
    }
  }

  // === OUTPUT_MISMATCH magnitude ===
  if (returned2 > 0n) {
    const dstOut2 = r.hops.filter(h => norm(h.tokenOut, chain) === dst).reduce((s, h) => s + BigInt(h.amountOut), 0n);
    if (dstOut2 !== returned2) {
      const pct = Math.abs(Number((dstOut2 - returned2) * 10000n / returned2) / 100);
      if (pct > 0.5) {
        if (pct < 1) outMismatchBuckets['<1%']++;
        else if (pct < 5) outMismatchBuckets['1-5%']++;
        else if (pct < 10) outMismatchBuckets['5-10%']++;
        else if (pct < 25) outMismatchBuckets['10-25%']++;
        else outMismatchBuckets['>25%']++;
      }
    }
  }

  if (count % 1000000 === 0) process.stderr.write(`  ${(count / 1000000).toFixed(0)}M...\n`);
}

// === Print results ===

console.log('========================================');
console.log('=== 1. SELF_SWAP Investigation ===');
console.log('========================================');
console.log(`Total self-swap hops: ${Object.values(selfSwapTokens).reduce((s, v) => s + v, 0)}`);
console.log('\nBy token:');
for (const [k, v] of Object.entries(selfSwapTokens).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}
console.log('\nExamples:');
for (const ex of selfSwapExamples) {
  console.log(`  ${ex.chain} ${ex.swap} | ${ex.hop}`);
  console.log(`    pool=${ex.pool.slice(0, 14)}.. protocol=${ex.protocol} executor=${ex.executor.slice(0, 14)}..`);
}

console.log('\n========================================');
console.log('=== 2. SPLIT Failure Investigation ===');
console.log('========================================');
console.log('Failure reasons:');
for (const [k, v] of Object.entries(splitFailReasons).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}
console.log('\nExamples:');
for (const ex of splitFailExamples.slice(0, 5)) {
  console.log(`  ${ex.chain} ${ex.monthLabel} | ${ex.swap} | ${ex.fail}`);
  console.log(`    executor=${ex.executor?.slice(0, 14)}..`);
  for (const h of ex.hopDetails) console.log(`    ${h}`);
}

console.log('\n========================================');
console.log('=== 3. INPUT_MISMATCH by Month ===');
console.log('========================================');
for (const [k, v] of Object.entries(monthlyTotal).sort()) {
  const fails = monthlyInputMismatch[k] || 0;
  const pct = (fails / v * 100).toFixed(2);
  console.log(`  ${k.padEnd(15)} total=${v.toLocaleString().padStart(10)} input_mismatch=${fails.toLocaleString().padStart(8)} (${pct}%)`);
}

console.log('\n========================================');
console.log('=== 4. OUTPUT_MISMATCH Magnitude ===');
console.log('========================================');
for (const [k, v] of Object.entries(outMismatchBuckets)) {
  console.log(`  ${k.padEnd(10)} ${v.toLocaleString()}`);
}
