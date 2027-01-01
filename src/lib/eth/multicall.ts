import { Interface, formatUnits } from 'ethers'

const MULTICALL2_ADDRESS = '0x5BA1e12693Dc8F9c48aAD8770482f4739bEeD696'
const RPC_TIMEOUT_MS = 8_000
const FALLBACK_CONCURRENCY = 3

const MULTICALL2_ABI = [
  'function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) public returns (tuple(bool success, bytes returnData)[] returnData)'
]

const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)'
]

export const MULTICALL_ADDRESS = MULTICALL2_ADDRESS

function rpcUrls(): string[] {
  const urls: string[] = []
  if (typeof window !== 'undefined') {
    urls.push(`${window.location.origin}/api/rpc-proxy`)
  } else {
    const key = process.env.ALCHEMY_API_KEY || ''
    if (key) urls.push(`https://eth-mainnet.g.alchemy.com/v2/${key}`)
    urls.push('https://ethereum.publicnode.com', 'https://cloudflare-eth.com', 'https://eth.llamarpc.com')
  }
  return urls
}

async function rpcCall(url: string, to: string, data: string): Promise<string> {
  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data }, 'latest'] }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`RPC ${response.status}`)
      const payload = await response.json() as { error?: unknown; result?: unknown }
      if (payload.error || typeof payload.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(payload.result) || payload.result === '0x') {
        throw new Error('RPC eth_call returned no data')
      }
      return payload.result
    } catch (error) {
      lastError = error
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Ethereum RPC providers are unavailable')
}

async function firstSuccessfulCall(to: string, data: string): Promise<string> {
  let lastError: unknown
  for (const url of rpcUrls()) {
    try {
      return await rpcCall(url, to, data)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Ethereum RPC providers are unavailable')
}

async function mapPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  let index = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]
      await worker(current)
    }
  })
  await Promise.all(runners)
}

export async function batchBalanceOf(wallet: string, contracts: Array<{ address: string, decimals: number }>): Promise<Record<string, string>> {
  if (!contracts || contracts.length === 0) return {}
  const erc20Iface = new Interface(ERC20_ABI)
  const mcIface = new Interface(MULTICALL2_ABI)
  const chunkSize = 80
  const out: Record<string, string> = {}

  const chunks: Array<typeof contracts> = []
  for (let i = 0; i < contracts.length; i += chunkSize) chunks.push(contracts.slice(i, i + chunkSize))
  await mapPool(chunks, 4, async (chunk) => {
    const calls = chunk.map(c => ({ target: c.address, callData: erc20Iface.encodeFunctionData('balanceOf', [wallet]) }))
    const data = mcIface.encodeFunctionData('tryAggregate', [false, calls])
    let success = false
    try {
      const ret = await firstSuccessfulCall(MULTICALL2_ADDRESS, data)
      const decodedAgg = mcIface.decodeFunctionResult('tryAggregate', ret)
      const results = decodedAgg[0] as Array<{ success: boolean, returnData: string }>
      results.forEach((res, idx) => {
        if (!res.success) return
        try {
          const decoded = erc20Iface.decodeFunctionResult('balanceOf', res.returnData)
          const bn = decoded[0] as bigint
          const decimals = chunk[idx].decimals ?? 18
          out[chunk[idx].address.toLowerCase()] = formatUnits(bn, decimals)
        } catch { /* A failed decode is an unread balance, not a zero balance. */ }
      })
      success = true
    } catch (error) {
      console.warn('MULTICALL: Batch failed, falling back to bounded balance reads:', error instanceof Error ? error.message : 'Unknown error')
    }

    if (!success) {
      await mapPool(chunk, FALLBACK_CONCURRENCY, async (token) => {
        try {
          const callData = erc20Iface.encodeFunctionData('balanceOf', [wallet])
          const ret = await firstSuccessfulCall(token.address, callData)
          const decoded = erc20Iface.decodeFunctionResult('balanceOf', ret)
          out[token.address.toLowerCase()] = formatUnits(decoded[0] as bigint, token.decimals ?? 18)
        } catch { /* Leave the token unread so another source can supply the balance. */ }
      })
    }
  })
  return out
}
