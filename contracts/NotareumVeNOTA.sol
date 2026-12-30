// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC721EnumerableUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC721/extensions/ERC721EnumerableUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title VeNOTA
 * @author Notareum Labs
 * @notice Vote-escrow contract for NOTA. Users lock NOTA for 3 months to 4 years
 *         and receive an NFT representing their lock position. Voting power decays
 *         linearly as the lock approaches expiry.
 * @dev Lock positions are ERC-721 NFTs. Voting power = amount * (timeRemaining / maxDuration).
 *
 *      Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumVeNOTA is ERC721EnumerableUpgradeable, PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    /// @notice Minimum lock duration: 3 months (91.25 days).
    uint256 public constant MIN_DURATION = 91 days;
    /// @notice Maximum lock duration: 4 years (1461 days).
    uint256 public constant MAX_DURATION = 1461 days;
    /// @notice Voting power multiplier scale (10 = 10x at max duration).
    uint256 public constant MAX_MULTIPLIER = 10;

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    /// @notice The NOTA token contract.
    IERC20 public nota;

    /// @notice Counter for NFT token IDs.
    uint256 private _nextTokenId;

    /// @notice Lock position data.
    struct LockPosition {
        uint256 amount;      // NOTA locked
        uint256 lockStart;   // timestamp when lock was created/extended
        uint256 lockEnd;     // expiry timestamp
    }

    /// @notice Mapping from tokenId to lock position.
    mapping(uint256 => LockPosition) private _locks;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAmount();
    error ZeroAddress();
    error DurationTooShort(uint256 provided, uint256 minimum);
    error DurationTooLong(uint256 provided, uint256 maximum);
    error NotLockOwner(uint256 tokenId, address caller);
    error LockNotExpired(uint256 tokenId, uint256 expiry, uint256 current);
    error NewDurationNotLonger(uint256 newEnd, uint256 currentEnd);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event LockCreated(uint256 indexed tokenId, address indexed owner, uint256 amount, uint256 lockEnd);
    event LockAmountIncreased(uint256 indexed tokenId, uint256 addedAmount, uint256 newTotal);
    event LockExtended(uint256 indexed tokenId, uint256 newLockEnd);
    event Withdrawn(uint256 indexed tokenId, address indexed owner, uint256 amount);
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
        __ERC721_init("Notareum Vote-Escrow", "veNOTA");
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
    }

    // -------------------------------------------------------------------------
    // Lock Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Creates a new lock position as an NFT.
     * @param amount The amount of NOTA to lock.
     * @param duration The lock duration in seconds (3 months to 4 years).
     * @return tokenId The minted NFT token ID representing this lock.
     */
    function createLock(uint256 amount, uint256 duration)
        external
        whenNotPaused
        returns (uint256 tokenId)
    {
        if (amount == 0) revert ZeroAmount();
        if (duration < MIN_DURATION) revert DurationTooShort(duration, MIN_DURATION);
        if (duration > MAX_DURATION) revert DurationTooLong(duration, MAX_DURATION);

        tokenId = _nextTokenId++;
        uint256 lockEnd = block.timestamp + duration;

        _locks[tokenId] = LockPosition({
            amount: amount,
            lockStart: block.timestamp,
            lockEnd: lockEnd
        });

        _safeMint(msg.sender, tokenId);
        nota.safeTransferFrom(msg.sender, address(this), amount);

        emit LockCreated(tokenId, msg.sender, amount, lockEnd);
    }

    /**
     * @notice Adds more NOTA to an existing lock.
     * @param tokenId The NFT token ID of the lock.
     * @param amount The additional NOTA to add.
     */
    function increaseLockAmount(uint256 tokenId, uint256 amount) external whenNotPaused {
        if (ownerOf(tokenId) != msg.sender) revert NotLockOwner(tokenId, msg.sender);
        if (amount == 0) revert ZeroAmount();

        LockPosition storage lock = _locks[tokenId];
        lock.amount += amount;

        nota.safeTransferFrom(msg.sender, address(this), amount);

        emit LockAmountIncreased(tokenId, amount, lock.amount);
    }

    /**
     * @notice Extends the lock duration of an existing position.
     * @param tokenId The NFT token ID of the lock.
     * @param newDuration The new total duration from now (must result in a later expiry).
     */
    function extendLock(uint256 tokenId, uint256 newDuration) external whenNotPaused {
        if (ownerOf(tokenId) != msg.sender) revert NotLockOwner(tokenId, msg.sender);
        if (newDuration < MIN_DURATION) revert DurationTooShort(newDuration, MIN_DURATION);
        if (newDuration > MAX_DURATION) revert DurationTooLong(newDuration, MAX_DURATION);

        LockPosition storage lock = _locks[tokenId];
        uint256 newEnd = block.timestamp + newDuration;

        if (newEnd <= lock.lockEnd) revert NewDurationNotLonger(newEnd, lock.lockEnd);

        lock.lockStart = block.timestamp;
        lock.lockEnd = newEnd;

        emit LockExtended(tokenId, newEnd);
    }

    /**
     * @notice Withdraws NOTA after lock expiry and burns the NFT.
     * @param tokenId The NFT token ID of the lock.
     */
    function withdraw(uint256 tokenId) external whenNotPaused {
        if (ownerOf(tokenId) != msg.sender) revert NotLockOwner(tokenId, msg.sender);

        LockPosition memory lock = _locks[tokenId];
        if (block.timestamp < lock.lockEnd) {
            revert LockNotExpired(tokenId, lock.lockEnd, block.timestamp);
        }

        uint256 amount = lock.amount;
        delete _locks[tokenId];

        _burn(tokenId);
        nota.safeTransfer(msg.sender, amount);

        emit Withdrawn(tokenId, msg.sender, amount);
    }

    // -------------------------------------------------------------------------
    // View Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Returns the current voting power for a lock position.
     * @dev Power decays linearly: amount * timeRemaining / MAX_DURATION * MAX_MULTIPLIER.
     * @param tokenId The NFT token ID.
     * @return power The current voting power.
     */
    function votingPower(uint256 tokenId) public view returns (uint256 power) {
        LockPosition memory lock = _locks[tokenId];
        if (lock.lockEnd <= block.timestamp) return 0;

        uint256 timeRemaining = lock.lockEnd - block.timestamp;
        // power = amount * (timeRemaining / MAX_DURATION) * MAX_MULTIPLIER
        // Use MAX_MULTIPLIER=10 so max 4yr lock gives 10x
        power = (lock.amount * timeRemaining * MAX_MULTIPLIER) / MAX_DURATION;
    }

    /**
     * @notice Returns the sum of all active voting powers.
     * @return total The total voting power across all lock positions.
     */
    function totalVotingPower() external view returns (uint256 total) {
        uint256 supply = totalSupply();
        for (uint256 i = 0; i < supply; i++) {
            total += votingPower(tokenByIndex(i));
        }
    }

    /**
     * @notice Returns the lock position details for a given token ID.
     * @param tokenId The NFT token ID.
     * @return amount The locked NOTA amount.
     * @return lockStart The timestamp when the lock started.
     * @return lockEnd The expiry timestamp.
     */
    function lockInfo(uint256 tokenId)
        external
        view
        returns (uint256 amount, uint256 lockStart, uint256 lockEnd)
    {
        LockPosition memory lock = _locks[tokenId];
        return (lock.amount, lock.lockStart, lock.lockEnd);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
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
    // Overrides
    // -------------------------------------------------------------------------
    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC721EnumerableUpgradeable)
        returns (bool)
    {
        return super.supportsInterface(interfaceId);
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
