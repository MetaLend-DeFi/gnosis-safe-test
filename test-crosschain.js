import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const { API_KEY, OWNER_PRIVATE_KEY, API_BASE_URL } = process.env

// Arbitrum Sepolia testnet — chainId 421614 (vs live Arbitrum chainId 42161)
const ARBITRUM_SEPOLIA_RPC = 'https://sepolia-rollup.arbitrum.io/rpc'

const EIP6492_MAGIC_SUFFIX = '6492649264926492649264926492649264926492649264926492649264926492'

const BASE_HEADERS = {
  'content-type': 'application/json',
  'accept': 'application/json',
  'accept-language': 'en-US,en;q=0.7',
  'origin': 'https://metalend-defi.github.io',
  'referer': 'https://metalend-defi.github.io/',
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

async function main() {
  console.log('\n========================================')
  console.log('  Cross-Chain Signature Test')
  console.log('  Sign on Arbitrum SEPOLIA (chainId 421614)')
  console.log('  Verify against live ARBITRUM (chainId 42161)')
  console.log('  Expected: 401 INVALID_SIGNATURE (not 500)')
  console.log('========================================')

  const owner = new ethers.Wallet(OWNER_PRIVATE_KEY)
  console.log('\n  Owner:', owner.address)

  // Init Safe against Arbitrum Sepolia RPC
  // The Safe SDK will use chainId=421614 in the EIP-712 domain separator when signing
  const protocolKit = await Safe.init({
    provider: ARBITRUM_SEPOLIA_RPC,
    signer: OWNER_PRIVATE_KEY,
    isL1SafeSingleton: true,
    predictedSafe: {
      safeAccountConfig: {
        owners: [owner.address],
        threshold: 1,
        fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
        to: '0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54',
        data: '0xfe51f64300000000000000000000000029fcb43b46531bca003ddc8fcb67ffe91900c762',
        paymentReceiver: '0x5afe7A11E7000000000000000000000000000000',
      },
      safeDeploymentConfig: { saltNonce: '0', safeVersion: '1.4.1' },
    },
  })

  const safeAddress = await protocolKit.getAddress()
  const provider = new ethers.JsonRpcProvider(ARBITRUM_SEPOLIA_RPC)
  const network = await provider.getNetwork()

  log('Safe address (same on both chains — CREATE2 is chain-agnostic)', safeAddress)
  log('Signing with chainId', network.chainId.toString())

  // [1] Get challenge from live API — server generates SIWE with Chain ID: 42161
  console.log('\n  [1] Getting challenge from live API (will have Chain ID: 42161 in SIWE message)...')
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
  log('Chain ID embedded in SIWE message (from live API)', chainIdInMessage)

  // [2] Sign with Sepolia Safe — domain separator uses chainId=421614
  // but SIWE message content says chainId=42161
  console.log('\n  [2] Signing with Arbitrum SEPOLIA Safe (domain separator chainId=421614)...')
  const safeMessage = protocolKit.createMessage(siweMessage)
  const signedMessage = await protocolKit.signMessage(safeMessage)
  const innerSig = signedMessage.encodedSignatures()
  const signature = await wrapEip6492(protocolKit, innerSig)

  log('Has EIP-6492 magic suffix', signature.toLowerCase().endsWith(EIP6492_MAGIC_SUFFIX))

  // [3] Submit to live API with chain: ARBITRUM
  // Backend eth_calls live Arbitrum (chainId=42161)
  // UniversalSignatureValidator simulates Safe deployment and calls isValidSignature
  // isValidSignature checks domain separator with chainId=42161 — mismatch with our signature
  console.log('\n  [3] Submitting to /auth/verify with chain: ARBITRUM (live)...')
  const verifyRes = await apiPost('/auth/verify', {
    walletAddress: safeAddress,
    signature,
    chain: 'ARBITRUM',
  })
  log('Verify response', verifyRes)

  if (verifyRes.status === 200) {
    console.log('\n  ? UNEXPECTED SUCCESS — signatures may be chain-agnostic in this config')
  } else if (verifyRes.status === 401) {
    console.log('\n  ✓ EXPECTED — 401 INVALID_SIGNATURE')
    console.log('  Proof: cross-chain signatures are correctly rejected (not a 500 crash)')
    console.log('  The fix works — callVerifySignature handles null/error gracefully')
  } else if (verifyRes.status === 500) {
    console.log('\n  ✗ 500 CRASH — fix not deployed yet')
    console.log('  Fix: result.value ?: "0x00" and catch (e: Exception) in AuthManager.kt:634')
  } else {
    console.log(`\n  ✗ HTTP ${verifyRes.status} — ${verifyRes.body?.internalCode ?? JSON.stringify(verifyRes.body)}`)
  }

  console.log('\n========================================')
  console.log('  Summary:')
  console.log('  - Same Safe address on both chains (CREATE2 is deterministic, chain-agnostic)')
  console.log('  - Signatures ARE chain-bound via EIP-712 domain separator (includes chainId)')
  console.log('  - Signing on Sepolia (421614) vs verifying on Mainnet (42161) = mismatch')
  console.log('  - Before fix: null result.value → NPE → 500')
  console.log('  - After fix:  null result.value → "0x00" → 401 INVALID_SIGNATURE')
  console.log('========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
