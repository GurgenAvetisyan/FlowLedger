// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract MockUSDCTest is Test {
    MockUSDC internal token;
    address internal owner = address(0xA11CE);
    address internal alice = address(0xB0B);
    bytes32 internal constant DEPLOYMENT_IDENTITY =
        bytes32(uint256(0xdeadbeefcafebabe0123456789abcdef0123456789abcdef0123456789abcdef));

    uint256 internal constant INITIAL_SUPPLY = 1_000_000_000_000; // 1,000,000.000000 mUSDC

    function setUp() public {
        token = new MockUSDC(owner, INITIAL_SUPPLY, DEPLOYMENT_IDENTITY);
    }

    function test_metadataAndDecimals() public view {
        assertEq(token.name(), "FlowLedger Test USD");
        assertEq(token.symbol(), "mUSDC");
        assertEq(token.decimals(), 6);
        assertEq(token.totalSupply(), INITIAL_SUPPLY);
        assertEq(token.balanceOf(owner), INITIAL_SUPPLY);
        assertEq(token.deploymentIdentity(), DEPLOYMENT_IDENTITY);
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

    function test_rejectsZeroDeploymentIdentity() public {
        vm.expectRevert(MockUSDC.InvalidDeploymentIdentity.selector);
        new MockUSDC(owner, INITIAL_SUPPLY, bytes32(0));
    }

    function test_independentDeploymentsHaveDistinctIdentities() public {
        bytes32 otherIdentity =
            bytes32(uint256(0x1111111111111111111111111111111111111111111111111111111111111111));
        MockUSDC other = new MockUSDC(owner, INITIAL_SUPPLY, otherIdentity);
        assertTrue(token.deploymentIdentity() != other.deploymentIdentity());
        assertTrue(address(token) != address(other));
    }

    event Transfer(address indexed from, address indexed to, uint256 value);
}
