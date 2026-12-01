// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract MockUSDCTest is Test {
    MockUSDC internal token;
    address internal owner = address(0xA11CE);
    address internal alice = address(0xB0B);

    uint256 internal constant INITIAL_SUPPLY = 1_000_000_000_000; // 1,000,000.000000 mUSDC

    function setUp() public {
        token = new MockUSDC(owner, INITIAL_SUPPLY);
    }

    function test_metadataAndDecimals() public view {
        assertEq(token.name(), "FlowLedger Test USD");
        assertEq(token.symbol(), "mUSDC");
        assertEq(token.decimals(), 6);
        assertEq(token.totalSupply(), INITIAL_SUPPLY);
        assertEq(token.balanceOf(owner), INITIAL_SUPPLY);
    }

    function test_transferEmitsEventAndMovesBalance() public {
        vm.prank(owner);
        vm.expectEmit(true, true, false, true);
        emit Transfer(owner, alice, 2_500_000);
        token.transfer(alice, 2_500_000);

        assertEq(token.balanceOf(alice), 2_500_000);
        assertEq(token.balanceOf(owner), INITIAL_SUPPLY - 2_500_000);
    }

    function test_mintRestrictedToOwner() public {
        vm.prank(alice);
        vm.expectRevert();
        token.mint(alice, 1);

        vm.prank(owner);
        token.mint(alice, 100);
        assertEq(token.balanceOf(alice), 100);
    }

    event Transfer(address indexed from, address indexed to, uint256 value);
}
