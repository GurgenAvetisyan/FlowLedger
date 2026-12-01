// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title FlowLedger Test USD (mUSDC)
/// @notice Fictional local ERC-20 used only for FlowLedger demonstrations.
/// @dev Not affiliated with Circle or official USDC. Has no monetary value.
///      `deploymentIdentity` is an immutable cryptographically random value chosen at deploy time
///      so independently initialized Anvil instances remain distinguishable even when genesis
///      configuration is identical. Exact cloned blockchain state cannot be distinguished from its
///      original using on-chain evidence alone.
contract MockUSDC is ERC20, Ownable {
    uint8 private constant TOKEN_DECIMALS = 6;

    /// @notice Immutable per-deployment blockchain instance identity.
    bytes32 public immutable deploymentIdentity;

    error InvalidDeploymentIdentity();

    constructor(address initialOwner, uint256 initialSupplyAtomic, bytes32 deploymentIdentity_)
        ERC20("FlowLedger Test USD", "mUSDC")
        Ownable(initialOwner)
    {
        if (deploymentIdentity_ == bytes32(0)) {
            revert InvalidDeploymentIdentity();
        }
        deploymentIdentity = deploymentIdentity_;
        if (initialSupplyAtomic > 0) {
            _mint(initialOwner, initialSupplyAtomic);
        }
    }

    function decimals() public pure override returns (uint8) {
        return TOKEN_DECIMALS;
    }

    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }
}
