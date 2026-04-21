// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";

/**
 * @title NotareumAccessManager
 * @author Notareum Labs
 * @notice Central access-control manager for the Notareum Protocol. Extends
 *         OpenZeppelin AccessManager with named role constants and convenience
 *         wiring functions that assign function-level permissions across all
 *         protocol contracts.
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

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event ContractsWired(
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
    // Wiring Functions (external)
    // -------------------------------------------------------------------------
    function wireAllContracts(
        address notaToken,
        address veNota,
        address validatorStaking,
        address notaRegistry,
        address verificationEngine,
        address slashingManager,
        address feeManager
    ) external onlyAuthorized {
        _wireNOTAToken(notaToken);
        _wireVeNOTA(veNota);
        _wireValidatorStaking(validatorStaking);
        _wireNotareumNotaRegistry(notaRegistry);
        _wireVerificationEngine(verificationEngine);
        _wireSlashingManager(slashingManager);
        _wireFeeManager(feeManager);

        emit ContractsWired(
            notaToken, veNota, validatorStaking, notaRegistry,
            verificationEngine, slashingManager, feeManager
        );
    }

    function wireNOTAToken(address target) external onlyAuthorized {
        _wireNOTAToken(target);
    }

    function wireVeNOTA(address target) external onlyAuthorized {
        _wireVeNOTA(target);
    }

    function wireValidatorStaking(address target) external onlyAuthorized {
        _wireValidatorStaking(target);
    }

    function wireNotareumNotaRegistry(address target) external onlyAuthorized {
        _wireNotareumNotaRegistry(target);
    }

    function wireVerificationEngine(address target) external onlyAuthorized {
        _wireVerificationEngine(target);
    }

    function wireSlashingManager(address target) external onlyAuthorized {
        _wireSlashingManager(target);
    }

    function wireFeeManager(address target) external onlyAuthorized {
        _wireFeeManager(target);
    }

    // -------------------------------------------------------------------------
    // Internal Wiring Helpers (single-selector pattern)
    // -------------------------------------------------------------------------
    function _wireNOTAToken(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("mint(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("burn(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireVeNOTA(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireValidatorStaking(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("slash(address,uint256)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("accrueRewards(address,uint256)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("recordVerification(address)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireNotareumNotaRegistry(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("setVerificationStatus(bytes32,uint8)")), ROLE_OPERATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("setAliasFee(uint256)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("setFeeCollector(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("addResourceType(uint8,string)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("removeResourceType(uint8)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireVerificationEngine(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("setFeeManager(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireSlashingManager(address target) internal {
        _setTargetFunctionRole(target, bytes4(keccak256("resolveDispute(uint256,bool)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("dismissDispute(uint256)")), ROLE_SLASHING_ARBITRATOR);
        _setTargetFunctionRole(target, bytes4(keccak256("setBurnAddress(address)")), ROLE_PROTOCOL_ADMIN);
        _setTargetFunctionRole(target, bytes4(keccak256("pause()")), ROLE_PAUSER);
        _setTargetFunctionRole(target, bytes4(keccak256("unpause()")), ROLE_PAUSER);
    }

    function _wireFeeManager(address target) internal {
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
