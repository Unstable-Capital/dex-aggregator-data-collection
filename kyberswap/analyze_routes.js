import { readFileSync, readdirSync } from 'fs';

const outDir = './output/kyberswap';
const files = readdirSync(outDir).filter(f => f.endsWith('.ndjson')).sort();

const allRecords = [];
for (const f of files) {
  const lines = readFileSync(`${outDir}/${f}`, 'utf8').trim().split('\n');
  for (const line of lines) {
    try { allRecords.push(JSON.parse(line)); } catch {}
  }
}
console.log(`Loaded ${allRecords.length} records from ${files.length} files\n`);

function buildRouteGraph(record) {
  const hops = record.hops || [];
  if (hops.length === 0) return { type: 'empty', graph: null };

  const srcToken = record.swap?.srcToken?.toLowerCase();
  const dstToken = record.swap?.dstToken?.toLowerCase();

  // Build adjacency: group hops by (tokenIn -> tokenOut) edges
  const edges = [];
  for (const h of hops) {
    edges.push({
      tokenIn: h.tokenIn.toLowerCase(),
      tokenOut: h.tokenOut.toLowerCase(),
      tokenInSymbol: h.tokenInSymbol,
      tokenOutSymbol: h.tokenOutSymbol,
      pool: h.pool,
      protocol: h.protocol,
      fee: h.fee,
      amountIn: BigInt(h.amountIn),
      amountOut: BigInt(h.amountOut),
      amountInDisplay: h.amountInDisplay,
      amountOutDisplay: h.amountOutDisplay,
    });
  }

  // Find all unique tokens involved
  const tokens = new Set();
  for (const e of edges) { tokens.add(e.tokenIn); tokens.add(e.tokenOut); }

  // Identify intermediate tokens (not src or dst)
  const intermediates = new Set();
  for (const t of tokens) {
    if (t !== srcToken && t !== dstToken) intermediates.add(t);
  }

  // Group edges by same (tokenIn, tokenOut) pair = parallel splits
  const edgeGroups = {};
  for (const e of edges) {
    const key = `${e.tokenIn}->${e.tokenOut}`;
    if (!edgeGroups[key]) edgeGroups[key] = [];
    edgeGroups[key].push(e);
  }

  // Count parallel vs sequential structure
  const numEdgeGroups = Object.keys(edgeGroups).length;
  const maxParallel = Math.max(...Object.values(edgeGroups).map(g => g.length));
  const hasParallel = maxParallel > 1;
  const numIntermediates = intermediates.size;

  // Classify route structure
  let routeType;

  if (hops.length === 1) {
    routeType = 'DIRECT';
  } else if (numIntermediates === 0 && hasParallel) {
    routeType = 'SPLIT';
  } else if (numIntermediates > 0 && !hasParallel && numEdgeGroups === hops.length) {
    routeType = 'SEQUENTIAL';
  } else if (numIntermediates > 0 && hasParallel) {
    routeType = 'SPLIT_AND_SEQUENTIAL';
  } else if (numIntermediates === 0 && !hasParallel && hops.length > 1) {
    // Multiple hops but same src->dst with different pools (parallel via same pair)
    routeType = 'SPLIT';
  } else {
    routeType = 'COMPLEX';
  }

  // Compute split percentages per edge group
  const splits = {};
  for (const [key, group] of Object.entries(edgeGroups)) {
    if (group.length > 1) {
      const totalIn = group.reduce((s, e) => s + e.amountIn, 0n);
      splits[key] = group.map(e => ({
        pool: e.pool,
        protocol: e.protocol,
        fee: e.fee,
        pct: Number(e.amountIn * 10000n / totalIn) / 100,
        amountIn: e.amountInDisplay,
        amountOut: e.amountOutDisplay,
        tokenInSymbol: e.tokenInSymbol,
        tokenOutSymbol: e.tokenOutSymbol,
      }));
    }
  }

  return {
    type: routeType,
    hopCount: hops.length,
    intermediateTokens: [...intermediates].map(t => {
      const edge = edges.find(e => e.tokenIn === t || e.tokenOut === t);
      return edge?.tokenInSymbol === t ? t : (edges.find(e => e.tokenOut === t)?.tokenOutSymbol || t);
    }),
    intermediateSymbols: [...intermediates].map(t => {
      for (const e of edges) {
        if (e.tokenIn === t) return e.tokenInSymbol;
        if (e.tokenOut === t) return e.tokenOutSymbol;
      }
      return t.slice(0, 10);
    }),
    edgeGroups: numEdgeGroups,
    maxParallel,
    splits,
    edges,
  };
}

// Classify all records
const classified = allRecords.map(r => {
  const graph = buildRouteGraph(r);
  return { ...r, routeGraph: graph };
});

// Count by type
const typeCounts = {};
for (const r of classified) {
  const key = `${r.routeGraph.type}`;
  typeCounts[key] = (typeCounts[key] || 0) + 1;
}

console.log('=== Route Structure Distribution ===');
for (const [k, v] of Object.entries(typeCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v} (${(v / classified.length * 100).toFixed(1)}%)`);
}

// Sub-classify
const subCounts = {};
for (const r of classified) {
  const g = r.routeGraph;
  let sub;
  if (g.type === 'DIRECT') {
    sub = `DIRECT [1 pool]`;
  } else if (g.type === 'SPLIT') {
    sub = `SPLIT [${g.maxParallel}-way]`;
  } else if (g.type === 'SEQUENTIAL') {
    sub = `SEQUENTIAL [${g.hopCount}-hop]`;
  } else if (g.type === 'SPLIT_AND_SEQUENTIAL') {
    sub = `SPLIT+SEQ [${g.hopCount} hops, ${g.maxParallel}-way max split, ${g.intermediateSymbols.length} intermediates]`;
  } else {
    sub = `${g.type} [${g.hopCount} hops]`;
  }
  subCounts[sub] = (subCounts[sub] || 0) + 1;
}
console.log('\n=== Detailed Sub-types ===');
for (const [k, v] of Object.entries(subCounts).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k}: ${v}`);
}

// Show one example of each route type
console.log('\n\n========================================');
console.log('=== EXAMPLES BY ROUTE STRUCTURE ===');
console.log('========================================');

function printExample(label, record) {
  const g = record.routeGraph;
  console.log(`\n--- ${label} ---`);
  console.log(`chain: ${record.chain} | tx: ${record.txHash}`);
  console.log(`${record.swap.spentDisplay} ${record.swap.srcSymbol} → ${record.swap.returnDisplay} ${record.swap.dstSymbol}`);
  console.log(`gas: ${record.gasUsed} | hops: ${g.hopCount} | intermediates: [${g.intermediateSymbols.join(', ')}]`);
  console.log('route:');
  for (const h of record.hops) {
    const fee = h.fee != null ? ` fee=${h.fee}` : '';
    const split = h.splitPct != null ? ` [${h.splitPct}%]` : '';
    console.log(`  ${h.amountInDisplay} ${h.tokenInSymbol} → ${h.amountOutDisplay} ${h.tokenOutSymbol} via ${h.protocol}${fee} pool=${h.pool.slice(0, 14)}..${split}`);
  }

  if (Object.keys(g.splits).length > 0) {
    console.log('splits:');
    for (const [edge, legs] of Object.entries(g.splits)) {
      console.log(`  ${legs[0].tokenInSymbol} → ${legs[0].tokenOutSymbol}:`);
      for (const leg of legs.sort((a, b) => b.pct - a.pct)) {
        console.log(`    ${leg.pct}% via ${leg.protocol}${leg.fee ? ` fee=${leg.fee}` : ''} (${leg.amountIn} → ${leg.amountOut})`);
      }
    }
  }
}

// DIRECT examples: pick different protocols
const directExamples = classified.filter(r => r.routeGraph.type === 'DIRECT');
const directByProto = {};
for (const r of directExamples) {
  const proto = r.hops[0]?.protocol;
  if (!directByProto[proto]) directByProto[proto] = r;
}
for (const [proto, r] of Object.entries(directByProto).slice(0, 3)) {
  printExample(`DIRECT via ${proto}`, r);
}

// SPLIT examples
const splitExamples = classified.filter(r => r.routeGraph.type === 'SPLIT');
const splitByWays = {};
for (const r of splitExamples) {
  const ways = r.routeGraph.maxParallel;
  if (!splitByWays[ways]) splitByWays[ways] = r;
}
for (const [ways, r] of Object.entries(splitByWays)) {
  printExample(`SPLIT ${ways}-way`, r);
}

// SEQUENTIAL examples
const seqExamples = classified.filter(r => r.routeGraph.type === 'SEQUENTIAL');
const seqByHops = {};
for (const r of seqExamples) {
  const hops = r.routeGraph.hopCount;
  if (!seqByHops[hops]) seqByHops[hops] = r;
}
for (const [hops, r] of Object.entries(seqByHops).slice(0, 4)) {
  printExample(`SEQUENTIAL ${hops}-hop`, r);
}

// SPLIT_AND_SEQUENTIAL examples: pick varying complexity
const ssExamples = classified.filter(r => r.routeGraph.type === 'SPLIT_AND_SEQUENTIAL');
const ssByComplexity = {};
for (const r of ssExamples) {
  const key = `${r.routeGraph.hopCount}h_${r.routeGraph.maxParallel}s`;
  if (!ssByComplexity[key]) ssByComplexity[key] = r;
}
const ssKeys = Object.keys(ssByComplexity).sort();
for (const key of ssKeys.slice(0, 6)) {
  const r = ssByComplexity[key];
  printExample(`SPLIT+SEQUENTIAL (${key})`, r);
}

// COMPLEX examples
const complexExamples = classified.filter(r => r.routeGraph.type === 'COMPLEX');
if (complexExamples.length > 0) {
  for (const r of complexExamples.slice(0, 2)) {
    printExample(`COMPLEX`, r);
  }
}

// Summary of what makes good training data
console.log('\n\n========================================');
console.log('=== PROPOSED CATEGORIZATION ===');
console.log('========================================');
console.log(`
Route structures fall into 4 categories:

1. DIRECT (${typeCounts['DIRECT'] || 0} swaps, ${((typeCounts['DIRECT'] || 0) / classified.length * 100).toFixed(0)}%)
   Single pool, no routing decision.
   Input → Pool → Output

2. SPLIT (${typeCounts['SPLIT'] || 0} swaps, ${((typeCounts['SPLIT'] || 0) / classified.length * 100).toFixed(0)}%)
   Same input/output token, split across N pools in parallel.
   Input ─┬─ Pool A (X%) ─┬─ Output
          └─ Pool B (Y%) ─┘

3. SEQUENTIAL (${typeCounts['SEQUENTIAL'] || 0} swaps, ${((typeCounts['SEQUENTIAL'] || 0) / classified.length * 100).toFixed(0)}%)
   Multi-hop chain through intermediate tokens, no splits.
   Input → Pool A → Intermediate → Pool B → Output

4. SPLIT+SEQUENTIAL (${typeCounts['SPLIT_AND_SEQUENTIAL'] || 0} swaps, ${((typeCounts['SPLIT_AND_SEQUENTIAL'] || 0) / classified.length * 100).toFixed(0)}%)
   Combination: splits at one or more stages with sequential hops.
   Input ─┬─ Pool A → Inter1 → Pool C ─┬─ Output
          └─ Pool B ────────────────────┘
`);
