// The addresses the tests load the Lean programs at. A real deploy sets GATE_LEAN_ID and GATE_GUARD_ID to the deployed addresses instead.
import { getAddressDecoder } from '@solana/kit'
const fixed = byte => getAddressDecoder().decode(new Uint8Array(32).fill(byte))
export const LEAN_TEST_ID = fixed(0x1a)
export const GUARD_TEST_ID = fixed(0x1b)
if (import.meta.url === `file://${process.argv[1]}`) console.log(process.argv[2] === 'guard' ? GUARD_TEST_ID : LEAN_TEST_ID)
