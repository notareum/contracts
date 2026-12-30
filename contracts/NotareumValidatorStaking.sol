// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title ValidatorStaking
 * @author Notareum Labs
 * @notice Validators stake NOTA to participate in the Notareum verification network.
 *         Four tiers are automatically assigned based on staked amount.
 *         Unstaking requires a 14-day unbonding period.
 * @dev Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumValidatorStaking is PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint256 public constant UNBONDING_PERIOD = 14 days;

    // Tier minimums (in NOTA with 18 decimals)
    uint256 public constant BASIC_MIN        = 10_000  * 10 ** 18;
    uint256 public constant PROFESSIONAL_MIN = 50_000  * 10 ** 18;
    uint256 public constant ENTERPRISE_MIN   = 250_000 * 10 ** 18;
    uint256 public constant INSTITUTIONAL_MIN= 1_000_000 * 10 ** 18;

    // Slash rates (basis points: 25% = 2500)
    uint256 public constant BASIC_SLASH_BPS        = 2500;
    uint256 public constant PROFESSIONAL_SLASH_BPS = 3500;
    uint256 public constant ENTERPRISE_SLASH_BPS   = 5000;
    uint256 public constant INSTITUTIONAL_SLASH_BPS= 7500;

    // Reward multipliers (scaled by 1000: 1.0x = 1000, 1.5x = 1500, etc.)
    uint256 public constant BASIC_REWARD_MUL        = 1000;
    uint256 public constant PROFESSIONAL_REWARD_MUL = 1500;
    uint256 public constant ENTERPRISE_REWARD_MUL   = 2500;
    uint256 public constant INSTITUTIONAL_REWARD_MUL= 4000;

    // Daily verification limits (type(uint256).max represents unlimited)
    uint256 public constant BASIC_DAILY_LIMIT        = 100;
    uint256 public constant PROFESSIONAL_DAILY_LIMIT = 500;
    uint256 public constant ENTERPRISE_DAILY_LIMIT   = 2500;
    uint256 public constant INSTITUTIONAL_DAILY_LIMIT= type(uint256).max;

    uint256 private constant BPS_DENOM = 10_000;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------
    enum Tier { NONE, BASIC, PROFESSIONAL, ENTERPRISE, INSTITUTIONAL }

    struct ValidatorInfo {
        uint256 stakedAmount;
        Tier tier;
        uint256 accuracyNumerator;   // out of accuracyDenominator
        uint256 accuracyDenominator;
        uint256 verificationCount;
        uint256 rewardsAccrued;
        uint256 dailyVerifications;
        uint256 lastResetDay;
    }

    struct UnbondingRequest {
        uint256 amount;
        uint256 releaseTime;
        bool claimed;
    }

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public nota;

    mapping(address => ValidatorInfo) private _validators;
    mapping(address => UnbondingRequest[]) private _unbondingRequests;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAmount();
    error ZeroAddress();
    error BelowMinimumStake(uint256 provided, uint256 minimum);
    error NotAValidator(address validator);
    error NothingToUnstake();
    error NothingToClaim();
    error UnbondingNotComplete(uint256 releaseTime, uint256 current);
    error InsufficientStake(uint256 requested, uint256 available);
    error DailyLimitExceeded(address validator, uint256 limit);
    error AlreadyRegistered(address validator);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event Staked(address indexed validator, uint256 amount, Tier tier);
    event UnstakeRequested(address indexed validator, uint256 amount, uint256 releaseTime);
    event UnstakeCompleted(address indexed validator, uint256 amount);
    event RewardsClaimed(address indexed validator, uint256 amount);
    event ValidatorSlashed(address indexed validator, uint256 slashedAmount);
    event RewardsAccrued(address indexed validator, uint256 amount);
    event VerificationRecorded(address indexed validator, uint256 totalCount);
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
     * @param initialAuthority The AccessManager contract address.
     */
    function initialize(address _nota, address initialAuthority) external initializer {
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
    }

    // -------------------------------------------------------------------------
    // Staking Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Stakes NOTA to become a validator. Automatically assigns the appropriate tier.
     * @param amount The amount of NOTA to stake.
     */
    function stake(uint256 amount) external whenNotPaused {
        if (amount == 0) revert ZeroAmount();

        ValidatorInfo storage info = _validators[msg.sender];
        uint256 newTotal = info.stakedAmount + amount;

        if (newTotal < BASIC_MIN) revert BelowMinimumStake(newTotal, BASIC_MIN);

        info.stakedAmount = newTotal;
        info.tier = _computeTier(newTotal);

        nota.safeTransferFrom(msg.sender, address(this), amount);

        emit Staked(msg.sender, amount, info.tier);
    }

    /**
     * @notice Requests an unstake. Tokens enter a 14-day unbonding period.
     * @param amount The amount to unstake.
     */
    function requestUnstake(uint256 amount) external whenNotPaused {
        if (amount == 0) revert ZeroAmount();

        ValidatorInfo storage info = _validators[msg.sender];
        if (info.stakedAmount == 0) revert NotAValidator(msg.sender);
        if (amount > info.stakedAmount) revert InsufficientStake(amount, info.stakedAmount);

        info.stakedAmount -= amount;
        info.tier = _computeTier(info.stakedAmount);

        uint256 releaseTime = block.timestamp + UNBONDING_PERIOD;
        _unbondingRequests[msg.sender].push(UnbondingRequest({
            amount: amount,
            releaseTime: releaseTime,
            claimed: false
        }));

        emit UnstakeRequested(msg.sender, amount, releaseTime);
    }

    /**
     * @notice Completes all matured unbonding requests and transfers NOTA back.
     */
    function completeUnstake() external whenNotPaused {
        UnbondingRequest[] storage requests = _unbondingRequests[msg.sender];
        uint256 totalReleasable;

        for (uint256 i = 0; i < requests.length; i++) {
            if (!requests[i].claimed && block.timestamp >= requests[i].releaseTime) {
                requests[i].claimed = true;
                totalReleasable += requests[i].amount;
            }
        }

        if (totalReleasable == 0) revert NothingToClaim();

        nota.safeTransfer(msg.sender, totalReleasable);

        emit UnstakeCompleted(msg.sender, totalReleasable);
    }

    /**
     * @notice Claims accrued rewards for the calling validator.
     */
    function claimRewards() external whenNotPaused {
        ValidatorInfo storage info = _validators[msg.sender];
        uint256 rewards = info.rewardsAccrued;
        if (rewards == 0) revert NothingToClaim();

        info.rewardsAccrued = 0;
        nota.safeTransfer(msg.sender, rewards);

        emit RewardsClaimed(msg.sender, rewards);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Slashes a validator's stake. Restricted to the SlashingManager role.
     * @param validator The validator address to slash.
     * @param amount The amount to slash.
     */
    function slash(address validator, uint256 amount) external restricted {
        ValidatorInfo storage info = _validators[validator];
        if (info.stakedAmount == 0) revert NotAValidator(validator);

        uint256 slashAmount = amount > info.stakedAmount ? info.stakedAmount : amount;
        info.stakedAmount -= slashAmount;
        info.tier = _computeTier(info.stakedAmount);

        // Transfer slashed tokens to caller (SlashingManager handles burn/distribution)
        nota.safeTransfer(msg.sender, slashAmount);

        emit ValidatorSlashed(validator, slashAmount);
    }

    /**
     * @notice Accrues rewards to a validator. Restricted to authorized callers (VerificationEngine).
     * @param validator The validator address.
     * @param amount The reward amount to accrue.
     */
    function accrueRewards(address validator, uint256 amount) external restricted {
        _validators[validator].rewardsAccrued += amount;
        emit RewardsAccrued(validator, amount);
    }

    /**
     * @notice Records a verification for a validator; checks and resets daily limits.
     * @param validator The validator address.
     */
    function recordVerification(address validator) external restricted {
        ValidatorInfo storage info = _validators[validator];
        if (info.stakedAmount == 0) revert NotAValidator(validator);

        uint256 today = block.timestamp / 1 days;
        if (info.lastResetDay < today) {
            info.dailyVerifications = 0;
            info.lastResetDay = today;
        }

        uint256 limit = _dailyLimit(info.tier);
        if (limit != type(uint256).max && info.dailyVerifications >= limit) {
            revert DailyLimitExceeded(validator, limit);
        }

        info.dailyVerifications++;
        info.verificationCount++;

        emit VerificationRecorded(validator, info.verificationCount);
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
     * @notice Returns the validator info for a given address.
     * @param validator The validator address.
     * @return info The ValidatorInfo struct.
     */
    function getValidatorInfo(address validator) external view returns (ValidatorInfo memory info) {
        return _validators[validator];
    }

    /**
     * @notice Returns whether an address is an active validator.
     * @param validator The address to check.
     * @return active True if staked above the minimum threshold.
     */
    function isValidator(address validator) external view returns (bool active) {
        return _validators[validator].stakedAmount >= BASIC_MIN;
    }

    /**
     * @notice Returns the slash BPS for a given tier.
     * @param tier The validator tier.
     * @return slashBps The slash rate in basis points.
     */
    function slashRateForTier(Tier tier) external pure returns (uint256 slashBps) {
        return _slashBps(tier);
    }

    /**
     * @notice Returns all unbonding requests for a validator.
     * @param validator The validator address.
     * @return requests Array of UnbondingRequest structs.
     */
    function getUnbondingRequests(address validator) external view returns (UnbondingRequest[] memory requests) {
        return _unbondingRequests[validator];
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------
    function _computeTier(uint256 amount) internal pure returns (Tier) {
        if (amount >= INSTITUTIONAL_MIN) return Tier.INSTITUTIONAL;
        if (amount >= ENTERPRISE_MIN) return Tier.ENTERPRISE;
        if (amount >= PROFESSIONAL_MIN) return Tier.PROFESSIONAL;
        if (amount >= BASIC_MIN) return Tier.BASIC;
        return Tier.NONE;
    }

    function _slashBps(Tier tier) internal pure returns (uint256) {
        if (tier == Tier.INSTITUTIONAL) return INSTITUTIONAL_SLASH_BPS;
        if (tier == Tier.ENTERPRISE) return ENTERPRISE_SLASH_BPS;
        if (tier == Tier.PROFESSIONAL) return PROFESSIONAL_SLASH_BPS;
        return BASIC_SLASH_BPS;
    }

    function _dailyLimit(Tier tier) internal pure returns (uint256) {
        if (tier == Tier.INSTITUTIONAL) return INSTITUTIONAL_DAILY_LIMIT;
        if (tier == Tier.ENTERPRISE) return ENTERPRISE_DAILY_LIMIT;
        if (tier == Tier.PROFESSIONAL) return PROFESSIONAL_DAILY_LIMIT;
        return BASIC_DAILY_LIMIT;
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
