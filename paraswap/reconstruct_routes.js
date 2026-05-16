import { readFileSync } from 'fs';

// Load the Transfer-only data
const transferFile = process.argv[2] || (() => {
  const { readdirSync } = require('fs');
  const dir = './output/paraswap';
  const files = readdirSync(dir).filter(f => f.startsWith('paraswap_transfers_')).sort();
  return dir + '/' + files[files.length - 1];
})();

const raw = JSON.parse(readFileSync(transferFile, 'utf8'));
console.log(`Loaded: ${raw.txCount} txs from ${raw.chain} (blocks ${raw.fromBlock}..${raw.toBlock})\n`);

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';
const EXECUTOR_01 = '0x000010036c0190e009a000d0fc3541100a07380a';
const EXECUTOR_02 = '0x00c600b30fb0400701010f4b080409018b9006e0';
const EXECUTOR_03 = '0xa000b020c290d000020aac04026b5306d60050f0';
const ALLOWANCE_HOLDER = '0x0000000000001ff3684f28c67538d4d072c22734';
const WETH = raw.weth?.toLowerCase();

const SYSTEM_ADDRS = new Set([
  AUGUSTUS_V6, EXECUTOR_01, EXECUTOR_02, EXECUTOR_03, ALLOWANCE_HOLDER,
]);

function isSystem(addr) {
  return SYSTEM_ADDRS.has(addr);
}

/**
 * Reconstruct swap route from Transfer events only.
 *
 * Strategy:
 * 1. Identify user: the non-system address that sends tokens INTO the system
 * 2. Identify input: first Transfer from user/AllowanceHolder to system
 * 3. Identify output: last Transfer from system to user
 * 4. Identify pool hops: Transfers between system and external addresses
 *    that are NOT the user. Each external address is a pool/MM.
 *    Pair up: system→pool (tokenIn) + pool→system (tokenOut) = one hop
 */
function reconstructFromTransfersOnly(txHash, transfers) {
  const result = {
    txHash,
    status: 'unknown',
    inputToken: null, inputAmount: null,
    outputToken: null, outputAmount: null,
    user: null,
    hops: [],
    hopCount: 0,
    transferCount: transfers.length,
  };

  if (transfers.length === 0) {
    result.status = 'no_transfers';
    return result;
  }

  // Filter out WETH deposit/withdrawal pseudo-transfers for now
  const erc20Transfers = transfers.filter(t => !t.isWethDeposit && !t.isWethWithdrawal);

  // Find user: non-system address that sends tokens TO a system address
  const senders = new Set();
  const receivers = new Set();
  for (const t of erc20Transfers) {
    if (!isSystem(t.from) && isSystem(t.to)) senders.add(t.from);
    if (isSystem(t.from) && !isSystem(t.to)) receivers.add(t.to);
  }

  // User is the sender who also receives (round-trip). If none, take the first sender.
  let user = [...senders].find(s => receivers.has(s)) || [...senders][0];
  if (!user && receivers.size > 0) user = [...receivers][0];
  result.user = user;

  if (!user) {
    result.status = 'no_user';
    return result;
  }

  // Input: user/AH → system
  const inputs = erc20Transfers.filter(t =>
    (t.from === user || t.from === ALLOWANCE_HOLDER) && isSystem(t.to)
  );
  // Output: system → user
  const outputs = erc20Transfers.filter(t =>
    isSystem(t.from) && t.to === user
  );

  if (inputs.length > 0) {
    // Sum by token (multiple inputs of same token = single input)
    const byToken = {};
    for (const t of inputs) {
      if (!byToken[t.token]) byToken[t.token] = 0n;
      byToken[t.token] += BigInt(t.value);
    }
    const tokens = Object.keys(byToken);
    result.inputToken = tokens[0];
    result.inputAmount = byToken[tokens[0]].toString();
  }

  if (outputs.length > 0) {
    const byToken = {};
    for (const t of outputs) {
      if (!byToken[t.token]) byToken[t.token] = 0n;
      byToken[t.token] += BigInt(t.value);
    }
    const tokens = Object.keys(byToken);
    result.outputToken = tokens[0];
    result.outputAmount = byToken[tokens[0]].toString();
  }

  // Hops: system ↔ external (non-user) addresses = pool interactions
  // Group transfers by external address (pool)
  const poolInteractions = {};
  for (const t of erc20Transfers) {
    // system → pool (sending tokenIn to pool)
    if (isSystem(t.from) && !isSystem(t.to) && t.to !== user) {
      const pool = t.to;
      if (!poolInteractions[pool]) poolInteractions[pool] = { sent: [], received: [] };
      poolInteractions[pool].sent.push(t);
    }
    // pool → system (receiving tokenOut from pool)
    if (!isSystem(t.from) && isSystem(t.to) && t.from !== user && t.from !== ALLOWANCE_HOLDER) {
      const pool = t.from;
      if (!poolInteractions[pool]) poolInteractions[pool] = { sent: [], received: [] };
      poolInteractions[pool].received.push(t);
    }
  }

  // Build hops: pair sent+received per pool
  const hops = [];
  for (const [pool, { sent, received }] of Object.entries(poolInteractions)) {
    if (sent.length === 0 && received.length === 0) continue;

    // Each (sent, received) pair at this pool = one hop
    const numHops = Math.max(sent.length, received.length);
    for (let i = 0; i < numHops; i++) {
      const s = sent[i];
      const r = received[i];
      hops.push({
        pool,
        tokenIn: s?.token || null,
        amountIn: s?.value?.toString() || null,
        tokenOut: r?.token || null,
        amountOut: r?.value?.toString() || null,
        logIndex: Math.min(s?.logIndex ?? 999999, r?.logIndex ?? 999999),
      });
    }
  }

  hops.sort((a, b) => a.logIndex - b.logIndex);
  result.hops = hops;
  result.hopCount = hops.length;

  // Classify
  if (!result.inputToken && !result.outputToken) {
    result.status = 'no_io';
  } else if (!result.inputToken) {
    result.status = 'no_input';
  } else if (!result.outputToken) {
    result.status = 'no_output';
  } else if (hops.length === 0) {
    result.status = 'io_only';
  } else {
    const allHopsResolved = hops.every(h => h.tokenIn && h.tokenOut);
    if (allHopsResolved) {
      result.status = 'full';
    } else {
      result.status = 'partial_hops';
    }
  }

  return result;
}

/**
 * Validate route: do the hops form a connected path from inputToken to outputToken?
 */
function validateRoute(r) {
  if (r.status !== 'full' || r.hops.length === 0) return { valid: false, reason: r.status };

  // Check: first hop's tokenIn should match inputToken
  const firstHopIn = r.hops[0].tokenIn;
  const lastHopOut = r.hops[r.hops.length - 1].tokenOut;

  const inputMatch = firstHopIn === r.inputToken;
  const outputMatch = lastHopOut === r.outputToken;

  // Check sequential connectivity: hop[i].tokenOut === hop[i+1].tokenIn
  let connected = true;
  for (let i = 0; i < r.hops.length - 1; i++) {
    if (r.hops[i].tokenOut !== r.hops[i + 1].tokenIn) {
      connected = false;
      break;
    }
  }

  if (inputMatch && outputMatch && connected) return { valid: true };

  // It might be a split route (parallel, not sequential)
  const allSameIn = r.hops.every(h => h.tokenIn === r.inputToken);
  const allSameOut = r.hops.every(h => h.tokenOut === r.outputToken);
  if (allSameIn && allSameOut) return { valid: true, type: 'split' };

  return {
    valid: false,
    reason: `inputMatch=${inputMatch} outputMatch=${outputMatch} connected=${connected}`,
  };
}

// =====================================================
// Run reconstruction
// =====================================================

const results = [];
for (const [txHash, transfers] of Object.entries(raw.transfersByTx)) {
  const parsed = transfers.map(t => ({
    ...t,
    value: BigInt(t.value),
  }));
  const r = reconstructFromTransfersOnly(txHash, parsed);
  r.validation = validateRoute(r);
  results.push(r);
}

// =====================================================
// Report: Transfer-only reconstruction
// =====================================================

console.log('=== TRANSFER-ONLY ROUTE RECONSTRUCTION ===\n');

const statusCounts = {};
for (const r of results) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;

console.log('Status distribution:');
for (const [k, v] of Object.entries(statusCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(20)} ${String(v).padStart(5)} (${(v / results.length * 100).toFixed(1)}%)`);
}

const full = results.filter(r => r.status === 'full');
const validated = full.filter(r => r.validation.valid);
const splits = validated.filter(r => r.validation.type === 'split');

console.log(`\nReconstruction success rates:`);
console.log(`  Total txs:           ${results.length}`);
console.log(`  Input+Output found:  ${results.filter(r => r.inputToken && r.outputToken).length} (${(results.filter(r => r.inputToken && r.outputToken).length / results.length * 100).toFixed(1)}%)`);
console.log(`  Full hops resolved:  ${full.length} (${(full.length / results.length * 100).toFixed(1)}%)`);
console.log(`  Route validated:     ${validated.length} (${(validated.length / results.length * 100).toFixed(1)}%)`);
console.log(`    of which splits:   ${splits.length}`);

// Hop count distribution
const hopCounts = {};
for (const r of results) hopCounts[r.hopCount] = (hopCounts[r.hopCount] || 0) + 1;
console.log('\nHop count distribution:');
for (const [k, v] of Object.entries(hopCounts).sort((a, b) => Number(a[0]) - Number(b[0]))) {
  console.log(`  ${k} hops: ${v}`);
}

// Failure analysis
const failures = results.filter(r => r.status !== 'full');
console.log(`\nFailure analysis (${failures.length} txs):`);
const failBuckets = {
  'no_output (likely native ETH out)': failures.filter(r => r.status === 'no_output').length,
  'io_only (no pool hops found)': failures.filter(r => r.status === 'io_only').length,
  'no_input (likely native ETH in)': failures.filter(r => r.status === 'no_input').length,
  'partial_hops (some hops missing token)': failures.filter(r => r.status === 'partial_hops').length,
  'no_io': failures.filter(r => r.status === 'no_io').length,
  'no_transfers': failures.filter(r => r.status === 'no_transfers').length,
  'no_user': failures.filter(r => r.status === 'no_user').length,
};
for (const [k, v] of Object.entries(failBuckets)) {
  if (v > 0) console.log(`  ${k}: ${v}`);
}

// Validation failure analysis
const fullButInvalid = full.filter(r => !r.validation.valid);
console.log(`\nFull but invalid routes: ${fullButInvalid.length}`);
if (fullButInvalid.length > 0) {
  const reasons = {};
  for (const r of fullButInvalid) {
    const reason = r.validation.reason || 'unknown';
    reasons[reason] = (reasons[reason] || 0) + 1;
  }
  for (const [k, v] of Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 5)) {
    console.log(`  ${k}: ${v}`);
  }
}

// Show a few examples per status
console.log('\n=== EXAMPLES ===');
for (const status of ['full', 'io_only', 'no_output', 'partial_hops']) {
  const examples = results.filter(r => r.status === status).slice(0, 2);
  if (examples.length === 0) continue;
  console.log(`\n--- ${status} ---`);
  for (const r of examples) {
    console.log(`  tx: ${r.txHash.slice(0, 20)}.. transfers=${r.transferCount} hops=${r.hopCount}`);
    console.log(`  input:  ${r.inputToken?.slice(0, 14) || 'NONE'}.. amount=${r.inputAmount?.slice(0, 15) || '?'}`);
    console.log(`  output: ${r.outputToken?.slice(0, 14) || 'NONE'}.. amount=${r.outputAmount?.slice(0, 15) || '?'}`);
    for (const h of r.hops.slice(0, 4)) {
      console.log(`    hop: ${h.tokenIn?.slice(0, 10) || '?'}→${h.tokenOut?.slice(0, 10) || '?'} pool=${h.pool.slice(0, 14)}.. in=${h.amountIn?.slice(0, 12) || '?'} out=${h.amountOut?.slice(0, 12) || '?'}`);
    }
    if (r.validation && !r.validation.valid) console.log(`  validation: ${r.validation.reason}`);
  }
}

// =====================================================
// Now try with Swap event data if available
// =====================================================

const eventsFile = process.argv[3];
if (eventsFile) {
  console.log(`\n\n${'='.repeat(70)}`);
  console.log('=== TRANSFER + SWAP EVENT RECONSTRUCTION ===');
  console.log(`Loading swap events from ${eventsFile}\n`);

  const eventsData = JSON.parse(readFileSync(eventsFile, 'utf8'));

  // Index swap events by txHash
  const swapEventsByTx = {};
  for (const [eventType, data] of Object.entries(eventsData.events)) {
    if (!data.paraswap) continue;
    for (const log of data.paraswap) {
      if (!swapEventsByTx[log.transactionHash]) swapEventsByTx[log.transactionHash] = [];
      swapEventsByTx[log.transactionHash].push({ ...log, eventType });
    }
  }

  // For each "io_only" or "partial_hops" tx, check if swap events fill the gap
  let improvedCount = 0;
  let totalWithEvents = 0;

  const enhancedResults = results.map(r => {
    const swapEvents = swapEventsByTx[r.txHash];
    if (!swapEvents || swapEvents.length === 0) return { ...r, enhanced: false };

    totalWithEvents++;
    const dexEvents = swapEvents.filter(e =>
      e.eventType !== 'TransferToAugustus' &&
      e.eventType !== 'TransferFromAugustus' &&
      e.eventType !== 'WETHDeposit' &&
      e.eventType !== 'WETHWithdrawal'
    );

    if (dexEvents.length === 0) return { ...r, enhanced: false };

    const enhanced = { ...r, enhanced: true, dexEventCount: dexEvents.length, dexEventTypes: [...new Set(dexEvents.map(e => e.eventType))] };

    // If we have hops from transfers AND matching dex events, we can confirm pool identity
    if (r.hops.length > 0) {
      for (const hop of enhanced.hops) {
        const matchingEvent = dexEvents.find(e =>
          e.address.toLowerCase() === hop.pool.toLowerCase()
        );
        if (matchingEvent) {
          hop.confirmedProtocol = matchingEvent.eventType;
        }
      }
    }

    // If no hops from transfers, try to build from dex events
    if (r.status === 'io_only' || r.status === 'partial_hops') {
      if (dexEvents.length > 0) {
        enhanced.swapEventHops = dexEvents.map(e => ({
          pool: e.address,
          protocol: e.eventType,
          logIndex: e.logIndex,
        }));
        if (r.inputToken && r.outputToken && dexEvents.length > 0) {
          enhanced.status = 'enhanced_from_events';
          improvedCount++;
        }
      }
    }

    return enhanced;
  });

  // Enhanced status distribution
  const enhancedStatusCounts = {};
  for (const r of enhancedResults) enhancedStatusCounts[r.status] = (enhancedStatusCounts[r.status] || 0) + 1;

  console.log('Enhanced status distribution:');
  for (const [k, v] of Object.entries(enhancedStatusCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(25)} ${String(v).padStart(5)} (${(v / enhancedResults.length * 100).toFixed(1)}%)`);
  }

  console.log(`\nTxs with DEX swap events: ${totalWithEvents}`);
  console.log(`Improved by adding events: ${improvedCount}`);

  // Protocol confirmation rate
  let totalHops = 0;
  let confirmedHops = 0;
  for (const r of enhancedResults) {
    for (const h of r.hops || []) {
      totalHops++;
      if (h.confirmedProtocol) confirmedHops++;
    }
  }
  console.log(`\nPool protocol confirmation: ${confirmedHops}/${totalHops} hops (${totalHops > 0 ? (confirmedHops / totalHops * 100).toFixed(1) : 0}%)`);

  // Summary comparison
  const transferOnlyFull = results.filter(r => r.status === 'full').length;
  const enhancedFull = enhancedResults.filter(r => r.status === 'full' || r.status === 'enhanced_from_events').length;

  console.log(`\n=== COMPARISON ===`);
  console.log(`Transfer-only full reconstruction: ${transferOnlyFull}/${results.length} (${(transferOnlyFull / results.length * 100).toFixed(1)}%)`);
  console.log(`With Swap events enhancement:      ${enhancedFull}/${enhancedResults.length} (${(enhancedFull / enhancedResults.length * 100).toFixed(1)}%)`);
}
