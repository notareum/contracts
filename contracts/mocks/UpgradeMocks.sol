// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {NotareumFeeManager} from "../NotareumFeeManager.sol";
import {NotareumNotaRegistry} from "../NotareumNotaRegistry.sol";

/**
 * @title MockFeeManagerV2
 * @notice Test-only next version of the FeeManager: one more storage variable, set by a
 *         versioned initializer during the upgrade.
 * @dev A real next version edits the contract itself and keeps its `initialize`. These
 *      mocks inherit it instead, which the upgrades plugin has to be told to accept.
 * @custom:oz-upgrades-unsafe-allow missing-initializer
 */
contract MockFeeManagerV2 is NotareumFeeManager {
    uint256 public minimumDistribution;

    function initializeV2(uint256 _minimumDistribution) external reinitializer(2) {
        minimumDistribution = _minimumDistribution;
    }
}

/**
 * @title MockNotaRegistryV2
 * @notice Test-only next version of the registry: same storage, one more function.
 * @custom:oz-upgrades-unsafe-allow missing-initializer
 */
contract MockNotaRegistryV2 is NotareumNotaRegistry {
    function version() external pure returns (uint256) {
        return 2;
    }
}
