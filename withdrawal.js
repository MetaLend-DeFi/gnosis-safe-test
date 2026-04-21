import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const {
  API_KEY,
  ARBITRUM_RPC_URL,
  OWNER_PRIVATE_KEY,
  API_BASE_URL,
  SAFE_ADDRESS,
} = process.env

const BASE_HEADERS = {
  'content-type': 'application/json',
  'accept': 'application/json',
  'accept-language': 'en-US,en;q=0.7',
  'origin': 'https://metalend-defi.github.io',
  'referer': 'https://metalend-defi.github.io/',
  'x-api-key': API_KEY,
}

// ─── helpers ────────────────────────────────────────────────────────────────

function log(label, value) {
  if (typeof value === 'object') {
    console.log(`\n  ${label}:`, JSON.stringify(value, null, 4))
  } else {
    console.log(`\n  ${label}: ${value}`)
  }
}

function section(title) {
  console.log(`\n${'─'.repeat(60)}`)
  console.log(`  ${title}`)
  console.log('─'.repeat(60))
}

async function apiGet(path) {
  const res = await fetch(`${API_BASE_URL}${path}`, { headers: BASE_HEADERS })
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  return { status: res.status, body: parsed }
}

async function apiPost(path, body, jwt) {
  const headers = {
    ...BASE_HEADERS,
    ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
  }
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = { raw: text } }
  return { status: res.status, body: parsed }
}

// ─── fetch balances → pick withdrawRequest for the target pool ───────────────

async function fetchWithdrawRequest(walletAddress) {
  section('GET /balances → withdrawRequest')

  const targetPool = (process.env.WITHDRAWAL_POOL_CONTRACT ?? '').toLowerCase()
  const token      = process.env.WITHDRAWAL_TOKEN ?? 'USDC'

  console.log('\n  [1] GET /balances/' + walletAddress + '?tokens=' + token)
  const res = await apiGet(`/balances/${walletAddress}?tokens=${token}`)
  log('Balances response (status)', res.status)

  if (res.status !== 200) {
    throw new Error(`GET /balances failed — HTTP ${res.status}: ${JSON.stringify(res.body)}`)
  }

  // Walk perToken → perChain → perProtocol → perPool to find the withdrawRequest
  for (const tokenBalance of (res.body.perToken ?? [])) {
    for (const chainBalance of (tokenBalance.perChain ?? [])) {
      for (const protocol of (chainBalance.perProtocol ?? [])) {
        for (const pool of (protocol.perPool ?? [])) {
          const wr = pool.withdrawRequest
          if (!wr) continue
          // If caller specified a pool, match it; otherwise take the first one found
          if (!targetPool || pool.poolAddress.toLowerCase() === targetPool) {
            log('Matched pool', pool.poolAddress)
            log('Balance raw', pool.balanceRaw)
            log('withdrawRequest', wr)
            return { withdrawRequest: wr, balanceRaw: pool.balanceRaw, chain: chainBalance.chain }
          }
        }
      }
    }
  }

  throw new Error(
    targetPool
      ? `No withdrawRequest found for pool ${targetPool} — is there a balance there?`
      : `No withdrawRequest found in balance response — wallet may have no balance`
  )
}

// ─── Safe auth ───────────────────────────────────────────────────────────────

async function buildDeployedSafe() {
  if (!SAFE_ADDRESS) throw new Error('SAFE_ADDRESS is required in .env')

  const provider = new ethers.JsonRpcProvider(ARBITRUM_RPC_URL)
  const signer   = new ethers.Wallet(OWNER_PRIVATE_KEY, provider)
  const ownerAddress = await signer.getAddress()

  const protocolKit = await Safe.init({
    provider: ARBITRUM_RPC_URL,
    signer: OWNER_PRIVATE_KEY,
    safeAddress: SAFE_ADDRESS,
  })

  const safeAddress  = await protocolKit.getAddress()
  const isDeployed   = await protocolKit.isSafeDeployed()

  log('Owner EOA (signer)', ownerAddress)
  log('Safe address', safeAddress)
  log('Is deployed at Safe address', isDeployed)
  if (!isDeployed) {
    console.log('\n  ⚠ No contract code at SAFE_ADDRESS — deploy the Safe or fix RPC/address.')
  }

  return { protocolKit, safeAddress, ownerAddress }
}

async function login() {
  section('SIWE Login')

  let protocolKit, safeAddress, ownerAddress
  try {
    ;({ protocolKit, safeAddress, ownerAddress } = await buildDeployedSafe())
  } catch (err) {
    throw new Error(`Safe init failed: ${err.message}`)
  }

  // 2. challenge
  console.log('\n  [2] Requesting SIWE challenge...')
  const challengeRes = await apiPost('/auth/challenge', {
    walletAddress: safeAddress,
    siweDomain: 'api.metalend.tech',
    siweUri: 'https://api.metalend.tech',
    siweStatement: 'Sign in with Ethereum to Metalend',
    chain: 'ARBITRUM',
  })
  log('Challenge response', challengeRes)

  if (challengeRes.status !== 200) throw new Error(`Challenge failed — HTTP ${challengeRes.status}`)

  // 3. sign with Safe
  console.log('\n  [3] Signing SIWE message with deployed Safe...')
  let signature
  try {
    const safeMessage  = protocolKit.createMessage(challengeRes.body.message)
    const signedMessage = await protocolKit.signMessage(safeMessage)
    signature = signedMessage.encodedSignatures()
    log('Safe signature (truncated)', signature.slice(0, 80) + '...')
  } catch (err) {
    throw new Error(`Signing failed: ${err.message}`)
  }

  // 4. verify → JWT
  console.log('\n  [4] Verifying signature → JWT...')
  const verifyRes = await apiPost('/auth/verify', {
    walletAddress: safeAddress,
    signature,
    chain: 'ARBITRUM',
  })
  log('Verify response', verifyRes)

  if (verifyRes.status !== 200) throw new Error(`Auth failed — HTTP ${verifyRes.status}`)

  const jwt = verifyRes.body.jwt ?? verifyRes.body.authResponse?.jwt
  if (!jwt) throw new Error('No JWT in verify response')

  console.log('\n  ✓ AUTH SUCCESS')
  log('JWT (truncated)', jwt.slice(0, 40) + '...')

  return { jwt, safeAddress, ownerAddress, protocolKit }
}

// ─── EIP-712 withdrawal digest ───────────────────────────────────────────────

function buildWithdrawalDigest(domain, tokenAddress, poolContract, amount, deadline) {
  const eip712Domain = {
    name:              domain.name,
    version:           domain.version,
    chainId:           domain.chainId,
    verifyingContract: domain.verifyingContract,
  }
  const types = {
    Withdrawal: [
      { name: 'token',        type: 'address' },
      { name: 'poolContract', type: 'address' },
      { name: 'amount',       type: 'uint256' },
      { name: 'deadline',     type: 'uint256' },
    ],
  }
  return ethers.TypedDataEncoder.hash(eip712Domain, types, { token: tokenAddress, poolContract, amount, deadline })
}

/**
 * Sign the EIP-712 withdrawal digest with the Safe so the backend can verify
 * via EIP-1271: it calls isValidSignature(digest, signature) on the Safe contract,
 * which internally checks the owner's ETH_SIGN signature against the Safe message hash.
 *
 * Safe.isValidSignature flow:
 *   messageHash = keccak256(0x1901 ++ domainSeparator ++ keccak256(SAFE_MSG_TYPEHASH ++ keccak256(digest_bytes)))
 *   checkNSignatures(messageHash, ...) — owner must have signed messageHash via personal_sign (v=31/32)
 */
async function signWithdrawalWithSafe(protocolKit, withdrawalDigest) {
  const safeAddress = await protocolKit.getAddress()
  const chainId     = BigInt(await protocolKit.getChainId())
  const coder       = ethers.AbiCoder.defaultAbiCoder()

  const DOMAIN_SEP_TYPEHASH = ethers.keccak256(
    ethers.toUtf8Bytes('EIP712Domain(uint256 chainId,address verifyingContract)')
  )
  const SAFE_MSG_TYPEHASH = ethers.keccak256(
    ethers.toUtf8Bytes('SafeMessage(bytes message)')
  )

  const domainSeparator = ethers.keccak256(
    coder.encode(['bytes32', 'uint256', 'address'], [DOMAIN_SEP_TYPEHASH, chainId, safeAddress])
  )

  // abi.encode(bytes32 _dataHash) in Solidity = raw 32 bytes → keccak256 those bytes
  const messageHash = ethers.keccak256(ethers.getBytes(withdrawalDigest))

  const innerHash = ethers.keccak256(
    coder.encode(['bytes32', 'bytes32'], [SAFE_MSG_TYPEHASH, messageHash])
  )

  const dataHash = ethers.keccak256(
    ethers.concat([new Uint8Array([0x19, 0x01]), ethers.getBytes(domainSeparator), ethers.getBytes(innerHash)])
  )

  log('withdrawalDigest', withdrawalDigest)
  log('Safe dataHash', dataHash)

  // signHash → personal_sign → adjustVInSignature adds +4 → v=31/32
  // Safe checkNSignatures v>30: ecrecover(keccak256("\x19...:\n32" + dataHash), v-4, r, s) == owner ✓
  const safeSignature = await protocolKit.signHash(dataHash)
  log('Safe withdrawal signature', safeSignature.data)
  return safeSignature.data
}

// ─── submit withdrawal ───────────────────────────────────────────────────────

async function submitWithdrawal(jwt, safeAddress, protocolKit) {
  const walletAddress = process.env.WITHDRAWAL_WALLET_ADDRESS ?? safeAddress

  // Step 1: fetch balances to get the exact domain + token/pool addresses
  const { withdrawRequest, balanceRaw, chain } = await fetchWithdrawRequest(walletAddress)

  const { domain, value } = withdrawRequest

  const amount = ethers.MaxUint256

  // deadline: 1 minute from now (Unix seconds)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 60)

  section('Sign + POST /withdrawals')

  console.log('\n  [5] Signing EIP-712 withdrawal digest with Safe (EIP-1271)...')
  log('EIP-712 domain', domain)
  log('EIP-712 message', { token: value.token, poolContract: value.poolContract, amount: amount.toString(), deadline: deadline.toString() })

  const withdrawalDigest = buildWithdrawalDigest(domain, value.token, value.poolContract, amount, deadline)
  const signature = await signWithdrawalWithSafe(protocolKit, withdrawalDigest)

  const token = process.env.WITHDRAWAL_TOKEN ?? 'USDC'

  const body = {
    chain:        chain ?? (process.env.WITHDRAWAL_CHAIN ?? 'arbitrum'),
    token,
    walletAddress,
    amount:       amount.toString(),
    deadline:     deadline.toString(),
    signature,
    poolContract: value.poolContract,
  }

  log('Withdrawal request body', body)

  console.log('\n  [6] POST /withdrawals...')
  const res = await apiPost('/withdrawals', body, jwt)
  log('Withdrawal response', res)

  if (res.status === 200 || res.status === 201) {
    console.log('\n  ✓ WITHDRAWAL SUBMITTED')
  } else {
    console.log(`\n  ✗ WITHDRAWAL FAILED — HTTP ${res.status}`)
  }

  return res
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n========================================')
  console.log('  Metalend Withdrawal')
  console.log('========================================')
  console.log(`  API: ${API_BASE_URL}`)
  console.log(`  Safe: ${SAFE_ADDRESS ?? '(not set)'}`)

  const { jwt, safeAddress, ownerAddress, protocolKit } = await login()
  await submitWithdrawal(jwt, safeAddress, protocolKit)

  console.log('\n========================================')
  console.log('  Done')
  console.log('========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err.message)
  process.exit(1)
})
