// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title FlowLedger Test USD (mUSDC)
/// @notice Fictional local ERC-20 used only for FlowLedger demonstrations.
/// @dev Not affiliated with Circle or official USDC. Has no monetary value.
contract MockUSDC is ERC20, Ownable {
    uint8 private constant TOKEN_DECIMALS = 6;

    constructor(address initialOwner, uint256 initialSupplyAtomic)
        ERC20("FlowLedger Test USD", "mUSDC")
        Ownable(initialOwner)
    {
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
