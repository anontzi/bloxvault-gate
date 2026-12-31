// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.30;

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 v) external { balanceOf[to] += v; }
    function transfer(address to, uint256 v) external returns (bool) { balanceOf[msg.sender] -= v; balanceOf[to] += v; return true; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
    function transferFrom(address f, address t, uint256 v) external returns (bool) {
        allowance[f][msg.sender] -= v; balanceOf[f] -= v; balanceOf[t] += v; return true;
    }
}

contract MockMessenger {
    uint256 public amount; uint32 public domain; bytes32 public recipient;
    function depositForBurnWithHook(uint256 a, uint32 d, bytes32 r, address t, bytes32, uint256 f, uint32, bytes calldata) external {
        require(f < a, "Max fee must be less than amount");
        (amount, domain, recipient) = (a, d, r);
        MockToken(t).transferFrom(msg.sender, address(this), a);
    }
}

// Gives 2000 USDC units per 1e12 wei, enough to stand in for a DEX.
contract MockRouter {
    function swap(address usdc, uint256 minOut) external payable {
        uint256 out = msg.value * 2000 / 1e12;
        require(out >= minOut, "slippage");
        MockToken(usdc).mint(msg.sender, out);
    }
}

interface IReceiver721 {
    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4);
}

contract MockNft {
    mapping(uint256 => address) public ownerOf;
    function safeMint(address to, uint256 id) external {
        ownerOf[id] = to;
        require(IReceiver721(to).onERC721Received(msg.sender, address(0), id, "") == 0x150b7a02, "not a receiver");
    }
    function transferFrom(address from, address to, uint256 id) external {
        require(msg.sender == from && ownerOf[id] == from, "not owner");
        ownerOf[id] = to;
    }
}

// Calls back into a vault with whatever it was loaded with.
contract Attacker {
    address target;
    bytes data;
    function load(address t, bytes calldata d) external { target = t; data = d; }
    function hit() external {
        (bool ok, bytes memory out) = target.call(data);
        if (!ok) { assembly { revert(add(out, 32), mload(out)) } }
    }
}
