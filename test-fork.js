/**
 * Sign SIWE with a counterfactual Safe against a *local* fork of Arbitrum One (chainId 42161),
 * then verify against the live Metalend API (same flow as index.js; RPC is localhost).
 *
 * Option A — Hardhat (see https://v2.hardhat.org/hardhat-network/docs/guides/forking-other-networks):
 *   1. hardhat.config.cjs forks from FORK_URL or ARBITRUM_RPC_URL with chainId 42161.
 *   2. npx hardhat node
 *   3. node test-fork.js
 *   This script calls hardhat_mine once when supported so eth_call at "latest" is past the fork
 *   tip (avoids EDR "No known hardfork for execution on historical block" on Arbitrum).
 *
 * Option B — Anvil (Foundry), often simpler for L2 forks:
 *   anvil --fork-url "$ARBITRUM_RPC_URL" --chain-id 42161 --host 127.0.0.1 --port 8545
 *
 * Env:
 *   - LOCAL_RPC_URL (default http://127.0.0.1:8545)
 *   - SKIP_FORK_MINE=1 — skip the one-block mine (Hardhat may then fail on Safe.init until you mine manually)
 *   - FUND_OWNER_ON_FORK=1 — hardhat_setBalance 1 ETH on owner (Hardhat only; ignored on Anvil if unsupported)
 */
import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const {
  API_KEY,
  OWNER_PRIVATE_KEY,
  API_BASE_URL,
  SALT_NONCE,
  SAFE_ADDRESS,
} = process.env

const LOCAL_RPC_URL = process.env.LOCAL_RPC_URL ?? 'http://127.0.0.1:8545'
const ARBITRUM_CHAIN_ID = 42161n
const EIP6492_MAGIC_SUFFIX = '6492649264926492649264926492649264926492649264926492649264926492'

const BASE_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json',
  'accept-language': 'en-US,en;q=0.7',
  origin: 'https://metalend-defi.github.io',
  referer: 'https://metalend-defi.github.io/',
  'x-api-key': API_KEY,
}

function log(label, value) {
  if (typeof value === 'object') {
    console.log(`\n  ${label}:`, JSON.stringify(value, null, 4))
  } else {
    console.log(`\n  ${label}: ${value}`)
  }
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

async function wrapEip6492(protocolKit, innerSignature) {
  const deploymentTx = await protocolKit.createSafeDeploymentTransaction()
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'bytes', 'bytes'],
    [deploymentTx.to, deploymentTx.data, innerSignature]
  )
  return encoded + EIP6492_MAGIC_SUFFIX
}

/** Best-effort: fund owner on Hardhat fork (no-op if RPC does not support hardhat_setBalance). */
async function tryFundOwnerOnFork(provider, address) {
  if (process.env.FUND_OWNER_ON_FORK !== '1') return
  try {
    const oneEth = '0x' + (10n ** 18n).toString(16)
    await provider.send('hardhat_setBalance', [address, oneEth])
    console.log('\n  Funded owner on fork (1 ETH via hardhat_setBalance)')
  } catch {
    console.log('\n  (hardhat_setBalance unavailable — continuing; signing may still work)')
  }
}

/**
 * After forking, eth_call at the fork tip can hit Hardhat/EDR historical hardfork resolution bugs on
 * Arbitrum. Mining once makes "latest" > fork block so calls use the node hardfork instead.
 */
async function tryAdvancePastForkTip(provider) {
  if (process.env.SKIP_FORK_MINE === '1') return
  try {
    await provider.send('hardhat_mine', ['0x1'])
    console.log('\n  Mined 1 block (hardhat_mine) so Safe RPC reads use post-fork context')
  } catch {
    // Anvil / other nodes: not an error
  }
}

async function buildCounterfactualSafe() {
  const provider = new ethers.JsonRpcProvider(LOCAL_RPC_URL)
  await tryAdvancePastForkTip(provider)
  const network = await provider.getNetwork()

  if (network.chainId !== ARBITRUM_CHAIN_ID) {
    console.error(`
  ✗ Wrong chainId from ${LOCAL_RPC_URL}: got ${network.chainId}, need ${ARBITRUM_CHAIN_ID}.
  Hardhat defaults to 31337 — set chainId: 42161 under networks.hardhat in hardhat.config.cjs
  (see https://v2.hardhat.org/hardhat-network/docs/guides/forking-other-networks).
`)
    process.exit(1)
  }

  const signer = new ethers.Wallet(OWNER_PRIVATE_KEY, provider)
  const ownerAddress = await signer.getAddress()
  await tryFundOwnerOnFork(provider, ownerAddress)

  const saltNonce = SALT_NONCE ?? '0'
  const owners = [ownerAddress]
  const threshold = 1

  const protocolKit = await Safe.init({
    provider: LOCAL_RPC_URL,
    signer: OWNER_PRIVATE_KEY,
    isL1SafeSingleton: true,
    predictedSafe: {
      safeAccountConfig: {
        owners,
        threshold,
        fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
        to: '0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54',
        data: '0xfe51f64300000000000000000000000029fcb43b46531bca003ddc8fcb67ffe91900c762',
        paymentReceiver: '0x5afe7A11E7000000000000000000000000000000',
      },
      safeDeploymentConfig: {
        saltNonce,
        safeVersion: '1.4.1',
      },
    },
  })

  const safeAddress = await protocolKit.getAddress()
  const isDeployed = await protocolKit.isSafeDeployed()

  log('Fork RPC', LOCAL_RPC_URL)
  log('Chain ID (must match API ARBITRUM)', network.chainId.toString())
  log('Owner EOA', ownerAddress)
  log('Counterfactual Safe address (predicted)', safeAddress)
  log('Is deployed on fork', isDeployed)
  if (SAFE_ADDRESS) log('Expected Safe address (from .env)', SAFE_ADDRESS)
  if (SAFE_ADDRESS) log('Addresses match', safeAddress.toLowerCase() === SAFE_ADDRESS.toLowerCase())

  return { protocolKit, safeAddress, ownerAddress }
}

async function main() {
  console.log('\n========================================')
  console.log('  Forked Arbitrum (local) → Metalend API verify')
  console.log('========================================')
  console.log(`  API: ${API_BASE_URL}`)
  console.log(`  Local fork RPC: ${LOCAL_RPC_URL}`)

  const { protocolKit, safeAddress } = await buildCounterfactualSafe()

  console.log('\n  [1] Requesting SIWE challenge (chain: ARBITRUM)...')
  const challengeRes = await apiPost('/auth/challenge', {
    walletAddress: safeAddress,
    siweDomain: 'api.metalend.tech',
    siweUri: 'https://api.metalend.tech',
    siweStatement: 'Sign in with Ethereum to Metalend',
    chain: 'ARBITRUM',
  })
  log('Challenge response', challengeRes)

  if (challengeRes.status !== 200) {
    console.log('\n  ✗ Challenge failed — stopping.')
    return
  }

  const siweMessage = challengeRes.body.message
  const chainIdInMessage = siweMessage.match(/Chain ID: (\d+)/)?.[1]
  log('Chain ID in SIWE message', chainIdInMessage)

  console.log('\n  [2] Signing with Safe via fork (EIP-712 domain chainId should be 42161)...')
  let signature
  try {
    const safeMessage = protocolKit.createMessage(siweMessage)
    const signedMessage = await protocolKit.signMessage(safeMessage)
    const innerSig = signedMessage.encodedSignatures()
    signature = await wrapEip6492(protocolKit, innerSig)
    log('Has EIP-6492 magic suffix', signature.toLowerCase().endsWith(EIP6492_MAGIC_SUFFIX))
  } catch (err) {
    console.log('\n  ✗ Signing failed:', err.message)
    return
  }

  console.log('\n  [3] POST /auth/verify (live API; validates against real Arbitrum state)...')
  const verifyRes = await apiPost('/auth/verify', {
    walletAddress: safeAddress,
    signature,
    chain: 'ARBITRUM',
  })
  log('Verify response', verifyRes)

  if (verifyRes.status === 200) {
    console.log('\n  ✓ AUTH SUCCESS')
    const jwt = verifyRes.body.jwt ?? verifyRes.body.authResponse?.jwt
    if (jwt) log('JWT (truncated)', jwt.slice(0, 40) + '...')
  } else {
    console.log(`\n  ✗ AUTH FAILED — HTTP ${verifyRes.status}`)
  }

  console.log('\n========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
