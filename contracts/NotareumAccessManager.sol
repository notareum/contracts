// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";

/**
 * @title NotareumAccessManager
 * @author Notareum Labs
 * @notice Central access-control manager for the Notareum Protocol. Extends
 *         OpenZeppelin AccessManager with named role constants and convenience
 *         functions that assign function-level permissions across all
 *         protocol contracts.
 * @dev Not upgradeable: it is what authorizes the upgrades of every other contract. To
 *      replace it, move each contract to a new manager with `updateAuthority`.
 * @custom:security-contact security@notareum.com
 */
contract NotareumAccessManager is AccessManager {
    // -------------------------------------------------------------------------
    // Role Constants
    // -------------------------------------------------------------------------
    uint64 public constant ROLE_ADMIN              = 0;
    uint64 public constant ROLE_PROTOCOL_ADMIN     = 1;
    uint64 public constant ROLE_FEE_MANAGER        = 2;
    uint64 public constant ROLE_SLASHING_ARBITRATOR= 3;
    uint64 public constant ROLE_TREASURY           = 4;
    uint64 public constant ROLE_PAUSER             = 5;
    uint64 public constant ROLE_OPERATOR           = 6;
    // 7 is reserved by protocol v1.1 for ROLE_GATE_ADMIN.
    /// @notice Upgrades the protocol contracts, and nothing else. An upgrade can change any
    ///         rule, including those behind other roles' delays, so on a public network
    ///         every grant should carry an execution delay of at least 7 days.
    uint64 public constant ROLE_UPGRADER           = 8;

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event PermissionsConfigured(
        address notaToken,
        address veNota,
        address validatorStaking,
        address notaRegistry,
        address verificationEngine,
        address slashingManager,
        address feeManager
    );

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------
    constructor(address initialAdmin) AccessManager(initialAdmin) {}

    // -------------------------------------------------------------------------
    // Permission Configuration Functions (external)
    // -------------------------------------------------------------------------
    function configureAllPermissions(
        address notaToken,
        address veNota,
        address validatorStaking,
        address notaRegistry,
        address verificationEngine,
        address slashingManager,
        address feeManager
    ) external onlyAuthorized {
        _configureNOTATokenPermissions(notaToken);
        _configureVeNOTAPermissions(veNota);
        _configureValidatorStakingPermissions(validatorStaking);
        _configureNotaRegistryPermissions(notaRegistry);
        _configureVerificationEnginePermissions(verificationEngine);
        _configureSlashingManagerPermissions(slashingManager);
        _configureFeeManagerPermissions(feeManager);

        emit PermissionsConfigured(
            notaToken, veNota, validatorStaking, notaRegistry,
            verificationEngine, slashingManager, feeManager
        );
    }

    function configureNOTATokenPermissions(address target) external onlyAuthorized {
        _configureNOTATokenPermissions(target);
    }

    function configureVeNOTAPermissions(address target) external onlyAuthorized {
        _configureVeNOTAPermissions(target);
    }

    function configureValidatorStakingPermissions(address target) external onlyAuthorized {
        _configureValidatorStakingPermissions(target);
    }

    function configureNotaRegistryPermissions(address target) external onlyAuthorized {
        _configureNotaRegistryPermissions(target);
    }

    function configureVerificationEnginePermissions(address target) external onlyAuthorized {
        _configureVerificationEnginePermissions(target);
    }

    function configureSlashingManagerPermissions(address target) external onlyAuthorized {
        _configureSlashingManagerPermissions(target);
    }

    function configureFeeManagerPermissions(address target) external onlyAuthorized {
        _configureFeeManagerPermissions(target);
    }

    // -------------------------------------------------------------------------
    // Internal Permission Configuration Helpers (single-selector pattern)
    // -------------------------------------------------------------------------
    /// @dev Shared by every contract that runs behind a UUPS proxy.
    function _configureUpgradePermissions(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("upgradeToAndCall(address,bytes)")), ROLE_UPGRADER);
    }

    function _configureNOTATokenPermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("mint(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("burn(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureVeNOTAPermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureValidatorStakingPermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("slash(address,uint256)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("accrueRewards(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("recordVerification(address)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureNotaRegistryPermissions(address target) internal {
        _configureUpgradePermissions(target);
        // Lifecycle transitions: VerificationEngine and SlashingManager
        _setTargetFunctionRole(target, bytes4(keccak256("setStatus(bytes32,uint8)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("setVerified(bytes32,uint8)")), ROLE_OPERATOR);
        // Gate replacement and mint parameters
        _setTargetFunctionRole(target, bytes4(keccak256("setConformanceGate(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setMintFee(uint256)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setAliasFee(uint256)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setFeeCollector(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setMaxMetadataBytes(uint32)")), ROLE_PROTOCOL_ADMIN);
        // Denylist: the protocol admin adds and removes, the arbitrator only adds
        _setTargetFunctionRole(target, bytes4(keccak256("setDenied(bytes32,bool)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setIssuerDenied(address,bool)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("denyResource(bytes32)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("denyIssuer(address)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("addResourceType(uint8,string)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("removeResourceType(uint8)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureVerificationEnginePermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("setFeeManager(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureSlashingManagerPermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("resolveDispute(uint256,bool)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("dismissDispute(uint256)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("setBurnAddress(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _configureFeeManagerPermissions(address target) internal {
        _configureUpgradePermissions(target);
        _setTargetFunctionRole(target, bytes4(keccak256("setBurnRate(uint256)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setTreasuryRate(uint256)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setTreasury(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setBurnAddress(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("collectFee(address,uint256,uint8)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("distributeFees(address[])")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }
}
