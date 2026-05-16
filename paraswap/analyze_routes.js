import { readFileSync, readdirSync } from 'fs';
import { config } from 'dotenv';
import { ethers } from 'ethers';
import { decodeTransaction, decodeExecutorBytecode, extractSwapOps, SELECTORS, AUGUSTUS_V6, AUGUSTUS_V6_ABI } from './decode.js';

config({ path: './.env' });

const RPC_BY_CHAIN = {
  mainnet: process.env.RPC_URL_MAINNET,
  base: process.env.RPC_URL_BASE,
  arbitrum: process.env.RPC_URL_ARBITRUM,
};

// Load collected records
const outDir = './output/paraswap';
const files = readdirSync(outDir).filter(f => f.endsWith('.ndjson')).sort();
const fileArg = process.argv[2];
const latest = fileArg || files[files.length - 1];
console.log(`Loading ${latest}\n`);

const lines = readFileSync(`${outDir}/${latest}`, 'utf8').trim().split('\n');
const records = lines.map(l => JSON.parse(l));

// Token cache for enrichment
const tokenCache = {};
try {
  Object.assign(tokenCache, JSON.parse(readFileSync('./cache/tokens.json', 'utf8')));
} catch {}

const CHAIN_IDS = { mainnet: 1, base: 8453, arbitrum: 42161 };

function tokenSymbol(addr, chain) {
  if (!addr) return '?';
  const a = addr.toLowerCase();
  if (a === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') return 'ETH';
  const chainId = CHAIN_IDS[chain] || 1;
  const key = `${chainId}:${a}`;
  const key1 = `1:${a}`;
  return tokenCache[key]?.symbol || tokenCache[key1]?.symbol || addr.slice(0, 10) + '..';
}

function formatAmount(amount, addr, chain) {
  if (!amount) return '?';
  const a = (addr || '').toLowerCase();
  if (a === '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee') {
    return ethers.formatEther(amount);
  }
  const chainId = CHAIN_IDS[chain] || 1;
  const key = `${chainId}:${a}`;
  const key1 = `1:${a}`;
  const decimals = tokenCache[key]?.decimals || tokenCache[key1]?.decimals || 18;
  return ethers.formatUnits(amount, decimals);
}

// ========================================================
// Classify routes
// ========================================================

function classifyRoute(record) {
  const hops = record.hops || [];
  const isExecutor = !!record.executor;
  const isDirect = !!record.directDex;

  if (isDirect) return 'DIRECT_DEX';
  if (hops.length === 0) return 'EXECUTOR_UNKNOWN'; // couldn't decode
  if (hops.length === 1) {
    if (hops[0].splitPercentage != null) return 'SPLIT';
    return 'SINGLE_POOL';
  }

  const hasSplits = hops.some(h => h.splitPercentage != null);
  if (hasSplits) return 'SPLIT_SEQUENTIAL';

  return 'SEQUENTIAL';
}

// Classify all
for (const r of records) {
  r.routeType = classifyRoute(r);
}

// Count
const typeCounts = {};
for (const r of records) {
  typeCounts[r.routeType] = (typeCounts[r.routeType] || 0) + 1;
}

console.log('=== Route Type Distribution ===');
for (const [k, v] of Object.entries(typeCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(25)} ${v} (${(v / records.length * 100).toFixed(0)}%)`);
}

// ========================================================
// For each route type, fetch a sample tx's raw calldata
// ========================================================

const providerCache = {};
function getProvider(chain) {
  if (!providerCache[chain]) {
    providerCache[chain] = new ethers.JsonRpcProvider(RPC_BY_CHAIN[chain] || RPC_BY_CHAIN.mainnet);
  }
  return providerCache[chain];
}

async function fetchAndDecodeFullTx(record) {
  const provider = getProvider(record.chain);
  const tx = await provider.getTransaction(record.txHash);
  if (!tx) return null;

  const decoded = decodeTransaction(tx.data);
  return { tx, decoded, rawCalldata: tx.data };
}

function printCalldata(label, data, maxBytes = 200) {
  const hex = data.replace('0x', '');
  const totalBytes = hex.length / 2;
  const showBytes = Math.min(totalBytes, maxBytes);
  const showHex = hex.slice(0, showBytes * 2);

  // Format as rows of 32 bytes
  const rows = [];
  for (let i = 0; i < showHex.length; i += 64) {
    const row = showHex.slice(i, i + 64);
    const offset = i / 2;
    rows.push(`    ${offset.toString().padStart(4)}  ${row}`);
  }
  console.log(`  ${label} (${totalBytes} bytes):`);
  for (const row of rows) console.log(row);
  if (totalBytes > maxBytes) console.log(`    ... (${totalBytes - maxBytes} more bytes)`);
}

function printDecodedOutput(decoded, record) {
  const chain = record.chain || 'mainnet';
  if (decoded.swapData) {
    const s = decoded.swapData;
    console.log(`  Decoded swap:`);
    console.log(`    srcToken:    ${s.srcToken} (${tokenSymbol(s.srcToken, chain)})`);
    console.log(`    destToken:   ${s.destToken} (${tokenSymbol(s.destToken, chain)})`);
    console.log(`    fromAmount:  ${s.fromAmount} (${formatAmount(s.fromAmount, s.srcToken, chain)} ${tokenSymbol(s.srcToken, chain)})`);
    console.log(`    toAmount:    ${s.toAmount} (${formatAmount(s.toAmount, s.destToken, chain)} ${tokenSymbol(s.destToken, chain)})`);
    if (s.quotedAmount) {
      console.log(`    quotedAmt:   ${s.quotedAmount}`);
    }
    if (s.beneficiary && s.beneficiary !== ethers.ZeroAddress) {
      console.log(`    beneficiary: ${s.beneficiary}`);
    }
  }

  if (decoded.executor) {
    console.log(`  Executor: ${decoded.executor}`);
  }

  if (decoded.directDex) {
    console.log(`  Direct DEX: ${decoded.directDex}`);
  }

  if (decoded.allOps) {
    console.log(`  Executor operations (${decoded.allOps.length}):`);
    for (let i = 0; i < decoded.allOps.length; i++) {
      const op = decoded.allOps[i];
      const label = op.isSwapOp ? 'SWAP' :
        op.isVerticalBranching ? 'BRANCH' :
        op.isApprove ? 'APPROVE' :
        op.isTransfer ? 'TRANSFER' :
        op.isWethDeposit ? 'WETH_WRAP' :
        op.isWethWithdraw ? 'WETH_UNWRAP' :
        op.isSendNative ? 'SEND_NATIVE' : op.innerFn;

      console.log(`    [${i}] ${label.padEnd(14)} target=${op.targetAddress.slice(0, 14)}.. fn=${op.innerFn.padEnd(24)} specialDex=${op.specialDexName} flag=${op.flag}`);

      if (op.isSwapOp) {
        console.log(`        calldataLen=${(op.dexCalldata.length - 2) / 2}B fromAmountPos=${op.fromAmountPos} destTokenPos=${op.destTokenPos} returnAmountPos=${op.returnAmountPos}`);
      }

      if (op.isVerticalBranching && op.subOps) {
        for (const branch of op.subOps) {
          const swapOps = extractSwapOps(branch.ops);
          console.log(`        └─ ${branch.percentage}%: ${branch.ops.length} ops (${swapOps.length} swaps)`);
          for (const s of swapOps) {
            console.log(`           ${s.innerFn.padEnd(24)} → ${s.targetExchange.slice(0, 14)}..`);
          }
        }
      }
    }
  }

  if (decoded.swapOps && decoded.swapOps.length > 0) {
    console.log(`  Extracted route (${decoded.swapOps.length} swap hops):`);
    for (let i = 0; i < decoded.swapOps.length; i++) {
      const s = decoded.swapOps[i];
      const pct = s.splitPercentage != null ? ` [${s.splitPercentage}%]` : '';
      console.log(`    hop[${i}]: ${s.innerFn.padEnd(24)} → ${s.targetExchange}${pct}`);
    }
  }
}

// ========================================================
// Print samples for each route type
// ========================================================

const routeTypes = ['DIRECT_DEX', 'SINGLE_POOL', 'SEQUENTIAL', 'SPLIT', 'SPLIT_SEQUENTIAL', 'EXECUTOR_UNKNOWN'];

for (const routeType of routeTypes) {
  const candidates = records.filter(r => r.routeType === routeType);
  if (candidates.length === 0) continue;

  console.log(`\n${'#'.repeat(80)}`);
  console.log(`# ROUTE TYPE: ${routeType} (${candidates.length} txs)`);
  console.log(`${'#'.repeat(80)}`);

  // Pick the most interesting example (prefer multi-hop, different target exchanges)
  let pick = candidates[0];
  if (routeType === 'SEQUENTIAL') {
    // Pick one with the most hops
    pick = candidates.sort((a, b) => (b.hops?.length || 0) - (a.hops?.length || 0))[0];
  }
  if (routeType === 'DIRECT_DEX') {
    // Show multiple subtypes
    const byDex = {};
    for (const r of candidates) {
      const dex = r.directDex || r.hops?.[0]?.innerFn || '?';
      if (!byDex[dex]) byDex[dex] = r;
    }
    const picks = Object.values(byDex).slice(0, 3);
    for (const p of picks) {
      console.log(`\n--- Direct DEX: ${p.directDex || '?'} ---`);
      console.log(`TX: ${p.txHash}`);

      const full = await fetchAndDecodeFullTx(p);
      if (!full) { console.log('  (tx not found)'); continue; }

      printCalldata('INPUT (raw calldata)', full.rawCalldata, 256);
      console.log('');
      printDecodedOutput(full.decoded, p);
    }
    continue;
  }

  console.log(`\nTX: ${pick.txHash}`);
  const full = await fetchAndDecodeFullTx(pick);
  if (!full) { console.log('  (tx not found)'); continue; }

  printCalldata('INPUT (raw calldata)', full.rawCalldata, 320);
  console.log('');
  printDecodedOutput(full.decoded, pick);

  // If SEQUENTIAL, also show a second example with different characteristics
  if (routeType === 'SEQUENTIAL' && candidates.length > 1) {
    const pick2 = candidates.find(r =>
      r.txHash !== pick.txHash &&
      (r.hops?.length || 0) >= 2 &&
      r.hops?.some(h => h.innerFn !== pick.hops?.[0]?.innerFn)
    ) || candidates[1];

    console.log(`\n--- Second example ---`);
    console.log(`TX: ${pick2.txHash}`);
    const full2 = await fetchAndDecodeFullTx(pick2);
    if (full2) {
      printCalldata('INPUT (raw calldata)', full2.rawCalldata, 256);
      console.log('');
      printDecodedOutput(full2.decoded, pick2);
    }
  }
}

// ========================================================
// Summary table
// ========================================================
console.log(`\n${'='.repeat(80)}`);
console.log('=== ROUTE TYPE SUMMARY ===');
console.log(`${'='.repeat(80)}\n`);

console.log('Type                    Count   %     Avg Hops  Description');
console.log('-'.repeat(90));
for (const routeType of routeTypes) {
  const group = records.filter(r => r.routeType === routeType);
  if (group.length === 0) continue;
  const avgHops = (group.reduce((s, r) => s + (r.hops?.length || 0), 0) / group.length).toFixed(1);
  const pct = (group.length / records.length * 100).toFixed(0);

  const descriptions = {
    'DIRECT_DEX': 'Single-DEX, no executor — direct call to UniV2/V3/Curve/Balancer',
    'SINGLE_POOL': 'Single swap via executor — one DEX pool, with approve/wrap logic',
    'SEQUENTIAL': 'Multi-hop chain — A→B→C through different pools sequentially',
    'SPLIT': 'Split across pools — same pair split N-way for better pricing',
    'SPLIT_SEQUENTIAL': 'Split + sequential — combination of splits and multi-hop',
    'EXECUTOR_UNKNOWN': 'Executor-based but bytecode format not decoded (newer executor)',
  };

  console.log(`${routeType.padEnd(24)} ${String(group.length).padStart(5)}  ${pct.padStart(3)}%    ${avgHops.padStart(4)}      ${descriptions[routeType] || ''}`);
}

// Sub-analysis of target exchanges per route type
console.log('\n--- Target exchange usage per route type ---');
for (const routeType of routeTypes) {
  const group = records.filter(r => r.routeType === routeType);
  if (group.length === 0) continue;

  const fnCounts = {};
  for (const r of group) {
    for (const h of r.hops || []) {
      fnCounts[h.innerFn] = (fnCounts[h.innerFn] || 0) + 1;
    }
  }

  if (Object.keys(fnCounts).length === 0) continue;

  console.log(`\n  ${routeType}:`);
  for (const [k, v] of Object.entries(fnCounts).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    console.log(`    ${k.padEnd(26)} ${v}`);
  }
}
