// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

// A user's vault on an EVM chain. Anything can be sent to it. Nothing leaves it without two
// signatures over the same order: the user's EVM wallet and their ML-DSA-44 key.
//
// Every vault is a small proxy that runs the code its factory points at. While the factory has an owner, that owner
// can replace the code of every vault, and so can move their funds. renounce() ends this for good.

// The storage of a vault. The proxy writes it once; the code only moves the counter.
abstract contract VaultStorage {
    address internal _wallet; // the EVM key
    bytes32 internal _keyHash; // keccak256 of the 1312-byte ML-DSA-44 public key
    uint256 internal _nonce;
}

interface IBeacon {
    function implementation() external view returns (address);
}

// What is deployed at a vault's address. It has no function of its own, so none can shadow the vault's.
contract BloxVaultProxy is VaultStorage {
    address private immutable beacon;

    constructor(address wallet_, bytes32 keyHash_) {
        require(wallet_ != address(0), "no wallet");
        beacon = msg.sender;
        _wallet = wallet_;
        _keyHash = keyHash_;
    }

    // A plain payment runs no code, so it works with the little gas a transfer() gives.
    receive() external payable {}

    fallback() external payable {
        address code = IBeacon(beacon).implementation();
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(gas(), code, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}

// The code every vault runs.
contract BloxVault is VaultStorage {
    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    // keccak256 of vendor/ml-dsa-fv/mldsa44.hex: no other verifier is accepted.
    bytes32 public constant VERIFIER_CODEHASH = 0x13df06348f64aa7307964c1fcf7464ccf47f39d18d6b0321721fd161295523df;
    address public immutable verifier; // takes public key | signature | message, answers 1 or 0
    bool private transient running;

    event Executed(uint256 indexed nonce, bytes32 orderHash);

    constructor(address verifier_) {
        require(verifier_.codehash == VERIFIER_CODEHASH, "wrong verifier");
        verifier = verifier_;
    }

    function wallet() public view returns (address) {
        return _wallet;
    }

    function keyHash() public view returns (bytes32) {
        return _keyHash;
    }

    function nonce() public view returns (uint256) {
        return _nonce;
    }

    // What both keys sign. Binds the chain, this vault, the order number, the expiry and the fee.
    function orderHash(Call[] calldata calls, uint256 deadline, uint256 fee) public view returns (bytes32) {
        return keccak256(abi.encode("BloxVault order v2", block.chainid, address(this), _nonce, deadline, fee, calls));
    }

    // Anyone may send the transaction; only the two signatures decide what happens. Whoever sends it is paid `fee`
    // in the native coin, after the calls: an owner who sends it signs a fee of zero.
    function execute(
        Call[] calldata calls,
        uint256 deadline,
        uint256 fee,
        bytes calldata walletSignature,
        bytes calldata key,
        bytes calldata signature
    ) external {
        require(!running, "reentered");
        running = true;
        require(block.timestamp <= deadline, "expired");
        bytes32 h = orderHash(calls, deadline, fee);
        require(_wallet != address(0), "not a vault"); // the bare code belongs to nobody
        require(_signer(h, walletSignature) == _wallet, "wallet signature");
        require(keccak256(key) == _keyHash, "wrong ML-DSA key");
        require(_mldsa(h, key, signature), "ML-DSA signature");
        emit Executed(_nonce++, h);
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory out) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(out, 32), mload(out))
                }
            }
        }
        if (fee != 0) {
            (bool paid,) = msg.sender.call{value: fee}("");
            require(paid, "fee");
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

// Makes the vaults and tells them which code to run.
contract BloxVaultFactory {
    address public owner; // may replace the code of every vault until it renounces
    address public implementation;

    event Upgraded(address implementation);
    event Renounced();

    modifier onlyOwner() {
        require(msg.sender == owner, "not the owner");
        _;
    }

    constructor(address owner_, address implementation_) {
        require(implementation_.code.length != 0, "no code");
        owner = owner_;
        implementation = implementation_;
    }

    function upgrade(address implementation_) external onlyOwner {
        require(implementation_.code.length != 0, "no code");
        implementation = implementation_;
        emit Upgraded(implementation_);
    }

    // No way back: the code of every vault, old and new, stays as it is.
    function renounce() external onlyOwner {
        owner = address(0);
        emit Renounced();
    }

    // Does not depend on the implementation, so an upgrade never moves an address.
    function vaultAddress(address wallet, bytes32 keyHash, bytes32 salt) public view returns (address) {
        bytes32 code = keccak256(abi.encodePacked(type(BloxVaultProxy).creationCode, abi.encode(wallet, keyHash)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, code)))));
    }

    // The address can hold funds before this is ever called.
    function create(address wallet, bytes32 keyHash, bytes32 salt) external returns (address at) {
        at = vaultAddress(wallet, keyHash, salt);
        if (at.code.length == 0) new BloxVaultProxy{salt: salt}(wallet, keyHash);
    }
}
