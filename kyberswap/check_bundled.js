import { readFileSync } from 'fs';

const data = readFileSync('./output/kyberswap/kyberswap_24h_2026-05-01T07-34-36.ndjson', 'utf8');
const lines = data.trim().split('\n');
const records = lines.map(l => JSON.parse(l)).filter(r => r.hops?.length > 0);

// Find txHashes that appear more than once (multiple Swapped events per tx)
const txCounts = {};
for (const r of records) {
  txCounts[r.txHash] = (txCounts[r.txHash] || 0) + 1;
}
const bundled = Object.entries(txCounts).filter(([, c]) => c > 1);

console.log(`Total records: ${records.length}`);
console.log(`Unique txHashes: ${Object.keys(txCounts).length}`);
console.log(`Bundled txHashes (>1 Swapped per tx): ${bundled.length}`);
console.log(`Records in bundled txs: ${bundled.reduce((s, [, c]) => s + c, 0)}`);

// Show examples
console.log('\n=== Bundled tx examples ===');
for (const [txHash, count] of bundled.sort((a, b) => b[1] - a[1]).slice(0, 5)) {
  const txRecords = records.filter(r => r.txHash === txHash);
  console.log(`\ntx: ${txHash} (${count} swaps)`);
  console.log(`chain: ${txRecords[0].chain}`);
  for (const r of txRecords) {
    console.log(`  swap: ${r.swap.spentDisplay} ${r.swap.srcSymbol} → ${r.swap.returnDisplay} ${r.swap.dstSymbol} (${r.hops.length} hops)`);
  }

  // Are the hops identical across all records for this tx?
  const hopSets = txRecords.map(r => r.hops.map(h => h.logIndex).join(','));
  const allSame = hopSets.every(h => h === hopSets[0]);
  console.log(`  hops identical across records: ${allSame}`);
  console.log(`  total hops per record: ${txRecords[0].hops.length}`);

  // Show the actual hops
  if (count <= 3) {
    console.log('  all hops:');
    for (const h of txRecords[0].hops) {
      console.log(`    [${h.logIndex}] ${h.amountInDisplay} ${h.tokenInSymbol} → ${h.amountOutDisplay} ${h.tokenOutSymbol} via ${h.protocol}`);
    }
  }
}

// The apxUSD example specifically
console.log('\n\n=== The 466% INPUT_MISMATCH case ===');
const apx = records.find(r => r.txHash === '0x2a63493d95e354a52de66abe5cf43334545256640b86e421292b1c1684ac37b6');
if (apx) {
  const sameT = records.filter(r => r.txHash === apx.txHash);
  console.log(`tx: ${apx.txHash}`);
  console.log(`${sameT.length} Swapped events in this tx:`);
  for (const r of sameT) {
    console.log(`  ${r.swap.spentDisplay} ${r.swap.srcSymbol} → ${r.swap.returnDisplay} ${r.swap.dstSymbol}`);
  }
  console.log(`\nAll hops (shared across all Swapped events):`);
  for (const h of apx.hops) {
    console.log(`  [${h.logIndex}] ${h.amountInDisplay} ${h.tokenInSymbol} → ${h.amountOutDisplay} ${h.tokenOutSymbol}`);
  }
}
