import { readFileSync } from 'fs';
import { decodeTransaction, extractSwapOps, SELECTORS } from './decode.js';

const file = process.argv[2] || (() => {
  const { readdirSync } = require('fs');
  const dir = './output/paraswap';
  return dir + '/' + readdirSync(dir).filter(f => f.startsWith('paraswap_full_')).sort().pop();
})();

const raw = JSON.parse(readFileSync(file, 'utf8'));
console.log(`Loaded ${raw.txCount} txs from ${raw.chain}\n`);

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';
const EXECUTOR_01 = '0x000010036c0190e009a000d0fc3541100a07380a';
const EXECUTOR_02 = '0x00c600b30fb0400701010f4b080409018b9006e0';
const EXECUTOR_03 = '0xa000b020c290d000020aac04026b5306d60050f0';
const ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';
const WETH = raw.weth.toLowerCase();

const SYSTEM = new Set([AUGUSTUS_V6, EXECUTOR_01, EXECUTOR_02, EXECUTOR_03, ALLOWANCE_HOLDER]);
function isSystem(a) { return SYSTEM.has(a.toLowerCase()); }

const TOPIC_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const SWAP_TOPICS = {
  '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67': 'UniV3',
  '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822': 'UniV2',
  '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f': 'UniV4',
  '0x121cb44ee54098b1a04743c487e7460d8dd429b27f88b1f4d4767396e1a59f79': 'AeroCL',
  '0x8b3e96f2b889fa771c53c981b40daf005f63f637f1869f707052d15a3dd97140': 'CurveI128',
  '0xb2e76ae99761dc136e598d4a629bb347eccb9532a5f8bbd72e18467c3c34cc98': 'CurveU256',
  '0x2170c741c41531aec20e7c107c24eecfdd15e69c9bb0a8dd37b1840b9e0b207b': 'BalV2',
};

// ============================================================
// Parse helpers
// ============================================================

function parseTransfers(logs) {
  return logs.filter(l => l.topics[0] === TOPIC_TRANSFER && l.topics.length >= 3 && l.data && l.data.length > 2).map(l => ({
    token: l.address.toLowerCase(),
    from: '0x' + l.topics[1].slice(26).toLowerCase(),
    to: '0x' + l.topics[2].slice(26).toLowerCase(),
    value: BigInt(l.data),
    logIndex: l.logIndex,
  }));
}

function parseSwapEvents(logs) {
  return logs.filter(l => SWAP_TOPICS[l.topics[0]]).map(l => ({
    protocol: SWAP_TOPICS[l.topics[0]],
    pool: l.address.toLowerCase(),
    logIndex: l.logIndex,
    data: l.data,
    topics: l.topics,
  }));
}

// ============================================================
// Method A: Receipt (Transfer events only)
// ============================================================

function reconstructTransferOnly(logs, txFrom) {
  const transfers = parseTransfers(logs);
  if (transfers.length === 0) return { status: 'no_transfers', hops: [] };

  const user = txFrom.toLowerCase();

  // Input: user/AH → system
  const inputs = transfers.filter(t =>
    (t.from === user || t.from === ALLOWANCE_HOLDER) && isSystem(t.to)
  );
  // Output: system → user
  const outputs = transfers.filter(t =>
    isSystem(t.from) && t.to === user
  );

  const inputToken = inputs.length > 0 ? inputs[0].token : null;
  const outputToken = outputs.length > 0 ? outputs[0].token : null;

  // Pool hops: system ↔ external non-user addresses
  const poolInteractions = {};
  for (const t of transfers) {
    if (isSystem(t.from) && !isSystem(t.to) && t.to !== user) {
      const pool = t.to;
      if (!poolInteractions[pool]) poolInteractions[pool] = { sent: [], received: [] };
      poolInteractions[pool].sent.push(t);
    }
    if (!isSystem(t.from) && isSystem(t.to) && t.from !== user && t.from !== ALLOWANCE_HOLDER) {
      const pool = t.from;
      if (!poolInteractions[pool]) poolInteractions[pool] = { sent: [], received: [] };
      poolInteractions[pool].received.push(t);
    }
  }

  const hops = [];
  for (const [pool, { sent, received }] of Object.entries(poolInteractions)) {
    const n = Math.max(sent.length, received.length);
    for (let i = 0; i < n; i++) {
      hops.push({
        pool,
        tokenIn: sent[i]?.token || null,
        amountIn: sent[i]?.value?.toString() || null,
        tokenOut: received[i]?.token || null,
        amountOut: received[i]?.value?.toString() || null,
        logIndex: Math.min(sent[i]?.logIndex ?? 999999, received[i]?.logIndex ?? 999999),
      });
    }
  }
  hops.sort((a, b) => a.logIndex - b.logIndex);

  const allResolved = hops.length > 0 && hops.every(h => h.tokenIn && h.tokenOut);
  return {
    status: !inputToken && !outputToken ? 'no_io'
      : !inputToken ? 'no_input' : !outputToken ? 'no_output'
      : hops.length === 0 ? 'io_only'
      : allResolved ? 'full' : 'partial',
    inputToken, outputToken, hops,
  };
}

// ============================================================
// Method B: Receipt (Transfer + Swap events)
// ============================================================

function reconstructTransferPlusSwap(logs, txFrom) {
  const base = reconstructTransferOnly(logs, txFrom);
  const swapEvents = parseSwapEvents(logs);

  if (swapEvents.length === 0) return { ...base, method: 'B_no_swaps' };

  // For each hop, try to confirm protocol from swap events at same pool
  for (const hop of base.hops) {
    const match = swapEvents.find(e => e.pool === hop.pool);
    if (match) hop.protocol = match.protocol;
  }

  // For hops with missing tokenIn/tokenOut, try to resolve from swap event data
  // UniV3/AeroCL: signed amount0/amount1 — direction tells us which token is in/out
  // But we need pool.token0()/token1() to map amount0→token. Skip for now (needs RPC).

  // For "io_only" cases (no pool hops from transfers), create hops from swap events
  if (base.status === 'io_only' && swapEvents.length > 0) {
    base.hops = swapEvents.map(e => ({
      pool: e.pool,
      protocol: e.protocol,
      tokenIn: null, tokenOut: null,
      amountIn: null, amountOut: null,
      logIndex: e.logIndex,
    }));
    base.status = 'swap_events_only';
  }

  // For "partial" cases, check if swap events fill missing pools
  if (base.status === 'partial') {
    const hopPools = new Set(base.hops.map(h => h.pool));
    const unmatched = swapEvents.filter(e => !hopPools.has(e.pool));
    if (unmatched.length > 0) {
      for (const e of unmatched) {
        base.hops.push({
          pool: e.pool, protocol: e.protocol,
          tokenIn: null, tokenOut: null,
          amountIn: null, amountOut: null,
          logIndex: e.logIndex,
        });
      }
      base.hops.sort((a, b) => a.logIndex - b.logIndex);
    }

    // Re-check: if we now have all pools identified (even without amounts), mark improved
    const allHavePool = base.hops.every(h => h.pool);
    if (allHavePool && base.hops.length > 0) {
      const allResolved = base.hops.every(h => h.tokenIn && h.tokenOut);
      base.status = allResolved ? 'full' : 'partial_with_pools';
    }
  }

  return base;
}

// ============================================================
// Method C: Calldata only (current approach)
// ============================================================

function reconstructCalldata(calldata) {
  if (!calldata || calldata.length <= 10) return { status: 'no_calldata', hops: [] };

  const selector = calldata.slice(0, 10);
  if (!SELECTORS[selector]) return { status: 'unknown_selector', hops: [] };

  try {
    const decoded = decodeTransaction(calldata);
    if (decoded.decodeError) return { status: 'decode_error', hops: [] };

    const hops = (decoded.swapOps || []).map(s => ({
      pool: s.targetExchange,
      protocol: s.innerFn,
      specialDex: s.specialDex,
      splitPercentage: s.splitPercentage,
    }));

    return {
      status: hops.length > 0 ? 'full' : 'no_hops',
      inputToken: decoded.swapData?.srcToken || null,
      outputToken: decoded.swapData?.destToken || null,
      hops,
    };
  } catch {
    return { status: 'exception', hops: [] };
  }
}

// ============================================================
// Method D: Receipt + Calldata combined
// ============================================================

function reconstructCombined(logs, calldata, txFrom) {
  const receiptResult = reconstructTransferPlusSwap(logs, txFrom);
  const calldataResult = reconstructCalldata(calldata);

  // If receipt gives full, use it (has actual amounts)
  if (receiptResult.status === 'full') {
    // Overlay protocol info from calldata if available
    if (calldataResult.hops.length === receiptResult.hops.length) {
      for (let i = 0; i < receiptResult.hops.length; i++) {
        if (!receiptResult.hops[i].protocol && calldataResult.hops[i]?.protocol) {
          receiptResult.hops[i].protocol = calldataResult.hops[i].protocol;
        }
      }
    }
    return { ...receiptResult, source: 'receipt' };
  }

  // If calldata gives full, use it for structure + receipt for I/O amounts
  if (calldataResult.status === 'full') {
    return {
      status: 'full',
      inputToken: calldataResult.inputToken || receiptResult.inputToken,
      outputToken: calldataResult.outputToken || receiptResult.outputToken,
      hops: calldataResult.hops,
      source: 'calldata',
    };
  }

  // Both partial — merge
  const mergedHops = receiptResult.hops.length >= calldataResult.hops.length
    ? receiptResult.hops : calldataResult.hops;

  return {
    status: receiptResult.status === 'no_io' && calldataResult.status === 'no_calldata'
      ? 'both_failed' : 'merged_partial',
    inputToken: receiptResult.inputToken || calldataResult.inputToken,
    outputToken: receiptResult.outputToken || calldataResult.outputToken,
    hops: mergedHops,
    source: 'merged',
  };
}

// ============================================================
// Run all methods on every tx
// ============================================================

const methodStats = {
  A: { full: 0, partial: 0, other: 0, details: {} },
  B: { full: 0, partial: 0, other: 0, details: {} },
  C: { full: 0, partial: 0, other: 0, details: {} },
  D: { full: 0, partial: 0, other: 0, details: {} },
};

let totalTxs = 0;

for (const [txHash, data] of Object.entries(raw.txs)) {
  totalTxs++;

  const rA = reconstructTransferOnly(data.logs, data.from);
  const rB = reconstructTransferPlusSwap(data.logs, data.from);
  const rC = reconstructCalldata(data.calldata);
  const rD = reconstructCombined(data.logs, data.calldata, data.from);

  for (const [method, result] of [['A', rA], ['B', rB], ['C', rC], ['D', rD]]) {
    const s = methodStats[method];
    if (result.status === 'full') s.full++;
    else if (result.status.includes('partial')) s.partial++;
    else s.other++;
    s.details[result.status] = (s.details[result.status] || 0) + 1;
  }
}

// ============================================================
// Report
// ============================================================

console.log(`=== ROUTE RECONSTRUCTION COMPARISON (${totalTxs} txs) ===\n`);

console.log('Method                              Full       Partial    Other      Full%');
console.log('-'.repeat(80));

const methods = [
  ['A: Transfer only',                'A'],
  ['B: Transfer + Swap events',       'B'],
  ['C: Calldata only',                'C'],
  ['D: Receipt + Calldata combined',  'D'],
];

for (const [label, key] of methods) {
  const s = methodStats[key];
  const fullPct = (s.full / totalTxs * 100).toFixed(1);
  console.log(`${label.padEnd(36)} ${String(s.full).padStart(6)}     ${String(s.partial).padStart(6)}     ${String(s.other).padStart(6)}     ${fullPct}%`);
}

console.log(`\n--- Detailed status per method ---\n`);
for (const [label, key] of methods) {
  console.log(`${label}:`);
  const s = methodStats[key];
  for (const [status, count] of Object.entries(s.details).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${status.padEnd(25)} ${String(count).padStart(5)} (${(count / totalTxs * 100).toFixed(1)}%)`);
  }
  console.log('');
}

// Credit cost comparison
console.log('=== CREDIT COST COMPARISON ===\n');
console.log('Method                              Credits/tx   24h Base cost    Full%    Credits per full route');
console.log('-'.repeat(95));

const costScenarios = [
  ['A: Transfer only (getLogs)',        46000 / totalTxs, 46000, methodStats.A.full],
  ['B: Transfer + Swap (getLogs)',      155000 / totalTxs, 155000, methodStats.B.full],
  ['C: Calldata only (getTx)',          80, totalTxs * 80, methodStats.C.full],
  ['  C batched (getTx batch)',         80, totalTxs * 80, methodStats.C.full],
  ['D: Receipt + Calldata (both)',      160, totalTxs * 160, methodStats.D.full],
  ['E: Receipt only (getReceipt)',      80, totalTxs * 80, methodStats.B.full], // same resolution as B but via receipt
  ['  E batched (getReceipt batch)',    80, totalTxs * 80, methodStats.B.full],
];

for (const [label, perTx, total, fullCount] of costScenarios) {
  const fullPct = (fullCount / totalTxs * 100).toFixed(1);
  const perFull = fullCount > 0 ? (total / fullCount).toFixed(0) : 'N/A';
  console.log(`${label.padEnd(36)} ${String(perTx.toFixed(0)).padStart(8)}     ${String(total.toLocaleString()).padStart(12)}   ${fullPct.padStart(6)}%    ${String(perFull).padStart(8)}`);
}

console.log(`
Note: Methods A/B use getLogs (no per-tx cost, but broad queries).
      Methods C/D/E use per-tx RPC calls (80 credits each).
      Method E is Receipt-only — same data as B but via getTransactionReceipt per tx.
      "Credits per full route" = total credits / fully-resolved routes (efficiency metric).
`);
