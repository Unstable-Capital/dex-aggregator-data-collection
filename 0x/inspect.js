import { readFileSync, readdirSync } from 'fs';

const outDir = './output';
const files = readdirSync(outDir).filter(f => f.startsWith('0x_') && f.endsWith('.ndjson')).sort();
const latest = files[files.length - 1];
console.log(`Reading ${latest}`);

const lines = readFileSync(`${outDir}/${latest}`, 'utf8').trim().split('\n');
const records = lines.map(l => JSON.parse(l));

console.log(`Total records: ${records.length}`);

// Per-chain breakdown
const chainCounts = {};
for (const r of records) {
  chainCounts[r.chain] = (chainCounts[r.chain] || 0) + 1;
}
console.log('\n=== Per-chain record counts ===');
for (const [k, v] of Object.entries(chainCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}

// Swap type distribution
const typeCounts = {};
for (const r of records) {
  typeCounts[r.swapType] = (typeCounts[r.swapType] || 0) + 1;
}
console.log('\n=== Swap type distribution (all chains) ===');
for (const [k, v] of Object.entries(typeCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v} (${(100 * v / records.length).toFixed(1)}%)`);
}

// Protocol distribution
const protoCounts = {};
for (const r of records) {
  for (const h of r.hops) {
    protoCounts[h.protocol] = (protoCounts[h.protocol] || 0) + 1;
  }
}
console.log('\n=== Protocol distribution (all hops) ===');
for (const [k, v] of Object.entries(protoCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}

// Token pair frequency
const pairCounts = {};
for (const r of records) {
  const pair = `${r.swap.inputSymbol}/${r.swap.outputSymbol}`;
  pairCounts[pair] = (pairCounts[pair] || 0) + 1;
}
console.log('\n=== Top 20 token pairs ===');
for (const [k, v] of Object.entries(pairCounts).sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log(`  ${k}: ${v}`);
}

// Route complexity stats
const hopStats = records.filter(r => r.hops.length > 0);
const avgHops = hopStats.reduce((s, r) => s + r.hops.length, 0) / hopStats.length;
const maxHops = Math.max(...hopStats.map(r => r.hops.length));
console.log(`\n=== Route complexity ===`);
console.log(`  avg hops (non-zero): ${avgHops.toFixed(2)}`);
console.log(`  max hops: ${maxHops}`);
console.log(`  decoded rate: ${((records.length - typeCounts['no_dex_swaps']) / records.length * 100).toFixed(1)}%`);
console.log(`  fully resolved: ${((records.length - typeCounts['no_dex_swaps'] - Object.entries(typeCounts).filter(([k]) => k.includes('partial')).reduce((s, [, v]) => s + v, 0)) / records.length * 100).toFixed(1)}%`);

// Entrypoint stats
const entryCounts = {};
for (const r of records) {
  entryCounts[r.entrypoint] = (entryCounts[r.entrypoint] || 0) + 1;
}
console.log('\n=== Entrypoint distribution ===');
for (const [k, v] of Object.entries(entryCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v} (${(100 * v / records.length).toFixed(1)}%)`);
}

// Gas stats
const gasVals = records.map(r => Number(r.gasUsed));
gasVals.sort((a, b) => a - b);
console.log('\n=== Gas stats ===');
console.log(`  median: ${gasVals[Math.floor(gasVals.length / 2)]}`);
console.log(`  p95: ${gasVals[Math.floor(gasVals.length * 0.95)]}`);
console.log(`  max: ${gasVals[gasVals.length - 1]}`);

// Multi-protocol routes (routes using >1 protocol)
const multiProto = records.filter(r => {
  const protos = new Set(r.hops.map(h => h.protocol));
  return protos.size > 1;
});
console.log(`\n=== Multi-protocol routes: ${multiProto.length} (${(100 * multiProto.length / records.length).toFixed(1)}%) ===`);
const comboCounts = {};
for (const r of multiProto) {
  const protos = [...new Set(r.hops.map(h => h.protocol))].sort().join('+');
  comboCounts[protos] = (comboCounts[protos] || 0) + 1;
}
for (const [k, v] of Object.entries(comboCounts).sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${k}: ${v}`);
}
