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

function sleep(ms) {
  console.log(`\n  ⏳ Waiting ${ms / 1000}s for rate limit...`)
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function apiPost(path, body) {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: BASE_HEADERS,
    body: JSON.stringify(body),
  })
  const json = await res.json()
  return { status: res.status, body: json }
}

async function apiPut(path, body, jwt) {
  const headers = {
    ...BASE_HEADERS,
    ...(jwt ? { authorization: `Bearer ${jwt}` } : {}),
  }
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = { raw: text }
  }
  return { status: res.status, body: parsed }
}

/**
 * Same payload as widget `getAndSignRebalancingConfigArgs` (rebalancerUtils.ts):
 * keccak256(abi.encode(manager, uint8[] protocols, address[] pools, uint32[] domains, uint256 cap))
 */
function getMetalendRebalancingConfigDigest({
  rebalancingManagerAddress,
  approvedProtocols,
  approvedPoolContracts,
  approvedDestinationDomains,
  spendingCapRaw = 0n,
}) {
  const abiCoder = ethers.AbiCoder.defaultAbiCoder()
  const encoded = abiCoder.encode(
    ['address', 'uint8[]', 'address[]', 'uint32[]', 'uint256'],
    [
      rebalancingManagerAddress,
      approvedProtocols,
      approvedPoolContracts,
      approvedDestinationDomains,
      spendingCapRaw,
    ]
  )
  return ethers.keccak256(encoded)
}

/**
 * Sign rebalancing allow-list args with an EOA wallet (Metalend / widget-compatible).
 *
 * @param {ethers.Wallet} wallet
 * @param {object} params
 * @param {string} params.rebalancingManagerAddress
 * @param {number[]} params.approvedProtocols
 * @param {string[]} params.approvedPoolContracts
 * @param {number[]} params.approvedDestinationDomains
 * @param {bigint} [params.spendingCapRaw]
 * @param {boolean} [params.isCoinbaseApp] — matches widget: false = signMessage({ raw: hash }), true = signMessage(hash as UTF-8 string path)
 */
async function signMetalendRebalancingConfig(wallet, params) {
  const {
    rebalancingManagerAddress,
    approvedProtocols,
    approvedPoolContracts,
    approvedDestinationDomains,
    spendingCapRaw = 0n,
    isCoinbaseApp = false,
  } = params

  const n = approvedProtocols.length
  if (
    approvedPoolContracts.length !== n ||
    approvedDestinationDomains.length !== n
  ) {
    throw new Error(
      'approvedProtocols, approvedPoolContracts, and approvedDestinationDomains must have the same length'
    )
  }

  const digest = getMetalendRebalancingConfigDigest({
    rebalancingManagerAddress,
    approvedProtocols,
    approvedPoolContracts,
    approvedDestinationDomains,
    spendingCapRaw,
  })

  const signature = isCoinbaseApp
    ? await wallet.signMessage(digest)
    : await wallet.signMessage(ethers.getBytes(digest))

  return {
    approvedProtocols,
    approvedPoolContracts,
    approvedDestinationDomains,
    spendingCapRaw: spendingCapRaw.toString(),
    configDigest: digest,
    signature,
  }
}

/**
 * Safe 1-of-1: sign the same EIP-191 digest the API verifies (see ApiValidation.validateConfigSignature).
 */
async function signMetalendRebalancingConfigWithSafe(protocolKit, configDigestHex) {
  const safeAddress = await protocolKit.getAddress()
  const chainId = BigInt(await protocolKit.getChainId())
  const coder = ethers.AbiCoder.defaultAbiCoder()

  // mirrors MessageHashUtils.toEthSignedMessageHash(messageHash) in the contract
  const ethSignedMessageHash = ethers.hashMessage(ethers.getBytes(configDigestHex))

  // mirrors Safe.getMessageHash(abi.encode(ethSignedMessageHash)) — what checkNSignatures verifies against
  const DOMAIN_SEP_TYPEHASH = ethers.keccak256(
    ethers.toUtf8Bytes('EIP712Domain(uint256 chainId,address verifyingContract)')
  )
  const SAFE_MSG_TYPEHASH = ethers.keccak256(
    ethers.toUtf8Bytes('SafeMessage(bytes message)')
  )
  const domainSeparator = ethers.keccak256(
    coder.encode(['bytes32', 'uint256', 'address'], [DOMAIN_SEP_TYPEHASH, chainId, safeAddress])
  )
  const innerHash = ethers.keccak256(
    coder.encode(
      ['bytes32', 'bytes32'],
      [SAFE_MSG_TYPEHASH, ethers.keccak256(ethers.getBytes(ethSignedMessageHash))]
    )
  )
  const dataHash = ethers.keccak256(
    ethers.concat([new Uint8Array([0x19, 0x01]), ethers.getBytes(domainSeparator), ethers.getBytes(innerHash)])
  )

  // signHash uses personal_sign internally → adjustVInSignature adds +4 → v=31/32
  // Safe checkNSignatures v>30 branch: ecrecover(keccak256("\x19Ethereum Signed Message:\n32" + dataHash), v-4, r, s) ✓
  const safeSignature = await protocolKit.signHash(dataHash)
  return safeSignature.data
}

// ─── setup deployed Safe ─────────────────────────────────────────────────────

async function buildDeployedSafe() {
  if (!SAFE_ADDRESS) {
    throw new Error(
      'SAFE_ADDRESS is required in .env (on-chain Safe you authenticate as)'
    )
  }

  const provider = new ethers.JsonRpcProvider(ARBITRUM_RPC_URL)
  const signer = new ethers.Wallet(OWNER_PRIVATE_KEY, provider)
  const ownerAddress = await signer.getAddress()

  const protocolKit = await Safe.init({
    provider: ARBITRUM_RPC_URL,
    signer: OWNER_PRIVATE_KEY,
    safeAddress: SAFE_ADDRESS,
  })

  const safeAddress = await protocolKit.getAddress()
  const isDeployed = await protocolKit.isSafeDeployed()

  log('Owner EOA (signer)', ownerAddress)
  log('Safe address', safeAddress)
  log('Is deployed at Safe address', isDeployed)
  if (!isDeployed) {
    console.log(
      '\n  ⚠ No contract code at SAFE_ADDRESS — deploy the Safe or fix RPC/address.'
    )
  }

  return { protocolKit, safeAddress, ownerAddress }
}

// ─── single test run ─────────────────────────────────────────────────────────

async function runTest(label, chain, verifyPath = '/auth/verify') {
  section(`TEST: ${label}`)

  let protocolKit
  let safeAddress
  let ownerAddress
  try {
    ;({ protocolKit, safeAddress, ownerAddress } = await buildDeployedSafe())
  } catch (err) {
    console.log('\n  ✗', err.message)
    return null
  }

  // 1. get challenge
  console.log('\n  [1] Requesting SIWE challenge...')
  const challengeRes = await apiPost('/auth/challenge', {
    walletAddress: safeAddress,
    siweDomain: 'api.metalend.tech',
    siweUri: 'https://api.metalend.tech',
    siweStatement: 'Sign in with Ethereum to Metalend',
    ...(chain ? { chain } : {}),
  })
  log('Challenge response', challengeRes)

  if (challengeRes.status !== 200) {
    console.log('\n  ✗ Challenge failed — stopping test.')
    return null
  }

  const siweMessage = challengeRes.body.message

  // 2. sign (deployed Safe — standard Safe contract signature, no EIP-6492)
  console.log('\n  [2] Signing with deployed Safe...')
  let signature
  try {
    const safeMessage = protocolKit.createMessage(siweMessage)
    const signedMessage = await protocolKit.signMessage(safeMessage)
    signature = signedMessage.encodedSignatures()

    log('Safe signature (truncated)', signature.slice(0, 80) + '...')
  } catch (err) {
    console.log('\n  ✗ Signing failed:', err.message)
    return null
  }

  // 3. verify
  console.log(`\n  [3] Sending to ${verifyPath}...`)
  const verifyRes = await apiPost(verifyPath, {
    walletAddress: safeAddress,
    signature,
    ...(chain ? { chain } : {}),
  })
  log('Verify response', verifyRes)

  if (verifyRes.status === 200) {
    console.log('\n  ✓ AUTH SUCCESS — JWT received')
    const jwt = verifyRes.body.jwt ?? verifyRes.body.authResponse?.jwt
    if (jwt) log('JWT (truncated)', jwt.slice(0, 40) + '...')
    return { jwt, protocolKit, safeAddress, ownerAddress }
  }
  console.log(`\n  ✗ AUTH FAILED — HTTP ${verifyRes.status}`)
  return null
}

/**
 * Same shape as widget ConfigCreateOrUpdateRequest + backend optional chain.
 * Set SIGN_REBALANCING_CONFIG=0 to skip. Needs JWT (from auth or METALEND_JWT).
 */
async function maybeSignRebalancingConfigDemo(authContext) {
  if (process.env.SIGN_REBALANCING_CONFIG === '0') {
    console.log('\n  (Skipping rebalancing config demo — SIGN_REBALANCING_CONFIG=0)')
    return
  }

  section('Metalend rebalancing config: sign + PUT /config')

  if (!OWNER_PRIVATE_KEY) {
    console.log('\n  ✗ OWNER_PRIVATE_KEY missing — skip.')
    return
  }

  const jwt = authContext?.jwt ?? process.env.METALEND_JWT
  if (!jwt) {
    console.log('\n  ✗ No JWT (auth failed or set METALEND_JWT) — skip PUT /config.')
    return
  }

  const rebalancingManagerAddress =
    process.env.REBALANCING_MANAGER_ADDRESS ??
    '0x0de1AFc04a6ff8d12E27f942d7903b07Cc58FeC4'

  const approvedProtocols = [1]
  const approvedPoolContracts = [
    '0x7c574174da4b2be3f705c6244b4bfa0815a8b3ed'
  ]
  const approvedDestinationDomains = [3]
  const spendingCapRaw = process.env.REBALANCING_SPENDING_CAP_RAW
    ? BigInt(process.env.REBALANCING_SPENDING_CAP_RAW)
    : 0n
  const isCoinbaseApp = process.env.REBALANCING_SIGN_COINBASE_APP === '1'

  const useEoaSig = process.env.CONFIG_SIGNATURE_SIGNER === 'eoa'
  const wallet = new ethers.Wallet(OWNER_PRIVATE_KEY)
  const ownerAddress = await wallet.getAddress()
  const configWalletAddress =
    process.env.CONFIG_WALLET_ADDRESS ??
    (useEoaSig ? ownerAddress : authContext?.safeAddress)

  if (!configWalletAddress) {
    console.log('\n  ✗ CONFIG_WALLET_ADDRESS / safeAddress missing — skip.')
    return
  }

  log('config walletAddress (must match JWT)', configWalletAddress)
  log('rebalancingManagerAddress', rebalancingManagerAddress)

  const digest = getMetalendRebalancingConfigDigest({
    rebalancingManagerAddress,
    approvedProtocols,
    approvedPoolContracts,
    approvedDestinationDomains,
    spendingCapRaw,
  })
  log('configDigest', digest)

  let signature
  try {
    signature = await signMetalendRebalancingConfigWithSafe(
      authContext.protocolKit,
      digest
    )
  } catch (err) {
    console.log('\n  ✗ Config sign failed:', err.message)
    return
  }

  log('signature (truncated)', signature.slice(0, 80) + '...')

  const token = process.env.REBALANCING_TOKEN ?? 'USDC'
  const includeRewardsApy = process.env.INCLUDE_REWARDS_APY !== '0'
  const requiredTvl = Number(process.env.REQUIRED_TVL ?? 0)
  const requiredLiquidityMultiplier = Number(process.env.REQUIRED_LIQ_MULT ?? 0)
  const configChain = process.env.CONFIG_CHAIN ?? 'ARBITRUM'

  const putBody = {
    walletAddress: configWalletAddress,
    token,
    chain: configChain,
    protocolIds: approvedProtocols,
    poolAddresses: approvedPoolContracts,
    domainIds: approvedDestinationDomains,
    includeRewardsApy,
    requiredTvl,
    requiredLiquidityMultiplier,
    collateralExposure: null,
    spendingCapRaw: spendingCapRaw.toString(),
    signature,
  }

  console.log('\n  [4] PUT /config (widget / useUpdateRebalancerConfig shape)...')
  const putRes = await apiPut('/config', putBody, jwt)
  log('PUT /config response', putRes)

  if (putRes.status === 200 || putRes.status === 201) {
    console.log('\n  ✓ CONFIG SAVED —', putRes.body?.operation ?? putRes.body)
  } else {
    console.log(`\n  ✗ CONFIG PUT FAILED — HTTP ${putRes.status}`)
  }
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n========================================')
  console.log('  Deployed Safe SIWE Auth & Signature')
  console.log('========================================')
  console.log(`  API: ${API_BASE_URL}`)
  console.log(`  Chain: ARBITRUM`)
  console.log(`  Safe: SAFE_ADDRESS from .env (must be deployed on this RPC)`)

  const authContext = await runTest(
    'chain: "ARBITRUM" → /auth/verify',
    'ARBITRUM',
    '/auth/verify'
  )

  await maybeSignRebalancingConfigDemo(authContext)

  console.log('\n========================================')
  console.log('  Done')
  console.log('========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
