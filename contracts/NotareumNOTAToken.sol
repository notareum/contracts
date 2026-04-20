// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Pausable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Pausable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ERC20Votes} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Votes.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";

/**
 * @title NOTAToken
 * @author Notareum Labs
 * @notice The NOTA governance and utility token for the Notareum Protocol.
 * @dev ERC-20 with permit, votes, pausable, and access-managed mint/burn.
 * @custom:security-contact security@notareum.com
 */
contract NotareumNOTAToken is ERC20, ERC20Burnable, ERC20Pausable, ERC20Permit, ERC20Votes, AccessManaged {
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
    // Constructor
    // -------------------------------------------------------------------------
    /**
     * @notice Deploys the NOTA token and mints the initial supply to the deployer.
     * @param initialAuthority The AccessManager contract address.
     */
    constructor(address initialAuthority)
        ERC20("Notareum", "NOTA")
        ERC20Permit("Notareum")
        AccessManaged(initialAuthority)
    {
        _mint(msg.sender, INITIAL_SUPPLY);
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
        override(ERC20, ERC20Pausable, ERC20Votes)
    {
        super._update(from, to, value);
    }

    function nonces(address owner) public view override(ERC20Permit, Nonces) returns (uint256) {
        return super.nonces(owner);
    }
}
