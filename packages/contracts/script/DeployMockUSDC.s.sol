// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

contract DeployMockUSDC is Script {
    uint256 internal constant INITIAL_SUPPLY = 1_000_000_000_000; // 1,000,000.000000 mUSDC

    function run() external returns (MockUSDC token) {
        uint256 deployerKey = vm.envUint("CRYPTO_DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);
        bytes32 deploymentIdentity = vm.envBytes32("CRYPTO_DEPLOYMENT_IDENTITY");

        vm.startBroadcast(deployerKey);
        token = new MockUSDC(deployer, INITIAL_SUPPLY, deploymentIdentity);
        vm.stopBroadcast();
    }
}
