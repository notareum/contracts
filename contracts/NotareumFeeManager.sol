// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title FeeManager
 * @author Notareum Labs
 * @notice Collects protocol fees (verification, alias registration, dispute bonds),
 *         applies a configurable burn percentage, routes a portion to the treasury,
 *         and distributes the remainder to validators.
 * @dev Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumFeeManager is PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------
    enum FeeType { VERIFICATION, ALIAS_REGISTRATION, DISPUTE_BOND }

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint256 public constant MAX_BURN_RATE    = 5000; // 50% max
    uint256 public constant MAX_TREASURY_RATE= 5000; // 50% max
    uint256 private constant BPS_DENOM      = 10_000;

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public nota;

    /// @notice Address of the burn sink (dead address or NOTAToken for real burns).
    address public burnAddress;

    /// @notice Address of the protocol treasury.
    address public treasury;

    /// @notice Burn rate in basis points (default 1000 = 10%).
    uint256 public burnRate;

    /// @notice Treasury allocation rate in basis points (default 2000 = 20%).
    uint256 public treasuryRate;

    /// @notice Accumulated fees pending distribution.
    uint256 public pendingFees;

    /// @notice Validator reward pool: validator address -> pending reward.
    mapping(address => uint256) private _validatorRewards;

    /// @notice Total fees collected per fee type (for analytics).
    mapping(FeeType => uint256) public feesCollectedByType;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error ZeroAmount();
    error RateExceedsMax(uint256 rate, uint256 max);
    error CombinedRateExceedsBps(uint256 combined);
    error NothingToDistribute();
    error NothingToClaim();
    error NoValidators();

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event FeeCollected(address indexed payer, uint256 amount, FeeType feeType);
    event FeesDistributed(uint256 burned, uint256 toTreasury, uint256 toValidators);
    event ValidatorRewardClaimed(address indexed validator, uint256 amount);
    event BurnRateUpdated(uint256 newRate);
    event TreasuryRateUpdated(uint256 newRate);
    event TreasuryUpdated(address newTreasury);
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
     * @param _burnAddress The burn sink address.
     * @param _treasury The protocol treasury address.
     * @param initialAuthority The AccessManager contract address.
     */
    function initialize(
        address _nota,
        address _burnAddress,
        address _treasury,
        address initialAuthority
    ) external initializer {
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        if (_burnAddress == address(0)) revert ZeroAddress();
        if (_treasury == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
        burnAddress = _burnAddress;
        treasury = _treasury;
        burnRate = 1000;     // 10%
        treasuryRate = 2000; // 20%
    }

    // -------------------------------------------------------------------------
    // Fee Collection
    // -------------------------------------------------------------------------
    /**
     * @notice Collects a protocol fee from a payer. Tokens must already be approved.
     * @dev Restricted to ROLE_OPERATOR: it spends the payer's allowance to this
     *      contract, so it must not be open to arbitrary callers. Called by the
     *      protocol contracts that route fees here. NOTA sent with a plain transfer
     *      is not counted in `pendingFees` and cannot be distributed.
     * @param payer The address paying the fee.
     * @param amount The fee amount in NOTA.
     * @param feeType The type of fee being collected.
     */
    function collectFee(address payer, uint256 amount, FeeType feeType)
        external
        restricted
        whenNotPaused
    {
        if (amount == 0) revert ZeroAmount();
        nota.safeTransferFrom(payer, address(this), amount);
        pendingFees += amount;
        feesCollectedByType[feeType] += amount;
        emit FeeCollected(payer, amount, feeType);
    }

    // -------------------------------------------------------------------------
    // Fee Distribution
    // -------------------------------------------------------------------------
    /**
     * @notice Distributes accumulated fees: burns a portion, sends to treasury,
     *         and allocates the rest to the validator reward pool.
     * @dev Restricted to ROLE_OPERATOR: the caller chooses who is rewarded, so the
     *      caller must be trusted to supply the correct validator set. Reverts on an
     *      empty list, which would otherwise leave the validator share unallocated.
     *      What an equal split cannot divide stays in `pendingFees` for the next
     *      distribution.
     * @param validators Validators to split the reward portion among.
     */
    function distributeFees(address[] calldata validators) external restricted whenNotPaused {
        uint256 count = validators.length;
        if (count == 0) revert NoValidators();

        uint256 total = pendingFees;
        if (total == 0) revert NothingToDistribute();

        uint256 burnAmount = (total * burnRate) / BPS_DENOM;
        uint256 treasuryAmount = (total * treasuryRate) / BPS_DENOM;
        uint256 perValidator = (total - burnAmount - treasuryAmount) / count;
        uint256 validatorAmount = perValidator * count;

        pendingFees = total - burnAmount - treasuryAmount - validatorAmount;

        if (perValidator > 0) {
            for (uint256 i = 0; i < count; i++) {
                if (validators[i] == address(0)) revert ZeroAddress();
                _validatorRewards[validators[i]] += perValidator;
            }
        }

        if (burnAmount > 0) {
            nota.safeTransfer(burnAddress, burnAmount);
        }
        if (treasuryAmount > 0) {
            nota.safeTransfer(treasury, treasuryAmount);
        }

        emit FeesDistributed(burnAmount, treasuryAmount, validatorAmount);
    }

    /**
     * @notice Allows a validator to claim their accumulated fee rewards.
     */
    function claimReward() external whenNotPaused {
        uint256 reward = _validatorRewards[msg.sender];
        if (reward == 0) revert NothingToClaim();
        _validatorRewards[msg.sender] = 0;
        nota.safeTransfer(msg.sender, reward);
        emit ValidatorRewardClaimed(msg.sender, reward);
    }

    // -------------------------------------------------------------------------
    // Restricted Configuration
    // -------------------------------------------------------------------------
    /**
     * @notice Sets the burn rate. Restricted to governance. Max 50%.
     * @param rate New burn rate in basis points.
     */
    function setBurnRate(uint256 rate) external restricted {
        if (rate > MAX_BURN_RATE) revert RateExceedsMax(rate, MAX_BURN_RATE);
        if (rate + treasuryRate > BPS_DENOM) revert CombinedRateExceedsBps(rate + treasuryRate);
        burnRate = rate;
        emit BurnRateUpdated(rate);
    }

    /**
     * @notice Sets the treasury allocation rate. Restricted to governance. Max 50%.
     * @param rate New treasury rate in basis points.
     */
    function setTreasuryRate(uint256 rate) external restricted {
        if (rate > MAX_TREASURY_RATE) revert RateExceedsMax(rate, MAX_TREASURY_RATE);
        if (burnRate + rate > BPS_DENOM) revert CombinedRateExceedsBps(burnRate + rate);
        treasuryRate = rate;
        emit TreasuryRateUpdated(rate);
    }

    /**
     * @notice Updates the treasury address. Restricted to authorized roles.
     * @param newTreasury The new treasury address.
     */
    function setTreasury(address newTreasury) external restricted {
        if (newTreasury == address(0)) revert ZeroAddress();
        treasury = newTreasury;
        emit TreasuryUpdated(newTreasury);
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
     * @notice Returns pending reward for a validator.
     * @param validator The validator address.
     * @return reward The pending reward amount.
     */
    function pendingReward(address validator) external view returns (uint256 reward) {
        return _validatorRewards[validator];
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
