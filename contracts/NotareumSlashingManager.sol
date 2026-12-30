// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {NotareumValidatorStaking} from "./NotareumValidatorStaking.sol";

/**
 * @title SlashingManager
 * @author Notareum Labs
 * @notice Handles dispute reporting and resolution for the Notareum Protocol.
 *         Reporters post a NOTA bond; if the validator is found guilty their stake
 *         is slashed and the reporter receives their bond plus a reward. If innocent,
 *         the reporter's bond is burned as anti-spam.
 * @dev Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumSlashingManager is PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------
    enum DisputeStatus { OPEN, RESOLVED_GUILTY, RESOLVED_INNOCENT, DISMISSED }

    /// @notice Context levels that scale bond amounts.
    enum DisputeLevel { BASIC, ENHANCED, INSTITUTIONAL }

    struct Dispute {
        address reporter;
        address validator;
        bytes32 resourceId;
        bytes32 evidenceHash;
        uint256 bondAmount;
        DisputeLevel level;
        DisputeStatus status;
        uint256 createdAt;
        uint256 resolvedAt;
    }

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint256 public constant BOND_BASIC        = 1_000  * 10 ** 18;
    uint256 public constant BOND_ENHANCED     = 5_000  * 10 ** 18;
    uint256 public constant BOND_INSTITUTIONAL= 25_000 * 10 ** 18;

    /// @notice Reporter reward on guilty verdict (10% of slashed amount).
    uint256 public constant REPORTER_REWARD_BPS = 1000;
    uint256 private constant BPS_DENOM = 10_000;

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public nota;
    NotareumValidatorStaking public staking;

    /// @notice Address that burns tokens (NOTAToken or burn address).
    address public burnAddress;

    uint256 private _nextDisputeId;

    mapping(uint256 => Dispute) private _disputes;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error NotAValidator(address validator);
    error DisputeNotFound(uint256 disputeId);
    error DisputeAlreadyResolved(uint256 disputeId);
    error InvalidEvidence();

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event DisputeReported(
        uint256 indexed disputeId,
        address indexed reporter,
        address indexed validator,
        bytes32 resourceId,
        DisputeLevel level,
        uint256 bond
    );
    event DisputeResolved(
        uint256 indexed disputeId,
        bool guilty,
        uint256 slashedAmount,
        uint256 reporterReward
    );
    event DisputeDismissed(uint256 indexed disputeId);
    event BurnAddressUpdated(address newBurnAddress);
    event ContractPaused(address indexed by);
    event ContractUnpaused(address indexed by);

    // -------------------------------------------------------------------------
    // Initialization
    // -------------------------------------------------------------------------
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @param _nota The NOTA token address.
     * @param _staking The ValidatorStaking contract address.
     * @param _burnAddress Address used as a burn sink (dead address or token contract).
     * @param initialAuthority The AccessManager contract address.
     */
    function initialize(
        address _nota,
        address _staking,
        address _burnAddress,
        address initialAuthority
    ) external initializer {
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        if (_staking == address(0)) revert ZeroAddress();
        if (_burnAddress == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
        staking = NotareumValidatorStaking(_staking);
        burnAddress = _burnAddress;
    }

    // -------------------------------------------------------------------------
    // Reporter Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Reports a validator for misconduct. Caller posts a NOTA bond.
     * @param validator The validator being reported.
     * @param resourceId The resource ID related to the dispute.
     * @param evidence Raw evidence bytes (stored as a hash on-chain).
     * @return disputeId The new dispute ID.
     */
    function reportValidator(
        address validator,
        bytes32 resourceId,
        bytes calldata evidence
    ) external whenNotPaused returns (uint256 disputeId) {
        if (!staking.isValidator(validator)) revert NotAValidator(validator);
        if (evidence.length == 0) revert InvalidEvidence();

        NotareumValidatorStaking.ValidatorInfo memory info = staking.getValidatorInfo(validator);
        DisputeLevel level = _levelFromTier(info.tier);
        uint256 bond = _bondForLevel(level);

        nota.safeTransferFrom(msg.sender, address(this), bond);

        disputeId = ++_nextDisputeId;

        _disputes[disputeId] = Dispute({
            reporter: msg.sender,
            validator: validator,
            resourceId: resourceId,
            evidenceHash: keccak256(evidence),
            bondAmount: bond,
            level: level,
            status: DisputeStatus.OPEN,
            createdAt: block.timestamp,
            resolvedAt: 0
        });

        emit DisputeReported(disputeId, msg.sender, validator, resourceId, level, bond);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Resolves a dispute. Restricted to governance/arbitration role.
     * @param disputeId The dispute ID.
     * @param guilty True if the validator is found guilty.
     */
    function resolveDispute(uint256 disputeId, bool guilty) external restricted whenNotPaused {
        Dispute storage dispute = _requireDispute(disputeId);

        uint256 slashedAmount;
        uint256 reporterReward;

        if (guilty) {
            NotareumValidatorStaking.ValidatorInfo memory info = staking.getValidatorInfo(dispute.validator);
            uint256 slashBps = staking.slashRateForTier(info.tier);
            slashedAmount = (info.stakedAmount * slashBps) / BPS_DENOM;

            if (slashedAmount > 0) {
                // Slash from staking contract; tokens come to this contract
                staking.slash(dispute.validator, slashedAmount);
                // Burn slashed tokens (transfer to burn address)
                nota.safeTransfer(burnAddress, slashedAmount);
            }

            // Return bond + reporter reward (10% of slashed)
            reporterReward = (slashedAmount * REPORTER_REWARD_BPS) / BPS_DENOM;
            uint256 reporterTotal = dispute.bondAmount + reporterReward;

            // If reward exceeds contract balance (e.g. slashedAmount=0), just return bond
            uint256 balance = nota.balanceOf(address(this));
            if (reporterTotal > balance) {
                reporterTotal = balance;
            }

            nota.safeTransfer(dispute.reporter, reporterTotal);

            dispute.status = DisputeStatus.RESOLVED_GUILTY;
        } else {
            // Burn reporter bond as anti-spam
            nota.safeTransfer(burnAddress, dispute.bondAmount);
            dispute.status = DisputeStatus.RESOLVED_INNOCENT;
        }

        dispute.resolvedAt = block.timestamp;

        emit DisputeResolved(disputeId, guilty, slashedAmount, reporterReward);
    }

    /**
     * @notice Dismisses a dispute without penalty. Restricted to authorized roles.
     * @param disputeId The dispute ID.
     */
    function dismissDispute(uint256 disputeId) external restricted {
        Dispute storage dispute = _requireDispute(disputeId);
        dispute.status = DisputeStatus.DISMISSED;
        dispute.resolvedAt = block.timestamp;
        // Return bond to reporter
        nota.safeTransfer(dispute.reporter, dispute.bondAmount);
        emit DisputeDismissed(disputeId);
    }

    /**
     * @notice Updates the burn address. Restricted to authorized roles.
     * @param newBurnAddress The new burn sink address.
     */
    function setBurnAddress(address newBurnAddress) external restricted {
        if (newBurnAddress == address(0)) revert ZeroAddress();
        burnAddress = newBurnAddress;
        emit BurnAddressUpdated(newBurnAddress);
    }

    /**
     * @notice Pauses the contract. Restricted to authorized roles.
     */
    function pause() external restricted {
        _pause();
        emit ContractPaused(msg.sender);
    }

    /**
     * @notice Unpauses the contract. Restricted to authorized roles.
     */
    function unpause() external restricted {
        _unpause();
        emit ContractUnpaused(msg.sender);
    }

    // -------------------------------------------------------------------------
    // View Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Returns dispute details.
     * @param disputeId The dispute ID.
     * @return dispute The Dispute struct.
     */
    function getDispute(uint256 disputeId) external view returns (Dispute memory dispute) {
        return _disputes[disputeId];
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------
    function _requireDispute(uint256 disputeId) internal view returns (Dispute storage dispute) {
        dispute = _disputes[disputeId];
        if (dispute.createdAt == 0) revert DisputeNotFound(disputeId);
        if (dispute.status != DisputeStatus.OPEN) revert DisputeAlreadyResolved(disputeId);
    }

    function _levelFromTier(NotareumValidatorStaking.Tier tier) internal pure returns (DisputeLevel) {
        if (tier == NotareumValidatorStaking.Tier.INSTITUTIONAL || tier == NotareumValidatorStaking.Tier.ENTERPRISE) {
            return DisputeLevel.INSTITUTIONAL;
        }
        if (tier == NotareumValidatorStaking.Tier.PROFESSIONAL) {
            return DisputeLevel.ENHANCED;
        }
        return DisputeLevel.BASIC;
    }

    function _bondForLevel(DisputeLevel level) internal pure returns (uint256) {
        if (level == DisputeLevel.INSTITUTIONAL) return BOND_INSTITUTIONAL;
        if (level == DisputeLevel.ENHANCED) return BOND_ENHANCED;
        return BOND_BASIC;
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
