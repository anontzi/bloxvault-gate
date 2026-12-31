// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

// A user's vault on an EVM chain. Anything can be sent to it. Nothing leaves it without two
// signatures over the same order: the user's EVM wallet and their ML-DSA-44 key.
// No owner of ours, no upgrade, no pause: new features are new orders, signed by the user.

contract BloxVault {
    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    address public immutable verifier; // takes public key | signature | message, answers 1 or 0
    address public immutable wallet; // the EVM key
    bytes32 public immutable keyHash; // keccak256 of the 1312-byte ML-DSA-44 public key
    uint256 public nonce;
    bool private transient running;

    event Executed(uint256 indexed nonce, bytes32 orderHash);

    constructor(address verifier_, address wallet_, bytes32 keyHash_) {
        require(wallet_ != address(0), "no wallet");
        verifier = verifier_;
        wallet = wallet_;
        keyHash = keyHash_;
    }

    receive() external payable {}

    // What both keys sign. Binds the chain, this vault, the order number and the expiry.
    function orderHash(Call[] calldata calls, uint256 deadline) public view returns (bytes32) {
        return keccak256(abi.encode("BloxVault order v1", block.chainid, address(this), nonce, deadline, calls));
    }

    // Anyone may send the transaction; only the two signatures decide what happens.
    function execute(
        Call[] calldata calls,
        uint256 deadline,
        bytes calldata walletSignature,
        bytes calldata key,
        bytes calldata signature
    ) external {
        require(!running, "reentered");
        running = true;
        require(block.timestamp <= deadline, "expired");
        bytes32 h = orderHash(calls, deadline);
        require(_signer(h, walletSignature) == wallet, "wallet signature");
        require(keccak256(key) == keyHash, "wrong ML-DSA key");
        require(_mldsa(h, key, signature), "ML-DSA signature");
        emit Executed(nonce++, h);
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory out) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(out, 32), mload(out))
                }
            }
        }
        running = false;
    }

    // Both lengths are fixed: the verifier reads the three parts by position.
    function _mldsa(bytes32 h, bytes calldata key, bytes calldata signature) private view returns (bool) {
        if (key.length != 1312 || signature.length != 2420) return false;
        (bool ok, bytes memory out) = verifier.staticcall(abi.encodePacked(key, signature, h));
        // A missing or failing verifier answers nothing: only an explicit 1 counts.
        return ok && out.length == 32 && abi.decode(out, (uint256)) == 1;
    }

    function _signer(bytes32 h, bytes calldata sig) private pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 message = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
        return ecrecover(message, uint8(sig[64]), bytes32(sig[0:32]), bytes32(sig[32:64]));
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xf23a6e61;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return 0xbc197c81;
    }
}

contract BloxVaultFactory {
    // keccak256 of vendor/ml-dsa-fv/mldsa44.hex: the factory refuses any other verifier.
    bytes32 public constant VERIFIER_CODEHASH = 0x13df06348f64aa7307964c1fcf7464ccf47f39d18d6b0321721fd161295523df;
    address public immutable verifier;

    constructor(address verifier_) {
        require(verifier_.codehash == VERIFIER_CODEHASH, "wrong verifier");
        verifier = verifier_;
    }

    function vaultAddress(address wallet, bytes32 keyHash, bytes32 salt) public view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(BloxVault).creationCode, abi.encode(verifier, wallet, keyHash)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, code)))));
    }

    // The address can hold funds before this is ever called.
    function create(address wallet, bytes32 keyHash, bytes32 salt) external returns (address at) {
        at = vaultAddress(wallet, keyHash, salt);
        if (at.code.length == 0) new BloxVault{salt: salt}(verifier, wallet, keyHash);
    }
}
