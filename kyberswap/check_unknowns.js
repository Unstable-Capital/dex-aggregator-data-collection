import { readFileSync } from 'fs';
import { config } from 'dotenv';
import { ethers } from 'ethers';
import { readdirSync } from 'fs';

config({ path: './.env' });

const outDir = './output';
const files = readdirSync(outDir).filter(f => f.startsWith('kyberswap_') && f.endsWith('.ndjson')).sort();
const latest = files[files.length - 1];
console.log(`Reading ${latest}`);

const lines = readFileSync(`${outDir}/${latest}`, 'utf8').trim().split('\n');
const records = lines.map(l => JSON.parse(l));

// Collect all unknown pools
const unknownPools = {};
for (const r of records) {
  for (const h of r.hops) {
    if (h.protocol === 'Unknown') {
      const key = h.pool;
      if (!unknownPools[key]) unknownPools[key] = { count: 0, examples: [] };
      unknownPools[key].count++;
      if (unknownPools[key].examples.length < 2) {
        unknownPools[key].examples.push(`${h.amountInDisplay} ${h.tokenInSymbol} → ${h.amountOutDisplay} ${h.tokenOutSymbol}`);
      }
    }
  }
}

console.log(`\n=== Unknown pools (${Object.keys(unknownPools).length} unique) ===`);
const sorted = Object.entries(unknownPools).sort((a, b) => b[1].count - a[1].count);
for (const [addr, info] of sorted) {
  console.log(`  ${addr}: ${info.count} hops`);
  for (const ex of info.examples) console.log(`    ${ex}`);
}

// Check on-chain what these are
const p = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);
console.log('\n=== On-chain inspection ===');
for (const [addr] of sorted.slice(0, 10)) {
  if (addr === ethers.ZeroAddress) {
    console.log(`${addr}: ZERO ADDRESS (likely KyberSwap internal/RFQ fill)`);
    continue;
  }
  const code = await p.getCode(addr);
  if (code.length <= 2) {
    console.log(`${addr}: EOA (no code)`);
    continue;
  }
  // Try common identifiers
  const c = new ethers.Contract(addr, [
    'function name() view returns (string)',
    'function symbol() view returns (string)',
    'function factory() view returns (address)',
    'function getReserves() view returns (uint112, uint112, uint32)',
    'function token0() view returns (address)',
    'function token1() view returns (address)',
  ], p);
  const results = {};
  for (const fn of ['name', 'symbol', 'factory', 'token0', 'token1']) {
    try { results[fn] = (await c[fn]()).toString(); } catch {}
  }
  try { const r = await c.getReserves(); results.reserves = true; } catch {}
  console.log(`${addr}: ${JSON.stringify(results)}`);
}

// Check a tx with 0x000...000 pool to see its receipt events
console.log('\n=== Checking a tx with 0x0000.. pool ===');
const zeroPoolTx = records.find(r => r.hops.some(h => h.pool === ethers.ZeroAddress));
if (zeroPoolTx) {
  console.log(`tx: ${zeroPoolTx.txHash}`);
  const receipt = await p.getTransactionReceipt(zeroPoolTx.txHash);
  const knownTopics = {
    '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef': 'Transfer',
    '0xa6fee24309b1d83d9ec7b9e4dbb73c6f882746efbfb26db7b7d9e9f2fb6dc95a': 'Executor.Exchange',
    '0xd6d4f5681c246c9f42c203e287975af1601f8df8035a9251f79aab5c8f09e2f8': 'KyberSwap.Swapped',
    '0xddac40937f35385a34f721af292e5a83fc5b840f722bff57c2fc71adba708c48': 'Router.Exchange',
    '0x095e66fa4dd6a6f7b43fb8444a7bd0edb870508c7abf639bc216efb0bcff9779': 'ClientData',
    '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67': 'UniV3.Swap',
    '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822': 'UniV2.Swap',
    '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925': 'Approval',
    '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140': 'Curve.TokenExchange',
  };
  for (const log of receipt.logs) {
    const name = knownTopics[log.topics[0]] || log.topics[0]?.slice(0, 18) + '..';
    console.log(`  [${log.index}] ${name.padEnd(22)} emitter=${log.address.slice(0, 14)}..`);
  }
}
