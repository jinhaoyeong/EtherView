import { NextRequest, NextResponse } from 'next/server';
import { isEthereumAddress } from '@/lib/api/request-validation';
import { fetchPublicHistory } from '@/lib/api/public-history';

export const runtime = 'nodejs';
const cache = new Map<string, { data: unknown; timestamp: number }>();
const CACHE_MS = 30_000;
const inflight = new Map<string, Promise<unknown>>();
const ACCOUNT_ACTIONS = new Set(['balance', 'tokenbalance', 'txlist', 'tokentx', 'addresstokenbalance']);

async function fetchEthplorerTokenBalances(address: string) {
  let response: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    response = await fetch(`https://api.ethplorer.io/getAddressInfo/${address}?apiKey=freekey`, {
      headers: { Accept: 'application/json', 'User-Agent': 'EtherView/1.0' },
      signal: AbortSignal.timeout(8_000),
      cache: 'no-store',
    });
    if (response.status !== 429 || attempt === 2) break;
    await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
  }
  if (!response || !response.ok) throw new Error(`Ethplorer HTTP ${response ? response.status : 0}`);
  const body = await response.json() as { tokens?: unknown };
  if (!Array.isArray(body.tokens)) throw new Error('Ethplorer returned no token list');
  const result = body.tokens.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    const info = row.tokenInfo && typeof row.tokenInfo === 'object' ? row.tokenInfo as Record<string, unknown> : {};
    const token = typeof info.address === 'string' ? info.address.toLowerCase() : '';
    const quantity = typeof row.balance === 'string' ? row.balance : typeof row.balance === 'number' && Number.isFinite(row.balance) ? String(Math.trunc(row.balance)) : '';
    const divisor = Number(info.decimals);
    if (!isEthereumAddress(token) || !/^\d+$/.test(quantity) || !Number.isInteger(divisor) || divisor < 0 || divisor > 36) return [];
    return [{
      TokenAddress: token,
      TokenName: typeof info.name === 'string' ? info.name : 'Unknown token',
      TokenSymbol: typeof info.symbol === 'string' ? info.symbol : 'TOKEN',
      TokenQuantity: quantity,
      TokenDivisor: String(divisor),
    }];
  });
  return { status: '1', message: 'OK', result, source: 'ethplorer' };
}

async function fetchRoutescanTokenBalances(params: URLSearchParams) {
  const address = params.get('address');
  if (!address || !isEthereumAddress(address)) throw new Error('Invalid token balance query');
  const url = new URL('https://api.routescan.io/v2/network/mainnet/evm/1/etherscan/api');
  url.searchParams.set('module', 'account');
  url.searchParams.set('action', 'addresstokenbalance');
  url.searchParams.set('address', address.toLowerCase());
  url.searchParams.set('page', params.get('page') || '1');
  url.searchParams.set('offset', params.get('offset') || '100');
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'EtherView/1.0' },
        signal: AbortSignal.timeout(12_000),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error(`Routescan HTTP ${response.status}`);
      const body = await response.json() as { status?: unknown; result?: unknown; message?: unknown };
      if (body.status !== '1' || !Array.isArray(body.result)) throw new Error(`Routescan status ${String(body.status)} ${String(body.message || '')}`.trim());
      return normalizeTokenBalanceRows(body.result);
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  // Routescan can reject the Worker while Ethplorer still lists the current balances. Prices are not copied.
  if ((params.get('page') || '1') === '1') {
    try {
      return await fetchEthplorerTokenBalances(address.toLowerCase());
    } catch (error) {
      const routescan = lastError instanceof Error ? lastError.message : 'Routescan failed';
      const ethplorer = error instanceof Error ? error.message : 'Ethplorer failed';
      throw new Error(`${routescan}; ${ethplorer}`);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Token balance provider unavailable');
}

function normalizeTokenBalanceRows(rows: unknown[]) {
  const result = rows.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const row = item as Record<string, unknown>;
    const token = typeof row.TokenAddress === 'string' ? row.TokenAddress.toLowerCase() : '';
    const quantity = typeof row.TokenQuantity === 'string' ? row.TokenQuantity : '';
    const divisor = Number(row.TokenDivisor);
    if (!isEthereumAddress(token) || !/^\d+$/.test(quantity) || !Number.isInteger(divisor) || divisor < 0 || divisor > 36) return [];
    return [{
      TokenAddress: token,
      TokenName: typeof row.TokenName === 'string' ? row.TokenName : 'Unknown token',
      TokenSymbol: typeof row.TokenSymbol === 'string' ? row.TokenSymbol : 'TOKEN',
      TokenQuantity: quantity,
      TokenDivisor: String(divisor),
    }];
  });
  return { status: '1', message: 'OK', result, source: 'routescan' };
}

export async function GET(request: NextRequest) {
  const input = new URL(request.url).searchParams;
  const action = input.get('action') || '';
  const address = input.get('address');
  const contract = input.get('contractaddress');
  if (input.get('module') !== 'account' || !ACCOUNT_ACTIONS.has(action) ||
      !isEthereumAddress(address) || (action === 'tokenbalance' && !isEthereumAddress(contract)) ||
      (contract !== null && !isEthereumAddress(contract)) ||
      (input.get('chainid') !== null && input.get('chainid') !== '1')) {
    return NextResponse.json({ error: 'Invalid Ethereum mainnet account request' }, { status: 400 });
  }
  for (const key of ['page', 'offset', 'startblock', 'endblock']) {
    const value = input.get(key);
    if (value !== null && (!/^\d{1,12}$/.test(value) ||
        ((key === 'page' || key === 'offset') && Number(value) < 1) ||
        (key === 'offset' && Number(value) > 1000))) {
      return NextResponse.json({ error: `Invalid ${key}` }, { status: 400 });
    }
  }
  if (input.has('sort') && !['asc', 'desc'].includes(input.get('sort')!)) {
    return NextResponse.json({ error: 'Invalid sort' }, { status: 400 });
  }
  if (input.has('tag') && !/^(latest|earliest|pending|0x[0-9a-fA-F]+)$/.test(input.get('tag')!)) {
    return NextResponse.json({ error: 'Invalid block tag' }, { status: 400 });
  }
  const apiKey = process.env.ETHERSCAN_API_KEY;
  const params = new URLSearchParams({ chainid: '1', module: 'account', action, address: address.toLowerCase() });
  for (const key of ['contractaddress', 'tag', 'page', 'offset', 'sort', 'startblock', 'endblock']) {
    const value = input.get(key);
    if (value !== null) params.set(key, value);
  }
  const cacheKey = params.toString();
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_MS) return NextResponse.json(cached.data);
  const isHistory = action === 'txlist' || action === 'tokentx';
  const isTokenBalances = action === 'addresstokenbalance';
  if (!apiKey && !isHistory && !isTokenBalances) {
    return NextResponse.json({ error: 'This explorer lookup is not configured.', code: 'PROVIDER_NOT_CONFIGURED' }, { status: 503 });
  }
  let task = inflight.get(cacheKey);
  if (!task) {
    task = (async () => {
      if (apiKey) {
        try {
          const keyedParams = new URLSearchParams(params);
          keyedParams.set('apikey', apiKey);
          const response = await fetch(`https://api.etherscan.io/v2/api?${keyedParams}`, {
            headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6_000)
          });
          if (response.ok) {
            const data = await response.json();
            // Genuine empty history is valid; provider error strings are not.
            if (data.status === '1' || (Array.isArray(data.result) && data.result.length === 0)) return { ...data, source: 'etherscan' };
          }
        } catch { /* Continue to the public history provider without logging secrets. */ }
      }
      if (isHistory) return fetchPublicHistory(params);
      if (isTokenBalances) return fetchRoutescanTokenBalances(params);
      throw new Error('Explorer lookup unavailable');
    })();
    inflight.set(cacheKey, task);
  }
  try {
    const data = await task;
    if (cache.size >= 500) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, { data, timestamp: Date.now() });
    return NextResponse.json(data);
  } catch (error) {
    // Expected provider outages are handled by the UI, not console-error overlays.
    void error;
    return NextResponse.json({ error: 'Transaction history is temporarily unavailable. Try again shortly.', code: 'HISTORY_UNAVAILABLE', retryable: true }, { status: 503, headers: { 'Retry-After': '5' } });
  } finally {
    inflight.delete(cacheKey);
  }
}
