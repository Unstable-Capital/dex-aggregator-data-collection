import { ethers } from 'ethers';

// Action selectors from ISettlerActions.sol (current version)
const ACTIONS = {
  '0xc1fb425e': 'TRANSFER_FROM',
  '0x8d68a156': 'UNISWAPV3',
  '0x103b48be': 'UNISWAPV2',
  '0xaf72634f': 'UNISWAPV4',
  '0xd92aadfb': 'RFQ',
  '0xf5b99189': 'VELODROME',
  '0x9b59756f': 'MAVERICKV2',
  '0x736180c8': 'MAKERPSM',
  '0x0bcce50f': 'CURVE_TRICRYPTO_VIP',
  '0xb8df6d4d': 'DODOV1',
  '0xca9e5d0f': 'DODOV2',
  '0x38c9c147': 'BASIC',
  '0x34ee90ca': 'POSITIVE_SLIPPAGE',
  '0xfd8c38e1': 'BALANCERV3',
  '0x6472b276': 'EULERSWAP',
  '0x171f82d7': 'BEBOP',
  '0xbd01c226': 'NATIVE_CHECK',
};

const EXECUTE_IFACE = new ethers.Interface([
  'function execute((address,address,uint256) slippage, bytes[] actions, bytes32 zid) external payable',
]);
const AH_IFACE = new ethers.Interface([
  'function exec(address operator, address token, uint256 amount, address payable target, bytes calldata data) external payable',
]);

const ALLOWANCE_HOLDER = '0x0000000000001fF3684f28c67538d4D072C22734';

export function extractSettlerCalldata(tx) {
  if (tx.to?.toLowerCase() === ALLOWANCE_HOLDER.toLowerCase()) {
    try {
      const decoded = AH_IFACE.decodeFunctionData('exec', tx.data);
      return { calldata: decoded.data, settler: decoded.target, entrypoint: 'allowance_holder' };
    } catch { return null; }
  }
  return { calldata: tx.data, settler: tx.to, entrypoint: 'direct' };
}

export function decodeExecute(calldata) {
  try {
    const decoded = EXECUTE_IFACE.decodeFunctionData('execute', calldata);
    return {
      recipient: decoded.slippage[0],
      buyToken: decoded.slippage[1],
      minAmountOut: decoded.slippage[2].toString(),
      actions: decoded.actions,
      zid: decoded.zid,
    };
  } catch { return null; }
}

function decodeV3Path(pathHex) {
  // Custom packed: token(20) + [forkId(1) + fee(3) + sqrtPriceLimit(20) + token(20)]*
  const hops = [];
  let pos = 0;
  const firstToken = '0x' + pathHex.slice(pos, pos + 40);
  pos += 40;

  while (pos + 88 <= pathHex.length) {
    const forkId = parseInt(pathHex.slice(pos, pos + 2), 16);
    pos += 2;
    const fee = parseInt(pathHex.slice(pos, pos + 6), 16);
    pos += 6;
    pos += 40; // sqrtPriceLimitX96
    const nextToken = '0x' + pathHex.slice(pos, pos + 40);
    pos += 40;

    const prevToken = hops.length === 0 ? firstToken : hops[hops.length - 1].tokenOut;
    hops.push({ tokenIn: prevToken, tokenOut: nextToken, fee, forkId });
  }
  return hops;
}

function decodeV4Fills(fillsHex, sellToken) {
  const fills = [];
  let pos = 0;
  let currentSell = sellToken;
  let currentBuy = null;
  const MIN_FILL = 104; // 52 bytes * 2 hex chars

  while (pos + MIN_FILL <= fillsHex.length) {
    const bps = parseInt(fillsHex.slice(pos, pos + 4), 16);
    pos += 4;
    pos += 40; // sqrtPriceLimitX96

    const caseKey = parseInt(fillsHex.slice(pos, pos + 2), 16);
    pos += 2;

    if (caseKey === 1) {
      currentBuy = '0x' + fillsHex.slice(pos, pos + 40);
      pos += 40;
    } else if (caseKey === 2) {
      currentSell = currentBuy;
      currentBuy = '0x' + fillsHex.slice(pos, pos + 40);
      pos += 40;
    } else if (caseKey === 3) {
      currentSell = '0x' + fillsHex.slice(pos, pos + 40);
      pos += 40;
      currentBuy = '0x' + fillsHex.slice(pos, pos + 40);
      pos += 40;
    }
    // case 0: same tokens

    const fee = parseInt(fillsHex.slice(pos, pos + 6), 16);
    pos += 6;
    const tickSpacing = parseInt(fillsHex.slice(pos, pos + 6), 16);
    pos += 6;
    const hooks = '0x' + fillsHex.slice(pos, pos + 40);
    pos += 40;
    const hookDataLen = parseInt(fillsHex.slice(pos, pos + 6), 16);
    pos += 6;
    pos += hookDataLen * 2;

    fills.push({
      tokenIn: currentSell,
      tokenOut: currentBuy,
      bps,
      fee,
      tickSpacing,
      hooks,
    });
  }
  return fills;
}

export function decodeActions(actions) {
  const decoded = [];

  for (const action of actions) {
    const sel = action.slice(0, 10);
    const name = ACTIONS[sel];
    const data = '0x' + action.slice(10);

    if (!name) {
      decoded.push({ action: 'UNKNOWN', selector: sel });
      continue;
    }

    try {
      if (name === 'TRANSFER_FROM') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', '((address,uint256),uint256,uint256)', 'bytes'], data
        );
        decoded.push({ action: name, recipient: dec[0], token: dec[1][0][0], amount: dec[1][0][1].toString() });
      } else if (name === 'UNISWAPV3') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'uint256', 'bytes', 'uint256'], data
        );
        const pathHops = decodeV3Path(dec[2].slice(2));
        decoded.push({ action: name, recipient: dec[0], bps: Number(dec[1]), hops: pathHops, amountOutMin: dec[3].toString() });
      } else if (name === 'UNISWAPV2') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint256', 'address', 'uint24', 'uint256'], data
        );
        const swapInfo = Number(dec[4]);
        decoded.push({
          action: name, recipient: dec[0], sellToken: dec[1], bps: Number(dec[2]),
          pool: dec[3], zeroForOne: !!(swapInfo & 1), feeBps: swapInfo >> 8, amountOutMin: dec[5].toString(),
        });
      } else if (name === 'UNISWAPV4' || name === 'BALANCERV3') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint256', 'bool', 'uint256', 'uint256', 'bytes', 'uint256'], data
        );
        const fills = decodeV4Fills(dec[6].slice(2), dec[1]);
        decoded.push({ action: name, recipient: dec[0], sellToken: dec[1], bps: Number(dec[2]), fills, amountOutMin: dec[7].toString() });
      } else if (name === 'RFQ') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', '((address,uint256),uint256,uint256)', 'address', 'bytes', 'address', 'uint256'], data
        );
        decoded.push({ action: name, recipient: dec[0], makerToken: dec[1][0][0], makerAmount: dec[1][0][1].toString(), maker: dec[2], takerToken: dec[4], maxTakerAmount: dec[5].toString() });
      } else if (name === 'VELODROME') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'uint256', 'address', 'uint24', 'uint256'], data
        );
        const swapInfo = Number(dec[3]);
        decoded.push({ action: name, recipient: dec[0], bps: Number(dec[1]), pool: dec[2], zeroForOne: !!(swapInfo & 1), feeBps: swapInfo >> 8 });
      } else if (name === 'MAVERICKV2') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint256', 'address', 'bool', 'int32', 'uint256'], data
        );
        decoded.push({ action: name, recipient: dec[0], sellToken: dec[1], bps: Number(dec[2]), pool: dec[3], tokenAIn: dec[4] });
      } else if (name === 'EULERSWAP') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint256', 'address', 'bool', 'uint256'], data
        );
        decoded.push({ action: name, recipient: dec[0], sellToken: dec[1], bps: Number(dec[2]), pool: dec[3], zeroForOne: dec[4] });
      } else if (name === 'BASIC') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'uint256', 'address', 'uint256', 'bytes'], data
        );
        decoded.push({ action: name, sellToken: dec[0], bps: Number(dec[1]), pool: dec[2] });
      } else if (name === 'POSITIVE_SLIPPAGE') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint256', 'uint256'], data
        );
        decoded.push({ action: name, recipient: dec[0], token: dec[1], expectedAmount: dec[2].toString() });
      } else if (name === 'MAKERPSM') {
        const dec = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'uint256', 'bool', 'uint256', 'address', 'address'], data
        );
        decoded.push({ action: name, recipient: dec[0], bps: Number(dec[1]), buyGem: dec[2], psm: dec[4], dai: dec[5] });
      } else if (name === 'NATIVE_CHECK') {
        decoded.push({ action: name });
      } else {
        decoded.push({ action: name, raw: true });
      }
    } catch {
      decoded.push({ action: name, decodeError: true, selector: sel });
    }
  }

  return decoded;
}

// Extract swap hops from decoded actions (tokens + protocol for each hop)
export function extractHopsFromCalldata(decodedActions) {
  const hops = [];

  for (const a of decodedActions) {
    if (a.action === 'UNISWAPV3' && a.hops) {
      for (const h of a.hops) {
        hops.push({ protocol: 'UniswapV3', tokenIn: h.tokenIn, tokenOut: h.tokenOut, fee: h.fee, forkId: h.forkId, bps: a.bps });
      }
    } else if (a.action === 'UNISWAPV2') {
      hops.push({ protocol: 'UniswapV2', tokenIn: a.sellToken, pool: a.pool, zeroForOne: a.zeroForOne, feeBps: a.feeBps, bps: a.bps });
    } else if (a.action === 'UNISWAPV4' && a.fills) {
      for (const f of a.fills) {
        hops.push({ protocol: 'UniswapV4', tokenIn: f.tokenIn, tokenOut: f.tokenOut, fee: f.fee, tickSpacing: f.tickSpacing, bps: f.bps });
      }
    } else if (a.action === 'BALANCERV3' && a.fills) {
      for (const f of a.fills) {
        hops.push({ protocol: 'BalancerV3', tokenIn: f.tokenIn, tokenOut: f.tokenOut, fee: f.fee, bps: f.bps });
      }
    } else if (a.action === 'RFQ') {
      hops.push({ protocol: 'RFQ', tokenIn: a.takerToken, tokenOut: a.makerToken, maker: a.maker });
    } else if (a.action === 'VELODROME') {
      hops.push({ protocol: 'Velodrome', pool: a.pool, zeroForOne: a.zeroForOne, bps: a.bps });
    } else if (a.action === 'MAVERICKV2') {
      hops.push({ protocol: 'MaverickV2', tokenIn: a.sellToken, pool: a.pool, bps: a.bps });
    } else if (a.action === 'EULERSWAP') {
      hops.push({ protocol: 'EulerSwap', tokenIn: a.sellToken, pool: a.pool, bps: a.bps });
    } else if (a.action === 'MAKERPSM') {
      hops.push({ protocol: 'MakerPSM', psm: a.psm, buyGem: a.buyGem, bps: a.bps });
    }
  }

  return hops;
}
