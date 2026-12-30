// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/ERC20Upgradeable.sol";
import {ERC20BurnableUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20BurnableUpgradeable.sol";
import {ERC20PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20PausableUpgradeable.sol";
import {ERC20PermitUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20PermitUpgradeable.sol";
import {ERC20VotesUpgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/extensions/ERC20VotesUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {NoncesUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/NoncesUpgradeable.sol";

/**
 * @title NOTAToken
 * @author Notareum Labs
 * @notice The NOTA governance and utility token for the Notareum Protocol.
 * @dev ERC-20 with permit, votes, pausable, and access-managed mint/burn.
 *
 *      Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumNOTAToken is
    ERC20Upgradeable,
    ERC20BurnableUpgradeable,
    ERC20PausableUpgradeable,
    ERC20PermitUpgradeable,
    ERC20VotesUpgradeable,
    AccessManagedUpgradeable,
    UUPSUpgradeable
{
    /// @notice Total initial supply: 1,000,000,000 NOTA (18 decimals).
    uint256 public constant INITIAL_SUPPLY = 1_000_000_000 * 10 ** 18;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    /// @notice Thrown when trying to mint to the zero address.
    error ZeroAddress();
    /// @notice Thrown when burn amount exceeds balance.
    error InsufficientBalance(uint256 requested, uint256 available);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    /// @notice Emitted when tokens are minted via the restricted mint function.
    event Minted(address indexed to, uint256 amount);
    /// @notice Emitted when tokens are burned via the restricted burn function.
    event Burned(address indexed from, uint256 amount);
    /// @notice Emitted when the contract is paused.
    event ContractPaused(address indexed by);
    /// @notice Emitted when the contract is unpaused.
    event ContractUnpaused(address indexed by);

    // -------------------------------------------------------------------------
    // Initialization
    // -------------------------------------------------------------------------
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @notice Sets the token up and mints the initial supply. Called once, by the proxy's constructor.
     * @param initialAuthority The AccessManager contract address.
     * @param initialHolder The account that receives the initial supply.
     */
    function initialize(address initialAuthority, address initialHolder) external initializer {
        if (initialHolder == address(0)) revert ZeroAddress();
        __ERC20_init("Notareum", "NOTA");
        __ERC20Permit_init("Notareum");
        __ERC20Votes_init();
        __ERC20Pausable_init();
        __AccessManaged_init(initialAuthority);

        _mint(initialHolder, INITIAL_SUPPLY);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Mints new NOTA tokens. Restricted to authorized roles.
     * @param to The recipient address.
     * @param amount The amount to mint (in wei).
     */
    function mint(address to, uint256 amount) external restricted {
        if (to == address(0)) revert ZeroAddress();
        _mint(to, amount);
        emit Minted(to, amount);
    }

    /**
     * @notice Burns NOTA tokens from an account. Restricted to authorized roles.
     * @param from The account to burn from.
     * @param amount The amount to burn (in wei).
     */
    function burn(address from, uint256 amount) external restricted {
        uint256 bal = balanceOf(from);
        if (amount > bal) revert InsufficientBalance(amount, bal);
        _burn(from, amount);
        emit Burned(from, amount);
    }

    /**
     * @notice Pauses all token transfers. Restricted to authorized roles.
     */
    function pause() external restricted {
        _pause();
        emit ContractPaused(msg.sender);
    }

    /**
     * @notice Unpauses token transfers. Restricted to authorized roles.
     */
    function unpause() external restricted {
        _unpause();
        emit ContractUnpaused(msg.sender);
    }

    // -------------------------------------------------------------------------
    // Overrides
    // -------------------------------------------------------------------------
    function _update(address from, address to, uint256 value)
        internal
        override(ERC20Upgradeable, ERC20PausableUpgradeable, ERC20VotesUpgradeable)
    {
        super._update(from, to, value);
    }

    function nonces(address owner) public view override(ERC20PermitUpgradeable, NoncesUpgradeable) returns (uint256) {
        return super.nonces(owner);
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
