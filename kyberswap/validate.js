import { createReadStream, readdirSync } from 'fs';
import { createInterface } from 'readline';
import { createGunzip } from 'zlib';

const outDir = './output/kyberswap';
const target = process.argv[2];
const files = target
  ? [target]
  : readdirSync(outDir).filter(f => (f.endsWith('.ndjson') || f.endsWith('.ndjson.gz')) && !f.includes('1h_')).sort().slice(-1);

// ETH/WETH normalization
const WETH = {
  1:     '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  8453:  '0x4200000000000000000000000000000000000006',
  42161: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};
const CHAIN_IDS = { mainnet: 1, base: 8453, arbitrum: 42161 };
const ETH_ADDRS = new Set(['0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', '0x0000000000000000000000000000000000000000']);

function norm(token, chain) {
  const t = token.toLowerCase();
  if (ETH_ADDRS.has(t)) return WETH[CHAIN_IDS[chain]] || t;
  return t;
}

function classifyRoute(record) {
  const hops = record.hops;
  const chain = record.chain;
  if (hops.length === 0) return 'EMPTY';
  if (hops.length === 1) return 'DIRECT';

  const src = norm(record.swap.srcToken, chain);
  const dst = norm(record.swap.dstToken, chain);

  const allTokens = new Set();
  for (const h of hops) {
    allTokens.add(norm(h.tokenIn, chain));
    allTokens.add(norm(h.tokenOut, chain));
  }
  const intermediates = [...allTokens].filter(t => t !== src && t !== dst);

  const edgePairs = {};
  for (const h of hops) {
    const key = `${norm(h.tokenIn, chain)}->${norm(h.tokenOut, chain)}`;
    edgePairs[key] = (edgePairs[key] || 0) + 1;
  }
  const hasParallel = Object.values(edgePairs).some(c => c > 1);

  if (intermediates.length === 0) return 'SPLIT';
  if (!hasParallel) return 'SEQUENTIAL';
  return 'SPLIT_SEQUENTIAL';
}

// Known 1:1 token migrations / PSM pairs (pass-through hops are expected)
const KNOWN_MIGRATIONS = new Set([
  '0x7d1d610fe82482feadc2cc31a26f399f150b90a0', // MATIC
  '0x455e53cbb86018ac2b8092fdcd39d8444affc3f6', // POL
]);

function validateRecord(record) {
  const errors = [];
  const warnings = [];
  const info = [];
  const hops = record.hops;
  const swap = record.swap;
  const chain = record.chain;
  const src = norm(swap.srcToken, chain);
  const dst = norm(swap.dstToken, chain);

  // Rule 1: Input conservation
  const srcIn = hops.filter(h => norm(h.tokenIn, chain) === src).reduce((s, h) => s + BigInt(h.amountIn), 0n);
  const spent = BigInt(swap.spentAmount);
  if (srcIn !== spent && spent > 0n) {
    const pct = Number((srcIn - spent) * 10000n / spent) / 100;
    // Negative pct = hops consumed less than user sent → fee-on-transfer tax token
    if (pct < -0.5) warnings.push(`FEE_ON_TRANSFER_IN(${pct.toFixed(2)}%)`);
    else if (pct > 0.5) errors.push(`INPUT_MISMATCH(${pct.toFixed(2)}%)`);
    else if (Math.abs(pct) > 0.01) info.push(`INPUT_DUST`);
  }

  // Rule 2: Output conservation
  const dstOut = hops.filter(h => norm(h.tokenOut, chain) === dst).reduce((s, h) => s + BigInt(h.amountOut), 0n);
  const returned = BigInt(swap.returnAmount);
  if (dstOut !== returned && returned > 0n) {
    const pct = Number((dstOut - returned) * 10000n / returned) / 100;
    // Positive pct = hops produced more than user got → protocol fee
    if (pct > 0 && pct <= 25) warnings.push(`PROTOCOL_FEE(${pct.toFixed(2)}%)`);
    // Negative pct = hops produced less → fee-on-transfer on output token
    else if (pct < -0.5) warnings.push(`FEE_ON_TRANSFER_OUT(${pct.toFixed(2)}%)`);
    else if (Math.abs(pct) > 25) errors.push(`OUTPUT_MISMATCH(${pct.toFixed(2)}%)`);
    else if (Math.abs(pct) > 0.01) info.push(`OUTPUT_DUST`);
  }

  // Rule 3: Intermediate balance
  const allTokens = new Set();
  for (const h of hops) {
    allTokens.add(norm(h.tokenIn, chain));
    allTokens.add(norm(h.tokenOut, chain));
  }
  for (const inter of [...allTokens].filter(t => t !== src && t !== dst)) {
    const produced = hops.filter(h => norm(h.tokenOut, chain) === inter).reduce((s, h) => s + BigInt(h.amountOut), 0n);
    const consumed = hops.filter(h => norm(h.tokenIn, chain) === inter).reduce((s, h) => s + BigInt(h.amountIn), 0n);
    if (produced === 0n && consumed > 0n) errors.push(`ORPHAN(${inter.slice(0, 10)})`);
    else if (produced > 0n && consumed === 0n) warnings.push(`LEAK(${inter.slice(0, 10)})`);
    else if (produced > 0n && consumed > 0n) {
      const diff = produced > consumed ? produced - consumed : consumed - produced;
      const base = produced > consumed ? produced : consumed;
      const pct = Number(diff * 10000n / base) / 100;
      if (pct > 5.0) errors.push(`IMBALANCE(${inter.slice(0, 10)},${pct.toFixed(2)}%)`);
      else if (pct > 0.01) info.push(`IMBALANCE_DUST`);
    }
  }

  // Rule 4: Zero amounts — downgrade to warning (fee-on-transfer can cause this)
  for (let i = 0; i < hops.length; i++) {
    if (BigInt(hops[i].amountIn) === 0n) warnings.push(`ZERO_IN(hop${i})`);
    if (BigInt(hops[i].amountOut) === 0n) warnings.push(`ZERO_OUT(hop${i})`);
  }

  // Rule 5: Endpoint presence
  if (!hops.some(h => norm(h.tokenIn, chain) === src)) errors.push('NO_SRC_INPUT');
  if (!hops.some(h => norm(h.tokenOut, chain) === dst)) errors.push('NO_DST_OUTPUT');

  // Rule 6: Self-swap — info level (USDC arbitrage hops are normal)
  for (let i = 0; i < hops.length; i++) {
    if (norm(hops[i].tokenIn, chain) === norm(hops[i].tokenOut, chain))
      info.push(`SELF_SWAP`);
  }

  // Rule 7: Duplicate pool edges — info (price-impact splitting)
  const seen = new Set();
  for (const h of hops) {
    const key = `${h.pool}-${norm(h.tokenIn, chain)}-${norm(h.tokenOut, chain)}`;
    if (seen.has(key)) info.push(`DUP_POOL_EDGE`);
    seen.add(key);
  }

  return { errors, warnings, info };
}

// --- Streaming validation ---

const stats = {
  total: 0, noHops: 0, pass: 0, warn: 0, info: 0, fail: 0,
  typeCounts: {}, typeByChain: {}, subCounts: {},
  errorCounts: {}, warningCounts: {}, infoCounts: {},
  failByType: {},
  executors: new Set(),
  protoCounts: {},
  failExamples: {},
  maxHops: 0, maxHopsRecord: null,
};

for (const f of files) {
  const fpath = f.includes('/') ? f : `${outDir}/${f}`;
  console.log(`Validating ${fpath}`);

  const raw = createReadStream(fpath);
  const input = fpath.endsWith('.gz') ? raw.pipe(createGunzip()) : raw;
  const rl = createInterface({ input, crlfDelay: Infinity });

  for await (const line of rl) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r.hops || !r.swap) continue;
    stats.total++;

    if (r.hops.length === 0) { stats.noHops++; continue; }

    const type = classifyRoute(r);
    stats.typeCounts[type] = (stats.typeCounts[type] || 0) + 1;
    stats.typeByChain[`${r.chain}:${type}`] = (stats.typeByChain[`${r.chain}:${type}`] || 0) + 1;

    const sub = `${type}:${r.hops.length}hop`;
    stats.subCounts[sub] = (stats.subCounts[sub] || 0) + 1;

    for (const h of r.hops) {
      stats.protoCounts[h.protocol] = (stats.protoCounts[h.protocol] || 0) + 1;
      stats.executors.add(h.executor);
    }

    if (r.hops.length > stats.maxHops) {
      stats.maxHops = r.hops.length;
      stats.maxHopsRecord = { chain: r.chain, txHash: r.txHash, swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`, hops: r.hops.length, type };
    }

    const { errors, warnings, info } = validateRecord(r);

    if (errors.length > 0) {
      stats.fail++;
      stats.failByType[type] = (stats.failByType[type] || 0) + 1;
      for (const e of errors) {
        const tag = e.split('(')[0];
        stats.errorCounts[tag] = (stats.errorCounts[tag] || 0) + 1;
        if (!stats.failExamples[tag]) {
          stats.failExamples[tag] = {
            chain: r.chain, type, hops: r.hops.length, tx: r.txHash,
            swap: `${r.swap.spentDisplay} ${r.swap.srcSymbol}→${r.swap.returnDisplay} ${r.swap.dstSymbol}`,
            detail: e,
          };
        }
      }
    } else if (warnings.length > 0) {
      stats.warn++;
      for (const w of warnings) {
        const tag = w.split('(')[0];
        stats.warningCounts[tag] = (stats.warningCounts[tag] || 0) + 1;
      }
    } else {
      stats.pass++;
    }
    for (const i of info) {
      const tag = i.split('(')[0];
      stats.infoCounts[tag] = (stats.infoCounts[tag] || 0) + 1;
    }

    if (stats.total % 200000 === 0) {
      console.log(`  processed ${stats.total.toLocaleString()}...`);
    }
  }
}

const withHops = stats.total - stats.noHops;
console.log(`\nTotal: ${stats.total.toLocaleString()} | No hops: ${stats.noHops} | With hops: ${withHops.toLocaleString()}\n`);

console.log('=== Route Type Distribution ===');
for (const [k, v] of Object.entries(stats.typeCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(20)} ${v.toString().padStart(8)} (${(v / withHops * 100).toFixed(1)}%)`);
}

console.log('\nBy chain:');
for (const [k, v] of Object.entries(stats.typeByChain).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(35)} ${v.toLocaleString()}`);
}

console.log('\nDetailed (top 25):');
for (const [k, v] of Object.entries(stats.subCounts).sort((a, b) => b[1] - a[1]).slice(0, 25)) {
  console.log(`  ${k.padEnd(30)} ${v.toLocaleString()}`);
}

console.log(`\n=== Validation ===`);
console.log(`Pass: ${stats.pass.toLocaleString()} (${(stats.pass / withHops * 100).toFixed(1)}%) | Warn: ${stats.warn.toLocaleString()} | Fail: ${stats.fail.toLocaleString()}`);

console.log('\nErrors:');
for (const [k, v] of Object.entries(stats.errorCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(20)} ${v.toLocaleString()}`);
}

console.log('\nWarnings:');
for (const [k, v] of Object.entries(stats.warningCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(25)} ${v.toLocaleString()}`);
}

console.log('\nInfo:');
for (const [k, v] of Object.entries(stats.infoCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(25)} ${v.toLocaleString()}`);
}

console.log('\nPass rate by type:');
for (const type of Object.keys(stats.typeCounts).sort()) {
  const total = stats.typeCounts[type];
  const fail = stats.failByType[type] || 0;
  const pass = total - fail;
  console.log(`  ${type.padEnd(20)} total=${total.toString().padStart(8)} pass=${(pass / total * 100).toFixed(0).padStart(3)}% fail=${fail.toLocaleString().padStart(6)}`);
}

console.log('\nFailure examples:');
for (const [tag, ex] of Object.entries(stats.failExamples)) {
  console.log(`  ${tag}: ${ex.chain} ${ex.type} ${ex.hops}hop | ${ex.swap}`);
  console.log(`    tx: ${ex.tx} | ${ex.detail}`);
}

console.log('\nProtocol distribution:');
for (const [k, v] of Object.entries(stats.protoCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(20)} ${v.toLocaleString()}`);
}

console.log(`\nExecutor addresses: [${[...stats.executors].join(', ')}]`);
console.log(`\nMost complex route: ${stats.maxHopsRecord?.hops} hops | ${stats.maxHopsRecord?.chain} | ${stats.maxHopsRecord?.swap} | ${stats.maxHopsRecord?.type}`);
console.log(`  tx: ${stats.maxHopsRecord?.txHash}`);
