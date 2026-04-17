import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const { API_KEY, ARBITRUM_RPC_URL, OWNER_PRIVATE_KEY, API_BASE_URL } = process.env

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
  console.log('  L2 Singleton Undeployed Safe SIWE Test')
  console.log('  (simulates external tester scenario)')
  console.log('========================================')

  const owner = new ethers.Wallet(OWNER_PRIVATE_KEY)
  console.log('\n  Owner:', owner.address)
  console.log('  Singleton: SafeL2.sol (L2) — 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762')

  // isL1SafeSingleton NOT set (defaults to false) = uses SafeL2.sol
  // same as what the external tester's local fork used
  const protocolKit = await Safe.init({
    provider: ARBITRUM_RPC_URL,
    signer: OWNER_PRIVATE_KEY,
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

  const deployTx = await protocolKit.createSafeDeploymentTransaction()
  const singleton = '0x' + deployTx.data.slice(10, 74).slice(24)
  const safeAddress = await protocolKit.getAddress()
  const isDeployed = await protocolKit.isSafeDeployed()

  log('Singleton used', singleton)
  log('Counterfactual Safe address', safeAddress)
  log('Is deployed on live Arbitrum', isDeployed)

  // Challenge
  console.log('\n  [1] Requesting SIWE challenge...')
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

  // Sign
  console.log('\n  [2] Signing with L2 singleton Safe...')
  const safeMessage = protocolKit.createMessage(challengeRes.body.message)
  const signedMessage = await protocolKit.signMessage(safeMessage)
  const innerSig = signedMessage.encodedSignatures()
  const signature = await wrapEip6492(protocolKit, innerSig)

  log('Singleton in EIP-6492 deployment calldata', singleton)
  log('Has EIP-6492 magic suffix', signature.toLowerCase().endsWith(EIP6492_MAGIC_SUFFIX))

  // Verify
  console.log('\n  [3] Sending to /auth/verify with chain: ARBITRUM...')
  const verifyBody = { walletAddress: safeAddress, signature, chain: 'ARBITRUM' }
  log('Request body', { ...verifyBody, signature: signature.slice(0, 80) + '...[truncated]' })

  const verifyRes = await apiPost('/auth/verify', verifyBody)
  log('Verify response', verifyRes)

  if (verifyRes.status === 200) {
    console.log('\n  ✓ AUTH SUCCESS — JWT received (L2 singleton works fine)')
  } else if (verifyRes.status === 500) {
    console.log('\n  ✗ 500 CRASH REPRODUCED — this is the external tester\'s bug')
    console.log('  Fix: catch (e: Exception) in callVerifySignature (AuthManager.kt:635)')
  } else {
    console.log(`\n  ✗ FAILED — HTTP ${verifyRes.status} — ${verifyRes.body?.internalCode}`)
  }

  console.log('\n========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
