// Solana to an EVM chain with Circle CCTP V2: the vault burns USDC, and Circle's Forwarding Service mints it on
// the other side. The burn is one ordinary approved order, so the gate and executor programs need no change.
import { address, getAddressEncoder, getProgramDerivedAddress, createKeyPairSignerFromPrivateKeyBytes } from '@solana/kit'
import { sha256 } from '@noble/hashes/sha2.js'
import * as gate from './index.mjs'

export const MESSAGE_TRANSMITTER = address('CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC')
export const TOKEN_MESSENGER = address('CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe')
export const USDC_MINT = { mainnet: address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), devnet: address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU') }
/** Circle's number for each chain. */
export const DOMAIN = { ethereum: 0, xlayer: 37, base: 6, arbitrum: 3, optimism: 2, polygon: 7 }
/** The account Circle's program keeps the sent message in: 428 bytes plus the hook. Its rent comes back after 5 days. */
export const EVENT_LEN = 460

const enc = getAddressEncoder(), text = new TextEncoder()
const pda = async (programAddress, ...seeds) => (await getProgramDerivedAddress({ programAddress, seeds }))[0]
const le = (bytes, v) => Uint8Array.from({ length: bytes }, (_, i) => Number(BigInt(v) >> BigInt(8 * i) & 255n))
const hex = s => Uint8Array.from(s.match(/../g), h => parseInt(h, 16))

/** An EVM address as the 32 bytes CCTP mints to. */
export function evmRecipient(evm) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(evm) || /^0x0{40}$/.test(evm)) throw new Error('that is not an EVM address')
  return hex('0'.repeat(24) + evm.slice(2))
}

/** Circle's Forwarding Service mints for you when the hook starts with this. */
export const FORWARD_HOOK = Uint8Array.from([...text.encode('cctp-forward'), ...new Uint8Array(20)])

/** The most Circle may take, from https://iris-api.circle.com/v2/burn/USDC/fees/5/<domain>?forward=true */
export function maxBridgeFee(amount, quote) {
  const milliBps = BigInt(Math.ceil(quote.minimumFee * 1000))
  return (amount * milliBps + 9_999_999n) / 10_000_000n + BigInt(quote.forwardFee.high)
}

/** The order that burns `amount` of the vault's USDC for `evm` on `domain`, and the one-off signer it needs:
 * `seed` makes the account that records the message. The vault pays that account's rent. */
export async function bridgeAction({ authority, mint, domain, evm, amount, maxFee, seed = crypto.getRandomValues(new Uint8Array(32)) }) {
  const event = await createKeyPairSignerFromPrivateKeyBytes(seed)
  const tm = (...s) => pda(TOKEN_MESSENGER, ...s)
  const from = await pda(gate.ATA_PROGRAM, enc.encode(authority), enc.encode(gate.TOKEN_PROGRAM), enc.encode(mint))
  const a = (address, writable = false, signer = false) => ({ address, writable, signer })
  const accounts = [
    a(authority, false, true), a(authority, true, true), a(await tm('sender_authority')), a(from, true),
    a(await tm('denylist_account', enc.encode(authority))), a(await pda(MESSAGE_TRANSMITTER, 'message_transmitter'), true),
    a(await tm('token_messenger')), a(await tm('remote_token_messenger', String(domain))), a(await tm('token_minter')),
    a(await tm('local_token', enc.encode(mint)), true), a(mint, true), a(event.address, true, true),
    a(MESSAGE_TRANSMITTER), a(TOKEN_MESSENGER), a(gate.TOKEN_PROGRAM), a(gate.SYSTEM_PROGRAM),
    a(await tm('__event_authority')), a(TOKEN_MESSENGER),
  ]
  const data = Uint8Array.from([
    ...sha256(text.encode('global:deposit_for_burn_with_hook')).subarray(0, 8),
    ...le(8, amount), ...le(4, domain), ...evmRecipient(evm), ...new Uint8Array(32), ...le(8, maxFee), ...le(4, 1000),
    ...le(4, FORWARD_HOOK.length), ...FORWARD_HOOK,
  ])
  return { action: { program: TOKEN_MESSENGER, accounts, data }, event, seed }
}
