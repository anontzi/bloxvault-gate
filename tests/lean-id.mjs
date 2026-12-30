// The address the tests load the Lean program at. A real deploy sets GATE_LEAN_ID to the deployed address instead.
import { getAddressDecoder } from '@solana/kit'
export const LEAN_TEST_ID = getAddressDecoder().decode(new Uint8Array(32).fill(0x1a))
if (import.meta.url === `file://${process.argv[1]}`) console.log(LEAN_TEST_ID)
