import { readFileSync } from 'fs';

const data = readFileSync('./output/kyberswap/kyberswap_24h_2026-05-01T07-50-28.ndjson', 'utf8');
const records = data.trim().split('\n').map(l => JSON.parse(l)).filter(r => r.hops?.length > 0);

const WETH = {
  mainnet: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  base: '0x4200000000000000000000000000000000000006',
  arbitrum: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
};
const ETH = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

// Known wrapping pairs (lowercase): [wrapped, underlying]
const WRAP_PAIRS = [
  ['0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0', '0xae7ab96520de3a18e5e111b5eaab095312d7fe84'], // wstETH / stETH (mainnet)
  ['0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee', '0x35fa164735182de50811e8e2e824cfb9b6118ac2'], // weETH / eETH (mainnet)
  ['0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca', '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'], // USDbC / USDC (base - bridged)
];

// Check 1: ETH/WETH mismatches in actual hop data
let ethWethSwaps = 0;
let ethWethMismatch = 0;
for (const r of records) {
  const srcLow = r.swap.srcToken.toLowerCase();
  const dstLow = r.swap.dstToken.toLowerCase();
  const weth = WETH[r.chain];

  // Swap has ETH as src or dst
  if (srcLow === ETH || dstLow === ETH) {
    ethWethSwaps++;
    // Check if hops use WETH instead
    const hopsUseWeth = r.hops.some(h =>
      h.tokenIn.toLowerCase() === weth || h.tokenOut.toLowerCase() === weth
    );
    const hopsUseEth = r.hops.some(h =>
      h.tokenIn.toLowerCase() === ETH || h.tokenOut.toLowerCase() === ETH
    );
    if (hopsUseWeth && !hopsUseEth) ethWethMismatch++;
  }
}
console.log('=== ETH/WETH ===');
console.log(`Swaps with ETH address: ${ethWethSwaps}`);
console.log(`  Hops use WETH instead: ${ethWethMismatch} (address mismatch in raw data)`);
console.log(`  These pass validation because normalize() handles it, but raw data has the mismatch\n`);

// Check 2: stETH/wstETH, eETH/weETH appearing as intermediates
console.log('=== Wrapping Token Pairs in Routes ===');
for (const [wrapped, underlying] of WRAP_PAIRS) {
  let asIntermediate = 0;
  let asEndpoint = 0;
  const examples = [];
  for (const r of records) {
    const allTokens = new Set();
    for (const h of r.hops) {
      allTokens.add(h.tokenIn.toLowerCase());
      allTokens.add(h.tokenOut.toLowerCase());
    }
    const hasWrapped = allTokens.has(wrapped);
    const hasUnderlying = allTokens.has(underlying);
    const src = r.swap.srcToken.toLowerCase();
    const dst = r.swap.dstToken.toLowerCase();

    if (hasWrapped || hasUnderlying) {
      if ((src === wrapped || src === underlying || dst === wrapped || dst === underlying)) {
        asEndpoint++;
      } else {
        asIntermediate++;
        if (examples.length < 2) {
          examples.push({
            tx: r.txHash,
            swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
            hasWrapped, hasUnderlying,
            hops: r.hops.map(h => `${h.tokenInSymbol}→${h.tokenOutSymbol}`).join(' | '),
          });
        }
      }
    }
  }
  if (asIntermediate + asEndpoint > 0) {
    const tokenCache = JSON.parse(readFileSync('./cache/tokens.json', 'utf8'));
    const wSym = Object.values(tokenCache).find((v, _, __, k) => {
      for (const [key, val] of Object.entries(tokenCache)) {
        if (key.endsWith(wrapped) && val.symbol) return val.symbol;
      }
    })?.symbol || wrapped.slice(0, 10);
    let wrapName = wrapped.slice(0, 10);
    let underName = underlying.slice(0, 10);
    for (const [key, val] of Object.entries(tokenCache)) {
      if (key.endsWith(wrapped)) wrapName = val.symbol;
      if (key.endsWith(underlying)) underName = val.symbol;
    }
    console.log(`${wrapName}/${underName}: ${asEndpoint} as endpoint, ${asIntermediate} as intermediate`);
    for (const ex of examples) {
      console.log(`  ${ex.swap} has=${ex.hasWrapped ? wrapName : ''}${ex.hasUnderlying ? ' ' + underName : ''}`);
      console.log(`    hops: ${ex.hops}`);
    }
  }
}

// Check 3: Find all cases where a hop's tokenOut is a known wrapper contract
// (pool address == wrapping contract, not a DEX pool)
const KNOWN_WRAPPERS = {
  '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0': 'wstETH.wrap',
  '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee': 'weETH.wrap',
  '0x85b78aca6deae198fbf201c82daf6ca21942acc6': 'stETH.submit',
  '0xae7ab96520de3a18e5e111b5eaab095312d7fe84': 'stETH',
};

console.log('\n=== Hops through known wrapper contracts (pool = wrapper address) ===');
const wrapperHops = {};
for (const r of records) {
  for (const h of r.hops) {
    const poolLow = h.pool.toLowerCase();
    if (KNOWN_WRAPPERS[poolLow]) {
      const key = `${KNOWN_WRAPPERS[poolLow]}: ${h.tokenInSymbol}→${h.tokenOutSymbol}`;
      wrapperHops[key] = (wrapperHops[key] || 0) + 1;
    }
  }
}
for (const [k, v] of Object.entries(wrapperHops).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}

// Check 4: Sequential hops where output token wraps into next hop's input token
// e.g., hop1 outputs stETH, hop2 inputs wstETH — the wrap happens silently
console.log('\n=== Silent wraps (hop output → wrap → next hop input) ===');
let silentWraps = 0;
const silentWrapExamples = [];
for (const r of records) {
  for (let i = 0; i < r.hops.length - 1; i++) {
    const out = r.hops[i].tokenOut.toLowerCase();
    const nextIn = r.hops[i + 1].tokenIn.toLowerCase();
    if (out === nextIn) continue; // normal sequential

    // Check if (out, nextIn) is a known wrap pair
    for (const [wrapped, underlying] of WRAP_PAIRS) {
      if ((out === underlying && nextIn === wrapped) || (out === wrapped && nextIn === underlying)) {
        silentWraps++;
        if (silentWrapExamples.length < 5) {
          silentWrapExamples.push({
            chain: r.chain,
            tx: r.txHash.slice(0, 18),
            swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
            gap: `hop${i} outputs ${r.hops[i].tokenOutSymbol} → hop${i + 1} inputs ${r.hops[i + 1].tokenInSymbol}`,
          });
        }
      }
    }

    // Also check ETH/WETH gap
    const weth = WETH[r.chain];
    if ((out === ETH && nextIn === weth) || (out === weth && nextIn === ETH)) {
      silentWraps++;
      if (silentWrapExamples.length < 5) {
        silentWrapExamples.push({
          chain: r.chain,
          tx: r.txHash.slice(0, 18),
          swap: `${r.swap.srcSymbol}→${r.swap.dstSymbol}`,
          gap: `hop${i} outputs ${r.hops[i].tokenOutSymbol} → hop${i + 1} inputs ${r.hops[i + 1].tokenInSymbol}`,
        });
      }
    }
  }
}
console.log(`Found: ${silentWraps}`);
for (const ex of silentWrapExamples) {
  console.log(`  ${ex.chain} ${ex.swap} — ${ex.gap} (tx=${ex.tx})`);
}

// Check 5: How many of the remaining validation failures involve wrapping tokens?
console.log('\n=== Wrap-related validation failures ===');
const WRAP_TOKENS = new Set([
  ETH,
  ...Object.values(WETH),
  ...WRAP_PAIRS.flatMap(([a, b]) => [a, b]),
]);

let wrapRelatedFails = 0;
for (const r of records) {
  // Quick re-validate for failures
  const src = r.swap.srcToken.toLowerCase();
  const dst = r.swap.dstToken.toLowerCase();
  const allTokens = new Set();
  for (const h of r.hops) {
    allTokens.add(h.tokenIn.toLowerCase());
    allTokens.add(h.tokenOut.toLowerCase());
  }
  const hasWrapToken = [...allTokens].some(t => WRAP_TOKENS.has(t)) || WRAP_TOKENS.has(src) || WRAP_TOKENS.has(dst);

  // Check if this record fails validation
  const dstOut = r.hops.filter(h => {
    const n = h.tokenOut.toLowerCase();
    return n === dst || (dst === ETH && n === WETH[r.chain]) || (WETH[r.chain] === dst && n === ETH);
  }).reduce((s, h) => s + BigInt(h.amountOut), 0n);
  const returned = BigInt(r.swap.returnAmount);
  const outPct = returned > 0n ? Math.abs(Number((dstOut - returned) * 10000n / returned) / 100) : 0;

  if (outPct > 0.5 && hasWrapToken) wrapRelatedFails++;
}
console.log(`OUTPUT_MISMATCH failures involving wrap tokens: ${wrapRelatedFails}`);
