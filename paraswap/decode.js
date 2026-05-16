import { config } from 'dotenv';
import { ethers } from 'ethers';

config({ path: './.env' });

const AUGUSTUS_V6 = '0x6a000f20005980200259b80c5102003040001068';

const KNOWN_INNER_SELECTORS = {
  '0x095ea7b3': 'approve',
  '0xa9059cbb': 'transfer',
  '0xd0e30db0': 'deposit(WETH)',
  '0x2e1a7d4d': 'withdraw(WETH)',
  '0x128acb08': 'UniV3.swap',
  '0x022c0d9f': 'UniV2.swap',
  '0x5c11d795': 'UniV2.swapExactTokensForTokens',
  '0x52bbbe29': 'BalancerV2.swap',
  '0x3df02124': 'Curve.exchange(i128)',
  '0xa6417ed6': 'Curve.exchange_underlying',
  '0x5b41b908': 'Curve.exchange(int128x4)',
  '0xc04b8d59': 'UniV3Router.exactInput',
  '0x394747c5': 'SkyPSM.buyGem',
  '0x8fdfebfa': 'SkyPSM.sellGem',
  '0x0947c2d9': 'Bebop.settle',
  '0x24856bc3': 'Odos.swap',
  '0xce080244': 'Odos.swapCompact',
  '0x00000000': 'fallback',
};

const SPECIAL_DEX_NAMES = {
  0: 'DEFAULT', 1: 'SwaapV2Single', 2: 'BalancerV1', 3: 'MakerPSM',
  4: 'SendNative', 5: 'BalancerV2', 6: 'UniswapV2Fork', 7: 'DystopiaV2Fork',
  8: 'DystopiaV2ForkWithFee', 9: 'AugustusRFQ', 10: 'VerticalBranching',
  11: 'SolidlyV3Buy', 12: 'Dexalot', 13: 'Hashflow',
};

// Build ABI interface with correctly computed selectors
const AUGUSTUS_V6_ABI = new ethers.Interface([
  'function swapExactAmountIn(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData) returns (uint256, uint256, uint256)',
  'function swapExactAmountInPro(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData) returns (uint256, uint256, uint256)',
  'function swapExactAmountOut(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData) returns (uint256, uint256, uint256, uint256)',
  'function swapExactAmountOutPro(address executor, tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData) returns (uint256, uint256, uint256, uint256)',
  'function swapExactAmountInOnUniswapV2(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256)',
  'function swapExactAmountInOnUniswapV3(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256)',
  'function swapExactAmountInOnBalancerV2(tuple(uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, uint256 beneficiaryAndApproveFlag) balancerData, uint256 partnerAndFee, bytes permit, bytes data) returns (uint256, uint256, uint256)',
  'function swapExactAmountInOnCurveV1(tuple(uint256 curveData, uint256 curveAssets, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV1Data, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256)',
  'function swapExactAmountInOnCurveV2(tuple(uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256)',
  'function swapExactAmountOutOnUniswapV2(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256, uint256)',
  'function swapExactAmountOutOnUniswapV3(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit) returns (uint256, uint256, uint256, uint256)',
  'function swapOnAugustusRFQTryBatchFill(tuple(uint256 fromAmount, uint256 toAmount, uint8 wrapApproveDirection, bytes32 metadata, address beneficiary) data, tuple(tuple(uint256 nonce, uint128 expiry, address makerAsset, address takerAsset, address maker, address taker, uint256 makerAmount, uint256 takerAmount) order, bytes signature, uint256 takerTokenFillAmount, bytes permitTakerAsset, bytes permitMakerAsset)[] orders, bytes permit) returns (uint256, uint256)',
  'function swapExactAmountInOutOnMakerPSM(tuple(address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 toll, uint256 to18ConversionFactor, address exchange, address gemJoinAddress, bytes32 metadata, uint256 beneficiaryDirectionApproveFlag) makerPSMData, bytes permit) returns (uint256, uint256)',
  'function swapExactAmountOutOnBalancerV2(tuple(uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, uint256 beneficiaryAndApproveFlag) balancerData, uint256 partnerAndFee, bytes permit, bytes data) returns (uint256, uint256, uint256, uint256)',
]);

// Derive selector → function info map dynamically from the Interface
const SELECTORS = {};
for (const fragment of AUGUSTUS_V6_ABI.fragments) {
  if (fragment.type !== 'function') continue;
  const isExecutor = fragment.inputs.some(i => i.name === 'executorData');
  const directDex = fragment.name.match(/On(\w+)$/)?.[1] || null;
  SELECTORS[fragment.selector] = {
    name: fragment.name,
    executor: isExecutor,
    direct: isExecutor ? null : directDex,
  };
}

/**
 * Parse Executor01/02 packed bytecode into a list of operations.
 *
 * Per-operation header (32 bytes):
 *   bytes20  targetAddress
 *   bytes4   calldataSize (includes 28-byte zero padding suffix)
 *   bytes2   fromAmountPos
 *   bytes2   destTokenPos
 *   bytes1   returnAmountPos
 *   bytes1   specialDexFlag
 *   bytes2   flag
 * Followed by:
 *   bytes28  zero padding
 *   bytes[calldataSize - 28]  actual DEX calldata
 */
function parseOps(hex) {
  const ops = [];
  let pos = 0;

  while (pos + 64 <= hex.length) {
    const headerStart = pos;

    const targetAddress = '0x' + hex.slice(pos, pos + 40);
    pos += 40;

    const calldataSizeBytes = parseInt(hex.slice(pos, pos + 8), 16);
    pos += 8;

    if (calldataSizeBytes < 28 || calldataSizeBytes > 100000) break;

    const fromAmountPos = parseInt(hex.slice(pos, pos + 4), 16);
    pos += 4;

    const destTokenPos = parseInt(hex.slice(pos, pos + 4), 16);
    pos += 4;

    const returnAmountPos = parseInt(hex.slice(pos, pos + 2), 16);
    pos += 2;

    const specialDexFlag = parseInt(hex.slice(pos, pos + 2), 16);
    pos += 2;

    const flag = parseInt(hex.slice(pos, pos + 4), 16);
    pos += 4;

    // 28 bytes zero padding
    pos += 56;

    const dexCalldataLen = calldataSizeBytes - 28;
    if (pos + dexCalldataLen * 2 > hex.length) break;

    const dexCalldata = '0x' + hex.slice(pos, pos + dexCalldataLen * 2);
    pos += dexCalldataLen * 2;

    const selector = dexCalldataLen >= 4 ? dexCalldata.slice(0, 10) : '0x';
    const innerFn = KNOWN_INNER_SELECTORS[selector] || selector;

    const isApprove = innerFn === 'approve';
    const isTransfer = innerFn === 'transfer';
    const isWethDeposit = innerFn === 'deposit(WETH)';
    const isWethWithdraw = innerFn === 'withdraw(WETH)';
    const isSendNative = specialDexFlag === 4;
    const isVerticalBranching = specialDexFlag === 10;

    let subOps = null;
    if (isVerticalBranching) {
      subOps = decodeVerticalBranching(dexCalldata);
    }

    ops.push({
      targetAddress, calldataSizeBytes, fromAmountPos, destTokenPos,
      returnAmountPos, specialDexFlag,
      specialDexName: SPECIAL_DEX_NAMES[specialDexFlag] || `Unknown(${specialDexFlag})`,
      flag, dexCalldata, selector, innerFn,
      isApprove, isTransfer, isWethDeposit, isWethWithdraw, isSendNative, isVerticalBranching,
      subOps,
      isSwapOp: !isApprove && !isTransfer && !isWethDeposit && !isWethWithdraw && !isSendNative && !isVerticalBranching,
    });
  }

  return ops;
}

function decodeVerticalBranching(data) {
  const hex = data.replace('0x', '');

  // packVerticalBranchingData format:
  //   bytes28 zeros + bytes4 zeros(fallback) = 32 bytes (64 hex)
  //   bytes32 offset (always 32)
  //   bytes32 length
  //   bytes   branchesData (multiSwap metadata entries)
  //
  // But the actual on-chain format sometimes differs. Try multiple strategies.

  // Strategy 1: canonical format (skip 32 + 32 + 32 = 96 bytes)
  for (const skipBytes of [96, 64]) {
    const pos = skipBytes * 2;
    if (pos >= hex.length) continue;
    const branches = parseMultiSwapMetadata(hex.slice(pos));
    if (branches && branches.length > 0 && branches.some(b => b.ops.length > 0)) return branches;
  }

  // Strategy 2: the VB data might contain raw ops directly (no metadata wrapper)
  // This happens when a single branch at 100% skips the metadata layer
  const rawOps = parseOps(hex);
  if (rawOps.length > 0 && rawOps.some(o => o.isSwapOp)) {
    return [{ calldataSize: hex.length / 2, srcTokenPos: 0, percentage: 100, ops: rawOps }];
  }

  // Strategy 3: skip various zero-padding amounts and try parseOps
  for (const skipBytes of [32, 64, 96, 128]) {
    const pos = skipBytes * 2;
    if (pos >= hex.length) continue;
    const ops = parseOps(hex.slice(pos));
    if (ops.length > 0 && ops.some(o => o.isSwapOp)) {
      return [{ calldataSize: (hex.length - pos) / 2, srcTokenPos: 0, percentage: 100, ops }];
    }
  }

  // Strategy 4: scan for known function selectors to find where ops start
  const KNOWN_SELS = ['c04b8d59', '095ea7b3', 'a9059cbb', 'd0e30db0', '2e1a7d4d', '128acb08', '022c0d9f'];
  for (const sel of KNOWN_SELS) {
    const idx = hex.indexOf(sel);
    if (idx === -1) continue;
    // The selector should be preceded by the 32-byte op header + 28-byte padding
    // header: 20(addr) + 4(size) + 2(fromPos) + 2(destPos) + 1(retPos) + 1(specDex) + 2(flag) = 32 bytes
    // padding: 28 bytes
    // total: 60 bytes = 120 hex before the selector
    const opStart = idx - 120;
    if (opStart < 0) continue;
    const ops = parseOps(hex.slice(opStart));
    if (ops.length > 0 && ops.some(o => o.isSwapOp)) {
      return [{ calldataSize: (hex.length - opStart) / 2, srcTokenPos: 0, percentage: 100, ops }];
    }
  }

  return null;
}

function parseMultiSwapMetadata(hex) {
  const branches = [];
  let pos = 0;

  while (pos + 64 <= hex.length) {
    const calldataSize = parseInt(hex.slice(pos, pos + 32), 16);
    pos += 32;

    if (calldataSize <= 0 || calldataSize > hex.length / 2) break;

    const srcTokenPos = parseInt(hex.slice(pos, pos + 16), 16);
    pos += 16;

    const percentageRaw = parseInt(hex.slice(pos, pos + 16), 16);
    const percentage = percentageRaw / 100;
    pos += 16;

    if (pos + calldataSize * 2 > hex.length) break;

    const branchCalldata = hex.slice(pos, pos + calldataSize * 2);
    pos += calldataSize * 2;

    const ops = parseOps(branchCalldata);
    branches.push({ calldataSize, srcTokenPos, percentage, ops });
  }

  return branches;
}

/**
 * Detect whether inner data starts with Executor02 multiSwap metadata.
 *
 * MultiSwap metadata layout:
 *   bytes16  calldataSize
 *   bytes8   srcTokenPos
 *   bytes8   percentage (percent * 100, e.g. 10000 = 100%)
 *   bytes    inner calldata (ops or vertical branching)
 *
 * Heuristic: if the first 16 bytes parse as a size that closely matches
 * the remaining data, and the last 8 bytes of the header look like a
 * valid percentage (0-10000), treat it as metadata-wrapped.
 */
function tryParseMultiSwapWrapped(hex) {
  if (hex.length < 64) return null;

  const calldataSize = parseInt(hex.slice(0, 32), 16);
  const srcTokenPos = parseInt(hex.slice(32, 48), 16);
  const pctRaw = parseInt(hex.slice(48, 64), 16);
  const pct = pctRaw / 100;

  const remainingBytes = (hex.length - 64) / 2;

  if (calldataSize > 0 && calldataSize <= remainingBytes && pct > 0 && pct <= 100) {
    const innerHex = hex.slice(64, 64 + calldataSize * 2);
    return { calldataSize, srcTokenPos, percentage: pct, innerHex };
  }
  return null;
}

function decodeExecutorBytecode(executorData) {
  const raw = executorData.replace('0x', '');
  if (raw.length < 128) return [];

  // Layout from buildByteCode: offset(32) + length(32) + swapsCalldata
  const swapsCalldata = raw.slice(128);

  // Try Executor02 multiSwap metadata: may have MULTIPLE metadata entries
  // Each entry: bytes16(size) + bytes8(srcTokenPos) + bytes8(percentage) + bytes(ops)
  const allMetaOps = parseAllMultiSwapEntries(swapsCalldata);
  if (allMetaOps.length > 0) return allMetaOps;

  // Executor01 style — no metadata wrapper, direct ops
  const directOps = parseOps(swapsCalldata);
  if (directOps.length > 0) return directOps;

  return [];
}

function parseAllMultiSwapEntries(hex) {
  const allOps = [];
  let pos = 0;

  while (pos + 64 <= hex.length) {
    const calldataSize = parseInt(hex.slice(pos, pos + 32), 16);
    const srcTokenPos = parseInt(hex.slice(pos + 32, pos + 48), 16);
    const pctRaw = parseInt(hex.slice(pos + 48, pos + 64), 16);
    const pct = pctRaw / 100;

    const remainingBytes = (hex.length - pos - 64) / 2;

    if (calldataSize <= 0 || calldataSize > remainingBytes || pct <= 0 || pct > 100) break;

    const innerHex = hex.slice(pos + 64, pos + 64 + calldataSize * 2);
    pos += 64 + calldataSize * 2;

    const ops = parseOps(innerHex);
    allOps.push(...ops);
  }

  return allOps;
}

/**
 * Try parsing hex as a vertical branching block directly.
 * Vertical branching inner layout:
 *   bytes20  target (0x000...0)
 *   bytes4   calldataSize
 *   bytes2   fromAmountPos
 *   bytes2   destTokenPos
 *   bytes1   returnAmountPos
 *   bytes1   specialDex (should be 10 = EXECUTE_VERTICAL_BRANCHING)
 *   bytes2   flag
 *   bytes    verticalBranchingData (zeros28 + zeros4 + offset32 + length32 + branches)
 *
 * If the first op is vertical branching, unwrap it and return its sub-ops as top-level.
 */
function tryParseVerticalBranchingDirect(hex) {
  const ops = parseOps(hex);
  if (ops.length === 1 && ops[0].isVerticalBranching && ops[0].subOps) {
    const allOps = [];
    for (const branch of ops[0].subOps) {
      for (const op of branch.ops) {
        if (!op.isApprove && !op.isTransfer && !op.isWethDeposit && !op.isWethWithdraw && !op.isSendNative) {
          op._splitPercentage = branch.percentage;
        }
        allOps.push(op);
      }
    }
    if (allOps.length > 0) return allOps;
  }
  return ops;
}

function extractSwapOps(ops) {
  const swaps = [];
  for (const op of ops) {
    if (op.isApprove || op.isTransfer || op.isWethDeposit || op.isWethWithdraw || op.isSendNative) continue;
    if (op.isVerticalBranching && op.subOps) {
      for (const branch of op.subOps) {
        const branchSwaps = extractSwapOps(branch.ops);
        for (const s of branchSwaps) s.splitPercentage = branch.percentage;
        swaps.push(...branchSwaps);
      }
      continue;
    }
    swaps.push({
      targetExchange: op.targetAddress,
      selector: op.selector,
      innerFn: op.innerFn,
      specialDex: op.specialDexName,
      flag: op.flag,
      ...(op._splitPercentage != null ? { splitPercentage: op._splitPercentage } : {}),
    });
  }
  return swaps;
}

function decodeTransaction(txData) {
  const selector = txData.slice(0, 10);
  const selectorInfo = SELECTORS[selector];
  if (!selectorInfo) return { error: `Unknown selector: ${selector}` };

  const result = { function: selectorInfo.name, selector };

  try {
    const parsed = AUGUSTUS_V6_ABI.decodeFunctionData(selectorInfo.name, txData);

    if (selectorInfo.executor) {
      const swapData = parsed[1];
      result.executor = parsed[0];
      result.swapData = {
        srcToken: swapData.srcToken,
        destToken: swapData.destToken,
        fromAmount: swapData.fromAmount.toString(),
        toAmount: swapData.toAmount.toString(),
        quotedAmount: swapData.quotedAmount.toString(),
        metadata: swapData.metadata,
        beneficiary: swapData.beneficiary,
      };

      const executorData = parsed[4];
      const ops = decodeExecutorBytecode(executorData);
      result.allOps = ops;
      result.swapOps = extractSwapOps(ops);
    } else if (selectorInfo.direct) {
      result.directDex = selectorInfo.direct;
      const data = parsed[0];
      if (data.srcToken) {
        result.swapData = {
          srcToken: data.srcToken,
          destToken: data.destToken,
          fromAmount: data.fromAmount.toString(),
          toAmount: data.toAmount.toString(),
          quotedAmount: data.quotedAmount?.toString(),
        };
        result.swapOps = [{
          targetExchange: 'direct',
          selector: selector,
          innerFn: selectorInfo.direct,
          specialDex: selectorInfo.direct,
          flag: 0,
        }];
      }
      if (data.poolAddress) {
        result.swapOps[0].targetExchange = data.poolAddress;
      }
      if (data.pools) {
        result.swapOps[0].poolsData = data.pools;
      }
    }

    // Handle RFQ batch fill
    if (selectorInfo.name === 'swapOnAugustusRFQTryBatchFill') {
      const rfqData = parsed[0];
      const orders = parsed[1];
      result.swapData = {
        fromAmount: rfqData.fromAmount.toString(),
        toAmount: rfqData.toAmount.toString(),
        beneficiary: rfqData.beneficiary,
      };
      result.swapOps = [];
      for (const ord of orders) {
        const o = ord.order || ord[0];
        result.swapOps.push({
          targetExchange: o.maker || 'RFQ',
          selector,
          innerFn: 'AugustusRFQ',
          specialDex: 'AugustusRFQ',
          flag: 0,
        });
        if (!result.swapData.srcToken && o.takerAsset) result.swapData.srcToken = o.takerAsset;
        if (!result.swapData.destToken && o.makerAsset) result.swapData.destToken = o.makerAsset;
      }
      if (result.swapOps.length === 0) {
        result.swapOps = [{ targetExchange: 'RFQ', selector, innerFn: 'AugustusRFQ', specialDex: 'AugustusRFQ', flag: 0 }];
      }
    }
  } catch (e) {
    result.decodeError = e.message?.slice(0, 200);
  }

  return result;
}


// === Test with real transactions ===

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL_MAINNET);

async function main() {
  console.log('=== ParaSwap V6 Executor Bytecode Decoder ===\n');

  const latest = await provider.getBlockNumber();
  const txs = [];

  for (let b = latest; b > latest - 3000 && txs.length < 20; b--) {
    const block = await provider.getBlock(b, true);
    if (!block?.prefetchedTransactions) continue;
    for (const tx of block.prefetchedTransactions) {
      if (tx.to?.toLowerCase() === AUGUSTUS_V6 && tx.data?.length > 10 && SELECTORS[tx.data.slice(0, 10)]) {
        txs.push(tx);
      }
    }
  }

  console.log(`Found ${txs.length} ParaSwap V6 txs\n`);

  const typeCounts = {};
  for (const tx of txs) {
    const sel = tx.data.slice(0, 10);
    const name = SELECTORS[sel]?.name || sel;
    typeCounts[name] = (typeCounts[name] || 0) + 1;
  }
  console.log('Distribution:');
  for (const [k, v] of Object.entries(typeCounts).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k}: ${v}`);
  }

  // Decode executor-based txs
  const executorTxs = txs.filter(tx => SELECTORS[tx.data.slice(0, 10)]?.executor);
  console.log(`\n--- Decoding ${Math.min(executorTxs.length, 8)} executor-based txs ---`);

  for (const tx of executorTxs.slice(0, 8)) {
    console.log(`\n${'='.repeat(80)}`);
    console.log(`TX: ${tx.hash}`);

    const decoded = decodeTransaction(tx.data);

    if (decoded.decodeError) {
      console.log(`DECODE ERROR: ${decoded.decodeError}`);
      continue;
    }

    const s = decoded.swapData;
    console.log(`${decoded.function} | executor: ${decoded.executor?.slice(0, 14)}..`);
    console.log(`  ${s.srcToken} → ${s.destToken}`);
    console.log(`  fromAmount: ${s.fromAmount} | toAmount: ${s.toAmount}`);

    if (decoded.allOps) {
      const summary = { approve: 0, transfer: 0, wethWrap: 0, wethUnwrap: 0, sendNative: 0, swap: 0, vertBranch: 0 };
      for (const op of decoded.allOps) {
        if (op.isApprove) summary.approve++;
        else if (op.isTransfer) summary.transfer++;
        else if (op.isWethDeposit) summary.wethWrap++;
        else if (op.isWethWithdraw) summary.wethUnwrap++;
        else if (op.isSendNative) summary.sendNative++;
        else if (op.isVerticalBranching) summary.vertBranch++;
        else summary.swap++;
      }
      console.log(`  ops: ${decoded.allOps.length} total (${Object.entries(summary).filter(([,v]) => v > 0).map(([k,v]) => `${k}=${v}`).join(', ')})`);

      for (const op of decoded.allOps) {
        const label = op.isSwapOp ? 'SWAP' : op.isVerticalBranching ? 'BRANCH' : op.innerFn;
        const target = op.targetAddress === '0x' + '0'.repeat(40) ? 'self' : op.targetAddress.slice(0, 14) + '..';
        console.log(`    ${label.padEnd(22)} → ${target}  specialDex=${op.specialDexName.padEnd(18)} flag=${op.flag}`);
        if (op.isVerticalBranching && op.subOps) {
          for (const branch of op.subOps) {
            const swapOps = extractSwapOps(branch.ops);
            console.log(`      └─ ${branch.percentage}%: ${branch.ops.length} ops (${swapOps.length} swaps)`);
            for (const s of swapOps) {
              console.log(`         ${s.innerFn.padEnd(22)} → ${s.targetExchange.slice(0, 14)}..  specialDex=${s.specialDex}`);
            }
          }
        }
      }
    }

    if (decoded.swapOps) {
      console.log(`  extracted swap targets: ${decoded.swapOps.length}`);
      for (const s of decoded.swapOps) {
        const pct = s.splitPercentage != null ? ` [${s.splitPercentage}%]` : '';
        console.log(`    ${s.innerFn.padEnd(22)} → ${s.targetExchange.slice(0, 14)}..${pct}`);
      }
    }
  }

  // Also decode a few direct swaps for comparison
  const directTxs = txs.filter(tx => SELECTORS[tx.data.slice(0, 10)]?.direct);
  if (directTxs.length > 0) {
    console.log(`\n\n--- Decoding ${Math.min(directTxs.length, 3)} direct-DEX txs ---`);
    for (const tx of directTxs.slice(0, 3)) {
      console.log(`\n${'='.repeat(80)}`);
      console.log(`TX: ${tx.hash}`);
      const decoded = decodeTransaction(tx.data);
      if (decoded.decodeError) {
        console.log(`  DECODE ERROR: ${decoded.decodeError}`);
      } else {
        console.log(`  ${decoded.function} (direct: ${decoded.directDex})`);
        if (decoded.swapData) {
          console.log(`  ${decoded.swapData.srcToken} → ${decoded.swapData.destToken}`);
          console.log(`  fromAmount: ${decoded.swapData.fromAmount}`);
        }
      }
    }
  }
}

main().catch(err => { console.error(err); process.exit(1); });

export { decodeTransaction, decodeExecutorBytecode, extractSwapOps, SELECTORS, AUGUSTUS_V6, AUGUSTUS_V6_ABI };
