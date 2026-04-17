import 'dotenv/config'
import SafeModule from '@safe-global/protocol-kit'
import { ethers } from 'ethers'

const Safe = SafeModule.default ?? SafeModule

const { API_KEY, ARBITRUM_RPC_URL, API_BASE_URL } = process.env

// Two Hardhat test keys — same as external tester used
const OWNER_1_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const OWNER_2_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'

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
  console.log('  2-of-2 Undeployed Safe SIWE Auth Test')
  console.log('========================================')

  const owner1 = new ethers.Wallet(OWNER_1_PK)
  const owner2 = new ethers.Wallet(OWNER_2_PK)

  console.log('\n  Owner 1:', owner1.address)
  console.log('  Owner 2:', owner2.address)
  console.log('  Threshold: 2')

  // Build 2-of-2 counterfactual Safe (owner1 as signer)
  const protocolKit = await Safe.init({
    provider: ARBITRUM_RPC_URL,
    signer: OWNER_1_PK,
    isL1SafeSingleton: true,
    predictedSafe: {
      safeAccountConfig: {
        owners: [owner1.address, owner2.address],
        threshold: 2,
        fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
        to: '0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54',
        data: '0xfe51f64300000000000000000000000029fcb43b46531bca003ddc8fcb67ffe91900c762',
        paymentReceiver: '0x5afe7A11E7000000000000000000000000000000',
      },
      safeDeploymentConfig: { saltNonce: '0', safeVersion: '1.4.1' },
    },
  })

  const safeAddress = await protocolKit.getAddress()
  const isDeployed = await protocolKit.isSafeDeployed()

  log('Counterfactual Safe address', safeAddress)
  log('Is deployed on live Arbitrum', isDeployed)

  // Get challenge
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

  const siweMessage = challengeRes.body.message

  // Owner 1 signs
  console.log('\n  [2] Owner 1 signing...')
  const safeMessage1 = protocolKit.createMessage(siweMessage)
  const signedByOwner1 = await protocolKit.signMessage(safeMessage1)

  // Owner 2 signs (needs its own protocolKit instance)
  console.log('  [2] Owner 2 signing...')
  const protocolKit2 = await Safe.init({
    provider: ARBITRUM_RPC_URL,
    signer: OWNER_2_PK,
    isL1SafeSingleton: true,
    predictedSafe: {
      safeAccountConfig: {
        owners: [owner1.address, owner2.address],
        threshold: 2,
        fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99',
        to: '0xBD89A1CE4DDe368FFAB0eC35506eEcE0b1fFdc54',
        data: '0xfe51f64300000000000000000000000029fcb43b46531bca003ddc8fcb67ffe91900c762',
        paymentReceiver: '0x5afe7A11E7000000000000000000000000000000',
      },
      safeDeploymentConfig: { saltNonce: '0', safeVersion: '1.4.1' },
    },
  })

  const safeMessage2 = protocolKit2.createMessage(siweMessage)
  // add owner1 signature first, then owner2 signs on top
  safeMessage2.addSignature(signedByOwner1.getSignature(owner1.address.toLowerCase()))
  const signedByBoth = await protocolKit2.signMessage(safeMessage2)

  const innerSig = signedByBoth.encodedSignatures()
  const signature = await wrapEip6492(protocolKit, innerSig)

  log('Inner signature length (bytes)', innerSig.slice(2).length / 2)
  log('Has EIP-6492 magic suffix', signature.toLowerCase().endsWith(EIP6492_MAGIC_SUFFIX))

  // Verify
  console.log('\n  [3] Sending to /auth/verify with chain: ARBITRUM...')
  const verifyBody = {
    walletAddress: safeAddress,
    signature,
    chain: 'ARBITRUM',
  }
  log('Request body', { ...verifyBody, signature: verifyBody.signature.slice(0, 80) + '...[truncated]' })
  log('Full signature', signature)
  const verifyRes = await apiPost('/auth/verify', verifyBody)
  log('Verify response', verifyRes)

  if (verifyRes.status === 200) {
    console.log('\n  ✓ AUTH SUCCESS — JWT received')
  } else if (verifyRes.status === 500) {
    console.log('\n  ✗ 500 CRASH — this is the bug (callVerifySignature uncaught exception)')
  } else {
    console.log(`\n  ✗ FAILED — HTTP ${verifyRes.status}`)
  }

  console.log('\n========================================\n')
}

main().catch(err => {
  console.error('\nFatal error:', err)
  process.exit(1)
})
