// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
 * @title MockERC1271Wallet
 * @notice Test-only contract account. Accepts a signature when it was produced by the
 *         current owner key, so signing authority can be rotated behind a stable address.
 */
contract MockERC1271Wallet is IERC1271 {
    address public owner;

    error NotOwner();
    error CallFailed(bytes returndata);

    constructor(address owner_) {
        owner = owner_;
    }

    function setOwner(address newOwner) external {
        if (msg.sender != owner) revert NotOwner();
        owner = newOwner;
    }

    /// @notice Forwards a call, so the wallet can act as an issuer (for example to revoke).
    function execute(address target, bytes calldata data) external returns (bytes memory) {
        if (msg.sender != owner) revert NotOwner();
        (bool ok, bytes memory returndata) = target.call(data);
        if (!ok) revert CallFailed(returndata);
        return returndata;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view override returns (bytes4) {
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecoverCalldata(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == owner) return IERC1271.isValidSignature.selector;
        return 0xffffffff;
    }
}
