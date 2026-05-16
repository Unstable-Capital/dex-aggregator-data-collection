import { createReadStream } from 'fs';
import { createInterface } from 'readline';

const files = [
  './output/kyberswap/kyberswap_2026-01-01_2026-04-01.ndjson',
  './output/kyberswap/kyberswap_720h_2026-05-01T09-04-08.ndjson',
];

const WETH = {
  1:     '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  8453:  '0x4200000000000000000000000000000000000006',
};
const CHAIN_IDS = { mainnet: 1, base: 8453 };
const ETH_ADDRS = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0x0000000000000000000000000000000000000000']);
const TOKEN_ALIASES = { '0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca': '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' };
function norm(token, chain) {
  const t = token.toLowerCase();
  if (ETH_ADDRS.has(t)) return WETH[CHAIN_IDS[chain]] || t;
  return TOKEN_ALIASES[t] || t;
}

// Track patterns
const stats = {
  total: 0,
  // 1. OUTPUT_MISMATCH >25% — what tokens?
  bigOutMismatchTokens: {},
  bigOutMismatchExamples: [],
  // 2. SELF_SWAP — are they always USDC on base?
  selfSwapByChainToken: {},
  // 3. ZERO_IN — what causes zero input?
  zeroInExamples: [],
  zeroInTokens: {},
  // 4. LEAK — what tokens leak?
  leakTokens: {},
  leakExamples: [],
  // 5. Are there hops where amountIn and amountOut are both the same (pass-through)?
  passThroughCount: 0,
  passThroughExamples: [],
  // 6. Executor distribution by chain and time
  executorByChain: {},
  // 7. No-hop records — what are they?
  noHopSwaps: {},
  noHopExamples: [],
};

for (const file of files) {
  process.stderr.write(`Processing ${file.split('/').pop()}\n`);
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });

  for await (const line of rl) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r.hops || !r.swap) continue;
    stats.total++;

    const chain = r.chain;
    const src = norm(r.swap.srcToken, chain);
    const dst = norm(r.swap.dstToken, chain);

    // No-hop records
    if (r.hops.length === 0) {
      const key = `${r.swap.srcSymbol}→${r.swap.dstSymbol}`;
      stats.noHopSwaps[key] = (stats.noHopSwaps[key] || 0) + 1;
      if (stats.noHopExamples.length < 5) {
        stats.noHopExamples.push({ chain, swap: key, tx: r.txHash.slice(0, 18) });
      }
      continue;
    }

    // Executor tracking
    for (const h of r.hops) {
      const ek = `${chain}:${h.executor}`;
      stats.executorByChain[ek] = (stats.executorByChain[ek] || 0) + 1;
    }

    // OUTPUT_MISMATCH >25%
    const returned = BigInt(r.swap.returnAmount);
    if (returned > 0n) {
      const dstOut = r.hops.filter(h => norm(h.tokenOut, chain) === dst).reduce((s, h) => s + BigInt(h.amountOut), 0n);
      if (dstOut !== returned) {
        const pct = Number((dstOut - returned) * 10000n / returned) / 100;
        if (Math.abs(pct) > 25) {
          const key = `${r.swap.dstSymbol} (${chain})`;
          stats.bigOutMismatchTokens[key] = (stats.bigOutMismatchTokens[key] || 0) + 1;
          if (stats.bigOutMismatchExamples.length < 8) {
            stats.bigOutMismatchExamples.push({
              chain, tx: r.txHash.slice(0, 18),
              swap: `${r.swap.spentDisplay} ${r.swap.srcSymbol} → ${r.swap.returnDisplay} ${r.swap.dstSymbol}`,
              pct: pct.toFixed(1),
              hops: r.hops.map(h => `${h.tokenInSymbol}→${h.tokenOutSymbol} via ${h.protocol}`),
              hopCount: r.hops.length,
            });
          }
        }
      }
    }

    // SELF_SWAP details
    for (const h of r.hops) {
      if (norm(h.tokenIn, chain) === norm(h.tokenOut, chain)) {
        const key = `${chain}:${h.tokenInSymbol}:${h.tokenIn.slice(0, 14)}`;
        stats.selfSwapByChainToken[key] = (stats.selfSwapByChainToken[key] || 0) + 1;
      }
    }

    // ZERO_IN
    for (let i = 0; i < r.hops.length; i++) {
      if (BigInt(r.hops[i].amountIn) === 0n) {
        const key = `${r.hops[i].tokenInSymbol} via ${r.hops[i].protocol}`;
        stats.zeroInTokens[key] = (stats.zeroInTokens[key] || 0) + 1;
        if (stats.zeroInExamples.length < 5) {
          stats.zeroInExamples.push({
            chain, tx: r.txHash.slice(0, 18),
            swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
            hop: `hop${i}: 0 ${r.hops[i].tokenInSymbol} → ${r.hops[i].amountOutDisplay} ${r.hops[i].tokenOutSymbol}`,
            pool: r.hops[i].pool.slice(0, 14),
            executor: r.hops[i].executor.slice(0, 14),
          });
        }
      }
    }

    // LEAK
    const allTokens = new Set();
    for (const h of r.hops) {
      allTokens.add(norm(h.tokenIn, chain));
      allTokens.add(norm(h.tokenOut, chain));
    }
    for (const inter of [...allTokens].filter(t => t !== src && t !== dst)) {
      const produced = r.hops.filter(h => norm(h.tokenOut, chain) === inter).reduce((s, h) => s + BigInt(h.amountOut), 0n);
      const consumed = r.hops.filter(h => norm(h.tokenIn, chain) === inter).reduce((s, h) => s + BigInt(h.amountIn), 0n);
      if (produced > 0n && consumed === 0n) {
        // Find symbol
        const sym = r.hops.find(h => norm(h.tokenOut, chain) === inter)?.tokenOutSymbol || inter.slice(0, 10);
        stats.leakTokens[`${sym} (${chain})`] = (stats.leakTokens[`${sym} (${chain})`] || 0) + 1;
        if (stats.leakExamples.length < 8) {
          stats.leakExamples.push({
            chain, tx: r.txHash.slice(0, 18),
            swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
            leakedToken: sym,
            hops: r.hops.map(h => `${h.tokenInSymbol}→${h.tokenOutSymbol}`),
          });
        }
      }
    }

    // Pass-through hops (amountIn == amountOut, same token different address?)
    for (const h of r.hops) {
      if (h.amountIn === h.amountOut && BigInt(h.amountIn) > 0n) {
        stats.passThroughCount++;
        if (stats.passThroughExamples.length < 5) {
          stats.passThroughExamples.push({
            chain, hop: `${h.amountInDisplay} ${h.tokenInSymbol}→${h.tokenOutSymbol}`,
            pool: h.pool.slice(0, 14), protocol: h.protocol,
          });
        }
      }
    }

    if (stats.total % 1000000 === 0) process.stderr.write(`  ${(stats.total / 1000000).toFixed(0)}M...\n`);
  }
}

console.log(`Total records: ${stats.total.toLocaleString()}\n`);

console.log('=== 1. OUTPUT_MISMATCH >25% by dst token ===');
for (const [k, v] of Object.entries(stats.bigOutMismatchTokens).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}
console.log('Examples:');
for (const ex of stats.bigOutMismatchExamples) {
  console.log(`  ${ex.chain} ${ex.swap} | mismatch=${ex.pct}% | ${ex.hopCount}hop`);
}

console.log('\n=== 2. SELF_SWAP by chain+token ===');
for (const [k, v] of Object.entries(stats.selfSwapByChainToken).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}

console.log('\n=== 3. ZERO_IN by token ===');
for (const [k, v] of Object.entries(stats.zeroInTokens).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}
console.log('Examples:');
for (const ex of stats.zeroInExamples) {
  console.log(`  ${ex.chain} ${ex.swap} | ${ex.hop} | pool=${ex.pool} executor=${ex.executor}`);
}

console.log('\n=== 4. LEAK tokens ===');
for (const [k, v] of Object.entries(stats.leakTokens).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}
console.log('Examples:');
for (const ex of stats.leakExamples.slice(0, 5)) {
  console.log(`  ${ex.chain} ${ex.swap} | leaked=${ex.leakedToken} | hops: ${ex.hops.join(' | ')}`);
}

console.log('\n=== 5. Pass-through hops (amountIn == amountOut) ===');
console.log(`Total: ${stats.passThroughCount.toLocaleString()}`);
for (const ex of stats.passThroughExamples) {
  console.log(`  ${ex.chain} ${ex.hop} via ${ex.protocol} pool=${ex.pool}`);
}

console.log('\n=== 6. Executor distribution ===');
for (const [k, v] of Object.entries(stats.executorByChain).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v.toLocaleString()}`);
}

console.log('\n=== 7. No-hop swaps ===');
for (const [k, v] of Object.entries(stats.noHopSwaps).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${k}: ${v}`);
}
