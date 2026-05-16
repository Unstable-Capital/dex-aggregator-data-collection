import { readFileSync } from 'fs';

const tokens = JSON.parse(readFileSync('./cache/tokens.json', 'utf8'));
const pools = JSON.parse(readFileSync('./cache/pool_fees.json', 'utf8'));

console.log(`Cached tokens: ${Object.keys(tokens).length}`);
console.log(`Cached pool fees: ${Object.keys(pools).length}`);

// How many tokens appear across chains?
const byChain = {};
for (const key of Object.keys(tokens)) {
  const [chainId] = key.split(':');
  byChain[chainId] = (byChain[chainId] || 0) + 1;
}
console.log('\nTokens by chain:', byChain);

// Top tokens by frequency in the 24h data
const data = readFileSync('./output/kyberswap/kyberswap_24h_2026-05-01T06-56-07.ndjson', 'utf8');
const lines = data.trim().split('\n');

const tokenFreq = {};
for (const line of lines) {
  const r = JSON.parse(line);
  for (const h of r.hops) {
    const inKey = `${h.tokenIn.toLowerCase()}`;
    const outKey = `${h.tokenOut.toLowerCase()}`;
    tokenFreq[inKey] = (tokenFreq[inKey] || 0) + 1;
    tokenFreq[outKey] = (tokenFreq[outKey] || 0) + 1;
  }
}

const sorted = Object.entries(tokenFreq).sort((a, b) => b[1] - a[1]);
console.log(`\nUnique token addresses in 24h data: ${sorted.length}`);
console.log('\nTop 30 tokens by hop frequency:');
for (const [addr, count] of sorted.slice(0, 30)) {
  // Find symbol from any chain in cache
  let symbol = '?';
  for (const [key, val] of Object.entries(tokens)) {
    if (key.endsWith(addr)) { symbol = val.symbol; break; }
  }
  console.log(`  ${symbol.padEnd(12)} ${addr.slice(0, 14)}.. ${count} hops`);
}

// Coverage: how many hops would top N tokens cover?
const totalHops = Object.values(tokenFreq).reduce((s, v) => s + v, 0);
let cumulative = 0;
for (let n = 0; n < sorted.length; n++) {
  cumulative += sorted[n][1];
  if (n === 19 || n === 49 || n === 99 || n === 199) {
    console.log(`  top ${n + 1} tokens cover ${(cumulative / totalHops * 100).toFixed(1)}% of hops`);
  }
}

// Pool fee distribution
let hasV3Fee = 0;
let nullFee = 0;
for (const [, fee] of Object.entries(pools)) {
  if (fee !== null) hasV3Fee++;
  else nullFee++;
}
console.log(`\nPool fees: ${hasV3Fee} UniswapV3 (have fee), ${nullFee} non-V3 (null)`);

// Estimate multicall savings
const tokenCalls = Object.keys(tokens).length * 2; // symbol + decimals
const poolCalls = Object.keys(pools).length;
const totalCalls = tokenCalls + poolCalls;
const multicallBatches = Math.ceil(totalCalls / 100);
console.log(`\n=== Multicall savings ===`);
console.log(`Current: ${totalCalls} individual eth_calls × 40 credits = ${(totalCalls * 40).toLocaleString()} credits`);
console.log(`With Multicall3 (100/batch): ${multicallBatches} calls × 40 credits = ${(multicallBatches * 40).toLocaleString()} credits`);
console.log(`Savings: ${((1 - multicallBatches / totalCalls) * 100).toFixed(1)}%`);
