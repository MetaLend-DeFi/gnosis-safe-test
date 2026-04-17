import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const {
  API_KEY,
  ARBITRUM_RPC_URL,
  OWNER_PRIVATE_KEY,
  SALT_NONCE,
  API_BASE_URL,
  SAFE_ADDRESS,
} = process.env


const EIP6492_MAGIC_SUFFIX = '6492649264926492649264926492649264926492649264926492649264926492'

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

// ─── build EIP-6492 wrapped signature ───────────────────────────────────────
// Safe SDK does not auto-wrap for counterfactual Safes, so we do it manually.
// Format: abi.encode(factoryAddress, factoryCalldata, innerSig) + magic_suffix

async function wrapEip6492(protocolKit, innerSignature) {
  const deploymentTx = await protocolKit.createSafeDeploymentTransaction()
  const factoryAddress = deploymentTx.to
  const factoryCalldata = deploymentTx.data

  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['address', 'bytes', 'bytes'],
    [factoryAddress, factoryCalldata, innerSignature]
  )

  // strip '0x' from encoded, append magic suffix
  return encoded + EIP6492_MAGIC_SUFFIX
}

// ─── setup counterfactual Safe ───────────────────────────────────────────────

async function buildCounterfactualSafe() {
  const provider = new ethers.JsonRpcProvider(ARBITRUM_RPC_URL)
  const signer = new ethers.Wallet(OWNER_PRIVATE_KEY, provider)
  const ownerAddress = await signer.getAddress()

  const saltNonce = SALT_NONCE ?? '0'
  const owners = [ownerAddress]
  const threshold = 1

  const protocolKit = await Safe.init({
    provider: ARBITRUM_RPC_URL,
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

  log('Owner EOA', ownerAddress)
  log('Counterfactual Safe address (predicted)', safeAddress)
  log('Is deployed on live Arbitrum', isDeployed)
  if (SAFE_ADDRESS) log('Expected Safe address (from .env)', SAFE_ADDRESS)
  log('Addresses match', safeAddress.toLowerCase() === SAFE_ADDRESS?.toLowerCase())

  return { protocolKit, safeAddress, ownerAddress }
}

// ─── single test run ─────────────────────────────────────────────────────────

async function runTest(label, chain, verifyPath = '/auth/verify') {
  section(`TEST: ${label}`)

  const { protocolKit, safeAddress } = await buildCounterfactualSafe()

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
    return
  }

  const siweMessage = challengeRes.body.message

  // 2. sign
  console.log('\n  [2] Signing with undeployed Safe...')
  let signature
  try {
    const safeMessage = protocolKit.createMessage(siweMessage)
    const signedMessage = await protocolKit.signMessage(safeMessage)
    const innerSig = signedMessage.encodedSignatures()

    signature = await wrapEip6492(protocolKit, innerSig)

    log('Inner signature', innerSig.slice(0, 80) + '...')
    log('EIP-6492 wrapped', signature.slice(0, 80) + '...')
    log('Has EIP-6492 magic suffix', signature.toLowerCase().endsWith(EIP6492_MAGIC_SUFFIX))
  } catch (err) {
    console.log('\n  ✗ Signing failed:', err.message)
    return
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
  } else {
    console.log(`\n  ✗ AUTH FAILED — HTTP ${verifyRes.status}`)
  }
}

// ─── main ────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n========================================')
  console.log('  Undeployed Safe SIWE Auth Test Suite')
  console.log('========================================')
  console.log(`  API: ${API_BASE_URL}`)
  console.log(`  Chain: ARBITRUM`)

  await runTest(
    'chain: "ARBITRUM" → /auth/verify',
    'ARBITRUM',
    '/auth/verify'
  )

  console.log('\n========================================')
  console.log('  Done')
  console.log('========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
