/**
 * Minimal Hardhat config: fork Arbitrum One with chainId 42161 so local EIP-712 matches
 * Metalend's ARBITRUM SIWE / signature verification.
 *
 * Load .env for ARBITRUM_RPC_URL (or set FORK_URL). Optional: FORK_BLOCK_NUMBER for pinning.
 *
 * Run: npx hardhat node
 */
require('dotenv').config()

const forkUrl = process.env.FORK_URL || process.env.ARBITRUM_RPC_URL || 'https://arb1.arbitrum.io/rpc'
const blockNumber = process.env.FORK_BLOCK_NUMBER
  ? Number.parseInt(process.env.FORK_BLOCK_NUMBER, 10)
  : undefined

/** @type {import('hardhat/config').HardhatUserConfig} */
module.exports = {
  solidity: '0.8.28',
  networks: {
    hardhat: {
      // Must match ARBITRUM (42161) so Safe EIP-712 domain matches the API SIWE message.
      chainId: 42161,
      forking: {
        url: forkUrl,
        ...(Number.isFinite(blockNumber) ? { blockNumber } : {}),
      },
    },
  },
}
