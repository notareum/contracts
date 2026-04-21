// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.27;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {AccessManaged} from "@openzeppelin/contracts/access/manager/AccessManaged.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title NotaRegistry
 * @author Notareum Labs
 * @notice On-chain registry for .nota resources. Each resource is identified by a
 *         keccak256 hash of (resourceType, chainId, identifier). Unique aliases
 *         (e.g. "alice.nota") can be registered for a NOTA fee.
 * @custom:security-contact security@notareum.com
 */
contract NotareumNotaRegistry is Pausable, AccessManaged {
    using SafeERC20 for IERC20;

    // -------------------------------------------------------------------------
    // Types
    // -------------------------------------------------------------------------

    // Well-known resource type constants (initial set)
    uint8 public constant TYPE_ADDRESS     = 0;
    uint8 public constant TYPE_TRANSACTION = 1;
    uint8 public constant TYPE_CONTRACT    = 2;
    uint8 public constant TYPE_IPFS        = 3;
    uint8 public constant TYPE_NFT         = 4;
    uint8 public constant TYPE_METADATA    = 5;

    // Governance-managed type registry
    mapping(uint8 => bool) public validResourceTypes;
    mapping(uint8 => string) public resourceTypeNames;
    uint8 public resourceTypeCount;

    enum VerificationStatus { UNVERIFIED, PENDING, VERIFIED, DISPUTED, REVOKED }

    enum VerificationLevel { BASIC, ENHANCED, INSTITUTIONAL }

    struct NotaResource {
        uint8 resourceType;
        uint256 chainId;
        bytes identifier;
        bytes32 proofHash;
        address owner;
        VerificationStatus verificationStatus;
        VerificationLevel verificationLevel;
        string alias_;
        uint256 registeredAt;
        uint256 updatedAt;
    }

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public immutable nota;

    /// @notice Fee for alias registration in NOTA (18 decimals).
    uint256 public aliasFee;

    /// @notice Address that receives alias fees (FeeManager).
    address public feeCollector;

    mapping(bytes32 => NotaResource) private _resources;
    mapping(string => bytes32) private _aliasToResourceId;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error ResourceAlreadyExists(bytes32 resourceId);
    error ResourceNotFound(bytes32 resourceId);
    error NotResourceOwner(bytes32 resourceId, address caller);
    error AliasAlreadyTaken(string alias_);
    error AliasAlreadySetForResource(bytes32 resourceId);
    error EmptyIdentifier();
    error ResourceAlreadyRevoked(bytes32 resourceId);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    event ResourceRegistered(
        bytes32 indexed resourceId,
        address indexed owner,
        uint8 resourceType,
        uint256 chainId
    );
    event ResourceUpdated(bytes32 indexed resourceId, bytes32 newProofHash);
    event ResourceRevoked(bytes32 indexed resourceId, address indexed owner);
    event VerificationStatusChanged(
        bytes32 indexed resourceId,
        VerificationStatus oldStatus,
        VerificationStatus newStatus
    );
    event AliasRegistered(bytes32 indexed resourceId, string alias_);
    event AliasFeeUpdated(uint256 newFee);
    event FeeCollectorUpdated(address newCollector);
    event ContractPaused(address indexed by);
    event ContractUnpaused(address indexed by);
    event ResourceTypeAdded(uint8 indexed typeId, string name);
    event ResourceTypeRemoved(uint8 indexed typeId);

    // -------------------------------------------------------------------------
    // Constructor
    // -------------------------------------------------------------------------
    /**
     * @param _nota The NOTA token address.
     * @param _aliasFee Initial alias registration fee.
     * @param _feeCollector Address to receive alias fees (FeeManager).
     * @param initialAuthority The AccessManager contract address.
     */
    constructor(
        address _nota,
        uint256 _aliasFee,
        address _feeCollector,
        address initialAuthority
    ) AccessManaged(initialAuthority) {
        if (_nota == address(0)) revert ZeroAddress();
        if (_feeCollector == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
        aliasFee = _aliasFee;
        feeCollector = _feeCollector;

        _registerType(TYPE_ADDRESS,     "ADDRESS");
        _registerType(TYPE_TRANSACTION, "TRANSACTION");
        _registerType(TYPE_CONTRACT,    "CONTRACT");
        _registerType(TYPE_IPFS,        "IPFS");
        _registerType(TYPE_NFT,         "NFT");
        _registerType(TYPE_METADATA,    "METADATA");
    }

    // -------------------------------------------------------------------------
    // Governance: Resource Type Registry
    // -------------------------------------------------------------------------
    /**
     * @notice Adds a new resource type to the registry. Restricted to authorized roles.
     * @param typeId The uint8 identifier for the new type.
     * @param name The human-readable name for the type.
     */
    function addResourceType(uint8 typeId, string calldata name) external restricted {
        require(!validResourceTypes[typeId], "Type already exists");
        validResourceTypes[typeId] = true;
        resourceTypeNames[typeId] = name;
        resourceTypeCount++;
        emit ResourceTypeAdded(typeId, name);
    }

    /**
     * @notice Removes a resource type from the registry. Restricted to authorized roles.
     * @param typeId The uint8 identifier of the type to remove.
     */
    function removeResourceType(uint8 typeId) external restricted {
        require(validResourceTypes[typeId], "Type does not exist");
        validResourceTypes[typeId] = false;
        delete resourceTypeNames[typeId];
        resourceTypeCount--;
        emit ResourceTypeRemoved(typeId);
    }

    // -------------------------------------------------------------------------
    // Registration Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Registers a new .nota resource on-chain.
     * @param resourceType The type of resource (must be a valid registered type).
     * @param chainId The chain ID the resource exists on.
     * @param identifier Raw identifier bytes (address, tx hash, CID, etc.).
     * @param proofHash A hash of off-chain proof material.
     * @param alias_ Optional alias (empty string to skip alias registration).
     * @return resourceId The keccak256-derived resource ID.
     */
    function register(
        uint8 resourceType,
        uint256 chainId,
        bytes calldata identifier,
        bytes32 proofHash,
        string calldata alias_
    ) external whenNotPaused returns (bytes32 resourceId) {
        if (identifier.length == 0) revert EmptyIdentifier();
        require(validResourceTypes[resourceType], "Invalid resource type");

        resourceId = _computeResourceId(resourceType, chainId, identifier);
        if (_resources[resourceId].registeredAt != 0) revert ResourceAlreadyExists(resourceId);

        _resources[resourceId] = NotaResource({
            resourceType: resourceType,
            chainId: chainId,
            identifier: identifier,
            proofHash: proofHash,
            owner: msg.sender,
            verificationStatus: VerificationStatus.UNVERIFIED,
            verificationLevel: VerificationLevel.BASIC,
            alias_: "",
            registeredAt: block.timestamp,
            updatedAt: block.timestamp
        });

        emit ResourceRegistered(resourceId, msg.sender, resourceType, chainId);

        if (bytes(alias_).length > 0) {
            _registerAlias(resourceId, alias_);
        }
    }

    /**
     * @notice Updates the proof hash of a registered resource.
     * @param resourceId The resource ID.
     * @param newProofHash The updated proof hash.
     */
    function updateResource(bytes32 resourceId, bytes32 newProofHash) external whenNotPaused {
        NotaResource storage resource = _requireResource(resourceId);
        if (resource.owner != msg.sender) revert NotResourceOwner(resourceId, msg.sender);
        if (resource.verificationStatus == VerificationStatus.REVOKED) {
            revert ResourceAlreadyRevoked(resourceId);
        }

        resource.proofHash = newProofHash;
        resource.updatedAt = block.timestamp;

        emit ResourceUpdated(resourceId, newProofHash);
    }

    /**
     * @notice Revokes a resource. Only the resource owner may revoke.
     * @param resourceId The resource ID to revoke.
     */
    function revokeResource(bytes32 resourceId) external whenNotPaused {
        NotaResource storage resource = _requireResource(resourceId);
        if (resource.owner != msg.sender) revert NotResourceOwner(resourceId, msg.sender);

        VerificationStatus old = resource.verificationStatus;
        resource.verificationStatus = VerificationStatus.REVOKED;
        resource.updatedAt = block.timestamp;

        emit VerificationStatusChanged(resourceId, old, VerificationStatus.REVOKED);
        emit ResourceRevoked(resourceId, msg.sender);
    }

    /**
     * @notice Registers a unique alias for a resource. Costs `aliasFee` NOTA.
     * @param resourceId The resource to attach the alias to.
     * @param alias_ The alias string (e.g. "alice.nota").
     */
    function registerAlias(bytes32 resourceId, string calldata alias_) external whenNotPaused {
        _requireResource(resourceId);
        nota.safeTransferFrom(msg.sender, feeCollector, aliasFee);
        _registerAlias(resourceId, alias_);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Updates the verification status of a resource. Restricted to VerificationEngine.
     * @param resourceId The resource ID.
     * @param status The new verification status.
     */
    function setVerificationStatus(bytes32 resourceId, VerificationStatus status)
        external
        restricted
    {
        NotaResource storage resource = _requireResource(resourceId);
        VerificationStatus old = resource.verificationStatus;
        resource.verificationStatus = status;
        resource.updatedAt = block.timestamp;

        emit VerificationStatusChanged(resourceId, old, status);
    }

    /**
     * @notice Updates the alias fee. Restricted to authorized roles.
     * @param newFee The new fee amount in NOTA.
     */
    function setAliasFee(uint256 newFee) external restricted {
        aliasFee = newFee;
        emit AliasFeeUpdated(newFee);
    }

    /**
     * @notice Updates the fee collector address. Restricted to authorized roles.
     * @param newCollector The new fee collector address.
     */
    function setFeeCollector(address newCollector) external restricted {
        if (newCollector == address(0)) revert ZeroAddress();
        feeCollector = newCollector;
        emit FeeCollectorUpdated(newCollector);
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
     * @notice Returns resource info for a given resource ID.
     * @param resourceId The resource ID.
     * @return resource The NotaResource struct.
     */
    function getResource(bytes32 resourceId) external view returns (NotaResource memory resource) {
        return _resources[resourceId];
    }

    /**
     * @notice Returns the resource ID for a registered alias.
     * @param alias_ The alias string.
     * @return resourceId The resource ID mapped to the alias.
     */
    function resolveAlias(string calldata alias_) external view returns (bytes32 resourceId) {
        return _aliasToResourceId[alias_];
    }

    /**
     * @notice Computes the resource ID for a given type, chainId, and identifier.
     * @param resourceType The resource type.
     * @param chainId The chain ID.
     * @param identifier The identifier bytes.
     * @return resourceId The keccak256 resource ID.
     */
    function computeResourceId(uint8 resourceType, uint256 chainId, bytes calldata identifier)
        external
        pure
        returns (bytes32 resourceId)
    {
        return _computeResourceId(resourceType, chainId, identifier);
    }

    // -------------------------------------------------------------------------
    // Internal Helpers
    // -------------------------------------------------------------------------
    function _computeResourceId(uint8 resourceType, uint256 chainId, bytes memory identifier)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encodePacked(resourceType, chainId, identifier));
    }

    function _requireResource(bytes32 resourceId) internal view returns (NotaResource storage resource) {
        resource = _resources[resourceId];
        if (resource.registeredAt == 0) revert ResourceNotFound(resourceId);
    }

    function _registerAlias(bytes32 resourceId, string memory alias_) internal {
        NotaResource storage resource = _resources[resourceId];

        if (bytes(resource.alias_).length != 0) revert AliasAlreadySetForResource(resourceId);
        if (_aliasToResourceId[alias_] != bytes32(0)) revert AliasAlreadyTaken(alias_);

        resource.alias_ = alias_;
        _aliasToResourceId[alias_] = resourceId;

        emit AliasRegistered(resourceId, alias_);
    }

    function _registerType(uint8 typeId, string memory name) internal {
        validResourceTypes[typeId] = true;
        resourceTypeNames[typeId] = name;
        resourceTypeCount++;
        emit ResourceTypeAdded(typeId, name);
    }
}
