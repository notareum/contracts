// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {NotareumNotaRegistry} from "./NotareumNotaRegistry.sol";
import {NotareumValidatorStaking} from "./NotareumValidatorStaking.sol";
import {NotareumFeeManager} from "./NotareumFeeManager.sol";
import {NotaStatus, VerificationLevel} from "./NotareumNotaTypes.sol";

/**
 * @title VerificationEngine
 * @author Notareum Labs
 * @notice Core verification logic for the Notareum Protocol. Any account may
 *         request verification of a minted file, identified by its notaId; staked
 *         validators submit attestations; quorum determines the outcome. An approved
 *         file becomes VERIFIED and canonical for its resource.
 * @dev Quorum: BASIC=3, ENHANCED=7, INSTITUTIONAL=15.
 *      Approval threshold: 67% for BASIC, 75% for ENHANCED/INSTITUTIONAL.
 *
 *      Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumVerificationEngine is PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------
    struct VerificationRequest {
        bytes32 notaId;
        VerificationLevel level;
        address requester;
        uint256 feeDeposited;
        uint256 approvals;
        uint256 rejections;
        bool resolved;
    }

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    uint256 public constant QUORUM_BASIC        = 3;
    uint256 public constant QUORUM_ENHANCED     = 7;
    uint256 public constant QUORUM_INSTITUTIONAL= 15;

    // Approval thresholds in basis points
    uint256 public constant THRESHOLD_BASIC       = 6700; // 67%
    uint256 public constant THRESHOLD_ENHANCED    = 7500; // 75%
    uint256 public constant THRESHOLD_INSTITUTIONAL= 7500; // 75%

    uint256 private constant BPS_DENOM = 10_000;

    // Verification fees in NOTA (18 decimals)
    uint256 public constant FEE_BASIC        = 100  * 10 ** 18;
    uint256 public constant FEE_ENHANCED     = 500  * 10 ** 18;
    uint256 public constant FEE_INSTITUTIONAL= 2000 * 10 ** 18;

    // Partial refund on rejection (50%)
    uint256 public constant REJECTION_REFUND_BPS = 5000;

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public nota;
    NotareumNotaRegistry public registry;
    NotareumValidatorStaking public staking;

    /// @notice Address of the FeeManager for fee routing.
    /// @dev Must be a NotareumFeeManager on which this contract holds ROLE_OPERATOR:
    ///      the unrefunded part of a rejected request's fee is paid in through its
    ///      `collectFee`, and a rejection cannot resolve while that call reverts.
    address public feeManager;

    uint256 private _nextRequestId;

    mapping(uint256 => VerificationRequest) private _requests;
    // notaId -> requestId (active request; 0 = none)
    mapping(bytes32 => uint256) private _activeRequest;
    // requestId -> validator -> voted?
    mapping(uint256 => mapping(address => bool)) private _voted;
    // requestId -> list of approving validators (for reward distribution)
    mapping(uint256 => address[]) private _approvers;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error NotVerifiable(bytes32 notaId);
    error AlreadyPendingVerification(bytes32 notaId);
    error NotAValidator(address validator);
    error AlreadyVoted(uint256 requestId, address validator);
    error RequestAlreadyResolved(uint256 requestId);
    error RequestNotFound(uint256 requestId);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event VerificationRequested(
        uint256 indexed requestId,
        bytes32 indexed notaId,
        VerificationLevel level,
        address requester,
        uint256 fee
    );
    event AttestationSubmitted(
        uint256 indexed requestId,
        address indexed validator,
        bool approved
    );
    event VerificationResolved(
        uint256 indexed requestId,
        bytes32 indexed notaId,
        bool verified,
        uint256 approvals,
        uint256 rejections
    );
    event FeeManagerUpdated(address newFeeManager);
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
     * @param _registry The NotareumNotaRegistry contract address.
     * @param _staking The ValidatorStaking contract address.
     * @param _feeManager The FeeManager contract address.
     * @param initialAuthority The AccessManager contract address.
     */
    function initialize(
        address _nota,
        address _registry,
        address _staking,
        address _feeManager,
        address initialAuthority
    ) external initializer {
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        if (_registry == address(0)) revert ZeroAddress();
        if (_staking == address(0)) revert ZeroAddress();
        if (_feeManager == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
        registry = NotareumNotaRegistry(_registry);
        staking = NotareumValidatorStaking(_staking);
        feeManager = _feeManager;
    }

    // -------------------------------------------------------------------------
    // Core Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Requests verification of a minted file. Any account may submit and pay;
     *         it need not be the issuer.
     * @dev The file must be REGISTERED, not expired, and its issuer's head for the
     *      resource, and the resource must have no canonical file from another issuer.
     *      Otherwise reverts with `NotVerifiable`.
     * @param notaId The file to verify.
     * @param level The desired verification level.
     * @return requestId The new verification request ID.
     */
    function requestVerification(bytes32 notaId, VerificationLevel level)
        external
        whenNotPaused
        returns (uint256 requestId)
    {
        if (_activeRequest[notaId] != 0) revert AlreadyPendingVerification(notaId);
        if (!registry.isVerifiable(notaId)) revert NotVerifiable(notaId);

        uint256 fee = _feeForLevel(level);
        nota.safeTransferFrom(msg.sender, address(this), fee);

        requestId = ++_nextRequestId;

        _requests[requestId] = VerificationRequest({
            notaId: notaId,
            level: level,
            requester: msg.sender,
            feeDeposited: fee,
            approvals: 0,
            rejections: 0,
            resolved: false
        });
        _activeRequest[notaId] = requestId;

        // Update status to PENDING
        registry.setStatus(notaId, NotaStatus.PENDING);

        emit VerificationRequested(requestId, notaId, level, msg.sender, fee);
    }

    /**
     * @notice Submits an attestation vote for a pending verification request.
     * @param notaId The file being verified.
     * @param approved True to approve, false to reject.
     */
    function submitAttestation(bytes32 notaId, bool approved) external whenNotPaused {
        if (!staking.isValidator(msg.sender)) revert NotAValidator(msg.sender);

        uint256 requestId = _activeRequest[notaId];
        if (requestId == 0) revert RequestNotFound(0);

        VerificationRequest storage req = _requests[requestId];
        if (req.resolved) revert RequestAlreadyResolved(requestId);
        if (_voted[requestId][msg.sender]) revert AlreadyVoted(requestId, msg.sender);

        // Record daily verification for validator
        staking.recordVerification(msg.sender);

        _voted[requestId][msg.sender] = true;

        if (approved) {
            req.approvals++;
            _approvers[requestId].push(msg.sender);
        } else {
            req.rejections++;
        }

        emit AttestationSubmitted(requestId, msg.sender, approved);

        _tryResolve(requestId, req);
    }

    // -------------------------------------------------------------------------
    // View Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Returns attestation counts for a file's active request.
     * @param notaId The file.
     * @return requestId The active request ID (0 if none).
     * @return approvals Number of approval votes.
     * @return rejections Number of rejection votes.
     * @return resolved Whether the request has been resolved.
     */
    function getAttestations(bytes32 notaId)
        external
        view
        returns (uint256 requestId, uint256 approvals, uint256 rejections, bool resolved)
    {
        requestId = _activeRequest[notaId];
        if (requestId == 0) return (0, 0, 0, false);
        VerificationRequest memory req = _requests[requestId];
        return (requestId, req.approvals, req.rejections, req.resolved);
    }

    /**
     * @notice Returns the verification request details.
     * @param requestId The request ID.
     * @return req The VerificationRequest struct.
     */
    function getRequest(uint256 requestId) external view returns (VerificationRequest memory req) {
        return _requests[requestId];
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Updates the FeeManager address. Restricted to authorized roles.
     * @param newFeeManager The new FeeManager address.
     */
    function setFeeManager(address newFeeManager) external restricted {
        if (newFeeManager == address(0)) revert ZeroAddress();
        feeManager = newFeeManager;
        emit FeeManagerUpdated(newFeeManager);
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
    // Internal Helpers
    // -------------------------------------------------------------------------
    function _tryResolve(uint256 requestId, VerificationRequest storage req) internal {
        uint256 quorum = _quorumForLevel(req.level);
        uint256 total = req.approvals + req.rejections;

        if (total < quorum) return;

        uint256 threshold = _thresholdForLevel(req.level);
        bool verified = (req.approvals * BPS_DENOM) / total >= threshold;

        // Requests from two issuers can be open for one resource at the same time. The
        // first to be approved takes the canonical slot. A later approval cannot produce
        // a second verified file, so it resolves as not verified.
        if (verified && registry.canonicalHeldByOther(req.notaId)) verified = false;

        req.resolved = true;
        delete _activeRequest[req.notaId];

        if (verified) {
            // Records the level, makes the file canonical for its resource, and supersedes
            // the issuer's previously verified file if there is one.
            registry.setVerified(req.notaId, req.level);
            // Distribute fee to approving validators
            _distributeRewards(requestId, req);
        } else {
            registry.setStatus(req.notaId, NotaStatus.REGISTERED);
            // Partial refund to requester
            uint256 refund = (req.feeDeposited * REJECTION_REFUND_BPS) / BPS_DENOM;
            if (refund > 0) {
                nota.safeTransfer(req.requester, refund);
            }
            // The remaining fee goes to the fee manager through collectFee, so that it
            // is counted in its pendingFees. A plain transfer would leave it there with
            // no way to distribute it.
            uint256 remaining = req.feeDeposited - refund;
            if (remaining > 0) {
                nota.forceApprove(feeManager, remaining);
                NotareumFeeManager(feeManager).collectFee(
                    address(this),
                    remaining,
                    NotareumFeeManager.FeeType.VERIFICATION
                );
            }
        }

        emit VerificationResolved(requestId, req.notaId, verified, req.approvals, req.rejections);
    }

    function _distributeRewards(uint256 requestId, VerificationRequest storage req) internal {
        address[] memory approvers = _approvers[requestId];
        if (approvers.length == 0) return;

        uint256 rewardPerValidator = req.feeDeposited / approvers.length;
        for (uint256 i = 0; i < approvers.length; i++) {
            if (rewardPerValidator > 0) {
                nota.safeTransfer(approvers[i], rewardPerValidator);
            }
        }
    }

    function _quorumForLevel(VerificationLevel level) internal pure returns (uint256) {
        if (level == VerificationLevel.INSTITUTIONAL) return QUORUM_INSTITUTIONAL;
        if (level == VerificationLevel.ENHANCED) return QUORUM_ENHANCED;
        return QUORUM_BASIC;
    }

    function _thresholdForLevel(VerificationLevel level) internal pure returns (uint256) {
        if (level == VerificationLevel.BASIC) return THRESHOLD_BASIC;
        return THRESHOLD_ENHANCED; // same for ENHANCED and INSTITUTIONAL
    }

    function _feeForLevel(VerificationLevel level) internal pure returns (uint256) {
        if (level == VerificationLevel.INSTITUTIONAL) return FEE_INSTITUTIONAL;
        if (level == VerificationLevel.ENHANCED) return FEE_ENHANCED;
        return FEE_BASIC;
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
