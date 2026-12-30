// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {AccessManagedUpgradeable} from "@openzeppelin/contracts-upgradeable/access/manager/AccessManagedUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {
    Nota,
    ControlProof,
    NotaStatus,
    VerificationLevel,
    NotaRecord,
    ResourceInfo,
    ConformanceFailed,
    INotareumConformanceGate,
    INotareumGateRegistry,
    NotaHash
} from "./NotareumNotaTypes.sol";

/**
 * @title NotaRegistry
 * @author Notareum Labs
 * @notice On-chain record of every .nota file and of the resources those files describe
 *         (protocol/v1.1/02-resource-registry). A file is created by `mint`, which passes
 *         its content through the Conformance Gate. Records are keyed by `notaId`, the
 *         EIP-712 digest of the content under this registry's domain.
 * @dev The gate decides whether content conforms (G1 to G9). The registry computes the
 *      two identifiers itself and enforces the rules that protect its own state (G10 to
 *      G13), whatever gate is installed.
 *
 *      Runs behind an ERC-1967 proxy and is upgraded through UUPS. Append new storage
 *      variables after the existing ones; never reorder, retype or remove one.
 * @custom:security-contact security@notareum.com
 */
contract NotareumNotaRegistry is PausableUpgradeable, AccessManagedUpgradeable, UUPSUpgradeable, INotareumGateRegistry {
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

    /// @dev An alias is bound to a claim: one issuer's files about one resource.
    struct AliasBinding {
        bytes32 resourceId;
        address owner;
    }

    // -------------------------------------------------------------------------
    // Constants
    // -------------------------------------------------------------------------
    /// @notice Hard cap on `mintFee` (10 NOTA). Not a governance parameter.
    uint256 public constant MAX_MINT_FEE = 10 * 10 ** 18;

    /// @notice Metadata size limit of the file format. `maxMetadataBytes` cannot exceed it.
    uint32 public constant FORMAT_MAX_METADATA_BYTES = 32_768;

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    IERC20 public nota;

    /// @notice Fee charged to the submitter of every mint, in NOTA (18 decimals).
    uint256 public mintFee;

    /// @notice Fee charged when a mint registers a new alias, in NOTA (18 decimals).
    uint256 public aliasFee;

    /// @notice Address that receives mint and alias fees (FeeManager).
    address public feeCollector;

    /// @notice The Conformance Gate every mint must pass.
    INotareumConformanceGate public conformanceGate;

    /// @notice `RULESET` of the current gate, stored in each record it admits.
    uint16 public ruleset;

    /// @notice Largest metadata payload a mint may carry.
    uint32 public maxMetadataBytes;

    // Governance-managed type registry
    mapping(uint8 => bool) public validResourceTypes;
    mapping(uint8 => string) public resourceTypeNames;
    /// @notice keccak256(name) => typeId + 1; 0 if unknown.
    mapping(bytes32 => uint8) public resourceTypeIdByName;
    uint8 public resourceTypeCount;

    /// @notice Resources that can no longer be minted.
    mapping(bytes32 => bool) public isDenied;
    /// @notice Issuer accounts that can no longer mint.
    mapping(address => bool) public isIssuerDenied;

    mapping(bytes32 => NotaRecord) private _notas;
    mapping(bytes32 => ResourceInfo) private _resources;
    // resourceId -> issuer -> the issuer's current live file
    mapping(bytes32 => mapping(address => bytes32)) private _heads;
    // notaId -> status to restore when a dispute ends without revocation. SUPERSEDED when
    // the issuer's successor was verified while this file was in dispute.
    mapping(bytes32 => NotaStatus) private _disputedFrom;
    // keccak256(alias) -> binding
    mapping(bytes32 => AliasBinding) private _aliases;
    // resourceId -> issuer -> keccak256(alias) of the claim's alias
    mapping(bytes32 => mapping(address => bytes32)) private _claimAlias;

    // -------------------------------------------------------------------------
    // Custom Errors
    // -------------------------------------------------------------------------
    error ZeroAddress();
    error ConformanceGateNotSet();
    error ConformanceGateMismatch();
    error InvalidConformanceGate(address gate);
    error NotaNotFound(bytes32 notaId);
    error NotIssuer(bytes32 notaId, address caller);
    error InvalidStatusTransition(bytes32 notaId, NotaStatus from, NotaStatus to);
    error NotVerifiable(bytes32 notaId);
    error CanonicalSlotTaken(bytes32 resourceId, bytes32 canonical);
    error MintFeeTooHigh(uint256 fee, uint256 max);
    error MaxMetadataBytesTooHigh(uint32 value, uint32 max);
    error InvalidResourceTypeId(uint8 typeId);
    error InvalidResourceTypeName(string name);
    error ResourceTypeNameTaken(string name);
    error UnknownResourceType(string name);

    // -------------------------------------------------------------------------
    // Events
    // -------------------------------------------------------------------------
    /// @notice A file was created. Carries everything in revision 0 of the container.
    event NotaMinted(
        bytes32 indexed notaId,
        bytes32 indexed resourceId,
        address indexed issuer,
        uint16 ruleset,
        ControlProof controlProof,
        Nota nota,
        bytes metadata,
        bytes signature
    );
    event StatusChanged(bytes32 indexed notaId, NotaStatus oldStatus, NotaStatus newStatus);
    event NotaRevoked(bytes32 indexed notaId, address indexed issuer);
    /// @notice The file that speaks for a resource changed. `notaId` is zero when cleared.
    event CanonicalChanged(bytes32 indexed resourceId, bytes32 indexed notaId);
    event AliasRegistered(bytes32 indexed resourceId, address indexed owner, string alias_);
    event MintFeesCollected(bytes32 indexed notaId, address indexed payer, uint256 mintFee, uint256 aliasFee);
    event ConformanceGateUpdated(address indexed gate, uint16 ruleset);
    event MintFeeUpdated(uint256 newFee);
    event AliasFeeUpdated(uint256 newFee);
    event FeeCollectorUpdated(address newCollector);
    event MaxMetadataBytesUpdated(uint32 newMax);
    event ResourceDenylistUpdated(bytes32 indexed resourceId, bool denied, address indexed by);
    event IssuerDenylistUpdated(address indexed issuer, bool denied, address indexed by);
    event ContractPaused(address indexed by);
    event ContractUnpaused(address indexed by);
    event ResourceTypeAdded(uint8 indexed typeId, string name);
    event ResourceTypeRemoved(uint8 indexed typeId);

    // -------------------------------------------------------------------------
    // Initialization
    // -------------------------------------------------------------------------
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /**
     * @dev The Conformance Gate is deployed after the registry, because it is bound to the
     *      registry's address. Minting reverts until `setConformanceGate` has been called.
     * @param _nota The NOTA token address.
     * @param _aliasFee Initial alias registration fee.
     * @param _feeCollector Address to receive mint and alias fees (FeeManager).
     * @param initialAuthority The AccessManager contract address.
     */
    function initialize(
        address _nota,
        uint256 _aliasFee,
        address _feeCollector,
        address initialAuthority
    ) external initializer {
        __Pausable_init();
        __AccessManaged_init(initialAuthority);

        if (_nota == address(0)) revert ZeroAddress();
        if (_feeCollector == address(0)) revert ZeroAddress();
        nota = IERC20(_nota);
        aliasFee = _aliasFee;
        feeCollector = _feeCollector;
        maxMetadataBytes = FORMAT_MAX_METADATA_BYTES;

        _registerType(TYPE_ADDRESS,     "address");
        _registerType(TYPE_TRANSACTION, "transaction");
        _registerType(TYPE_CONTRACT,    "contract");
        _registerType(TYPE_IPFS,        "ipfs");
        _registerType(TYPE_NFT,         "nft");
        _registerType(TYPE_METADATA,    "metadata");
    }

    // -------------------------------------------------------------------------
    // Governance: Resource Type Registry
    // -------------------------------------------------------------------------
    /**
     * @notice Adds a new resource type to the registry. Restricted to authorized roles.
     * @param typeId The uint8 identifier for the new type.
     * @param name The type name used in the content layer. Must match `[a-z0-9-]{1,32}`.
     */
    function addResourceType(uint8 typeId, string calldata name) external restricted {
        require(!validResourceTypes[typeId], "Type already exists");
        // The by-name index stores typeId + 1 in a uint8.
        if (typeId == type(uint8).max) revert InvalidResourceTypeId(typeId);
        if (!_isTypeName(bytes(name))) revert InvalidResourceTypeName(name);
        if (resourceTypeIdByName[keccak256(bytes(name))] != 0) revert ResourceTypeNameTaken(name);
        _registerType(typeId, name);
    }

    /**
     * @notice Removes a resource type from the registry. Restricted to authorized roles.
     * @dev Existing records and resources of the type are not affected.
     * @param typeId The uint8 identifier of the type to remove.
     */
    function removeResourceType(uint8 typeId) external restricted {
        require(validResourceTypes[typeId], "Type does not exist");
        validResourceTypes[typeId] = false;
        delete resourceTypeIdByName[keccak256(bytes(resourceTypeNames[typeId]))];
        delete resourceTypeNames[typeId];
        resourceTypeCount--;
        emit ResourceTypeRemoved(typeId);
    }

    // -------------------------------------------------------------------------
    // Minting
    // -------------------------------------------------------------------------
    /**
     * @notice Creates a .nota file. Callable by any account: the record's owner is
     *         `nota_.issuer.account`, established by the signature, never `msg.sender`.
     * @dev Reverts with `ConformanceFailed(rule)` if a gate rule fails. `mintFee`, and
     *      `aliasFee` when the mint registers a new alias, are collected from `msg.sender`.
     * @param nota_ The content layer.
     * @param metadata The canonical metadata bytes, or empty.
     * @param signature The issuer's signature over `notaId`.
     * @return notaId The identity of the new file.
     */
    function mint(Nota calldata nota_, bytes calldata metadata, bytes calldata signature)
        external
        whenNotPaused
        returns (bytes32 notaId)
    {
        INotareumConformanceGate gate = conformanceGate;
        if (address(gate) == address(0)) revert ConformanceGateNotSet();

        bytes32 resourceId;
        ControlProof controlProof;
        (notaId, resourceId, controlProof) = gate.check(nota_, metadata, signature);

        uint256 aliasCharge = _record(notaId, resourceId, controlProof, nota_);

        emit NotaMinted(notaId, resourceId, nota_.issuer.account, ruleset, controlProof, nota_, metadata, signature);

        _collectFees(notaId, aliasCharge);
    }

    /**
     * @notice Revokes a file. Only the issuer may revoke, and only while the file is
     *         REGISTERED or VERIFIED.
     * @param notaId The file to revoke.
     */
    function revoke(bytes32 notaId) external whenNotPaused {
        NotaRecord storage record = _requireNota(notaId);
        if (record.issuer != msg.sender) revert NotIssuer(notaId, msg.sender);

        NotaStatus old = record.status;
        if (old != NotaStatus.REGISTERED && old != NotaStatus.VERIFIED) {
            revert InvalidStatusTransition(notaId, old, NotaStatus.REVOKED);
        }
        _setStatus(notaId, record, old, NotaStatus.REVOKED);
        _afterRevoke(notaId, record);
    }

    // -------------------------------------------------------------------------
    // Restricted Functions
    // -------------------------------------------------------------------------
    /**
     * @notice Moves a file through the lifecycle. Restricted to ROLE_OPERATOR
     *         (VerificationEngine and SlashingManager).
     * @dev Permitted transitions:
     *        REGISTERED -> PENDING                 verification requested
     *        PENDING    -> REGISTERED              quorum rejected
     *        REGISTERED, VERIFIED -> DISPUTED      content report opened
     *        DISPUTED   -> REGISTERED or VERIFIED  report rejected or dismissed; must be
     *                                              the status the file was disputed from
     *        DISPUTED   -> REVOKED                 report upheld
     *      PENDING -> VERIFIED carries a level and is made through `setVerified`.
     *      Succession and issuer revocation are made by `mint` and `revoke`.
     * @param notaId The file.
     * @param status The new status.
     */
    function setStatus(bytes32 notaId, NotaStatus status) external restricted whenNotPaused {
        NotaRecord storage record = _requireNota(notaId);
        NotaStatus old = record.status;

        if (old == NotaStatus.REGISTERED && status == NotaStatus.PENDING) {
            if (!_isVerifiable(notaId, record)) revert NotVerifiable(notaId);
        } else if (old == NotaStatus.PENDING && status == NotaStatus.REGISTERED) {
            // Nothing to check: only an open request can leave a file PENDING.
        } else if (
            (old == NotaStatus.REGISTERED || old == NotaStatus.VERIFIED) && status == NotaStatus.DISPUTED
        ) {
            if (old == NotaStatus.VERIFIED) _disputedFrom[notaId] = NotaStatus.VERIFIED;
        } else if (old == NotaStatus.DISPUTED && status == NotaStatus.REVOKED) {
            delete _disputedFrom[notaId];
        } else if (
            old == NotaStatus.DISPUTED && (status == NotaStatus.REGISTERED || status == NotaStatus.VERIFIED)
        ) {
            NotaStatus prior = _disputedFrom[notaId];
            if (prior == NotaStatus.SUPERSEDED && status == NotaStatus.VERIFIED) {
                // The issuer's successor was verified during the dispute.
                status = NotaStatus.SUPERSEDED;
            } else if (prior != status) {
                revert InvalidStatusTransition(notaId, old, status);
            }
            delete _disputedFrom[notaId];
        } else {
            revert InvalidStatusTransition(notaId, old, status);
        }

        _setStatus(notaId, record, old, status);
        if (status == NotaStatus.REVOKED) _afterRevoke(notaId, record);
    }

    /**
     * @notice Marks a PENDING file VERIFIED at `level` and makes it canonical for its
     *         resource. Restricted to ROLE_OPERATOR (VerificationEngine).
     * @dev If the issuer's earlier verified file still holds the canonical slot, it
     *      becomes SUPERSEDED. Reverts if a live file of another issuer holds the slot.
     * @param notaId The file.
     * @param level The level of the request that verified it.
     */
    function setVerified(bytes32 notaId, VerificationLevel level) external restricted whenNotPaused {
        NotaRecord storage record = _requireNota(notaId);
        if (record.status != NotaStatus.PENDING) {
            revert InvalidStatusTransition(notaId, record.status, NotaStatus.VERIFIED);
        }

        bytes32 resourceId = record.resourceId;
        ResourceInfo storage info = _resources[resourceId];
        bytes32 holder = info.canonical;
        if (holder != bytes32(0)) {
            NotaRecord storage held = _notas[holder];
            if (held.issuer == record.issuer) {
                if (held.status == NotaStatus.VERIFIED) {
                    _setStatus(holder, held, NotaStatus.VERIFIED, NotaStatus.SUPERSEDED);
                } else if (held.status == NotaStatus.DISPUTED) {
                    _disputedFrom[holder] = NotaStatus.SUPERSEDED;
                }
            } else if (!_isExpired(held)) {
                revert CanonicalSlotTaken(resourceId, holder);
            }
        }

        record.level = level;
        _setStatus(notaId, record, NotaStatus.PENDING, NotaStatus.VERIFIED);
        info.canonical = notaId;
        emit CanonicalChanged(resourceId, notaId);
    }

    /**
     * @notice Replaces the Conformance Gate. Restricted to ROLE_PROTOCOL_ADMIN, which
     *         governance holds behind a timelock. A new ruleset applies to later mints
     *         and never alters an existing record.
     * @param gate The new gate.
     */
    function setConformanceGate(address gate) external restricted {
        if (gate == address(0)) revert ZeroAddress();
        if (gate.code.length == 0) revert InvalidConformanceGate(gate);
        uint16 newRuleset = INotareumConformanceGate(gate).RULESET();
        if (newRuleset == 0) revert InvalidConformanceGate(gate);
        conformanceGate = INotareumConformanceGate(gate);
        ruleset = newRuleset;
        emit ConformanceGateUpdated(gate, newRuleset);
    }

    /**
     * @notice Updates the mint fee. Restricted to authorized roles.
     * @param newFee The new fee amount in NOTA, at most MAX_MINT_FEE.
     */
    function setMintFee(uint256 newFee) external restricted {
        if (newFee > MAX_MINT_FEE) revert MintFeeTooHigh(newFee, MAX_MINT_FEE);
        mintFee = newFee;
        emit MintFeeUpdated(newFee);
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
     * @notice Updates the largest metadata payload a mint may carry. Restricted to authorized roles.
     * @param newMax The new limit in bytes, at most FORMAT_MAX_METADATA_BYTES.
     */
    function setMaxMetadataBytes(uint32 newMax) external restricted {
        if (newMax > FORMAT_MAX_METADATA_BYTES) revert MaxMetadataBytesTooHigh(newMax, FORMAT_MAX_METADATA_BYTES);
        maxMetadataBytes = newMax;
        emit MaxMetadataBytesUpdated(newMax);
    }

    /**
     * @notice Adds a resource to, or removes it from, the denylist. Restricted to
     *         ROLE_PROTOCOL_ADMIN. The denylist blocks future mints; it does not alter
     *         existing records.
     */
    function setDenied(bytes32 resourceId, bool denied) external restricted {
        _setDenied(resourceId, denied);
    }

    /**
     * @notice Adds an issuer account to, or removes it from, the denylist. Restricted to
     *         ROLE_PROTOCOL_ADMIN.
     */
    function setIssuerDenied(address issuer, bool denied) external restricted {
        _setIssuerDenied(issuer, denied);
    }

    /**
     * @notice Adds a resource to the denylist. Restricted to ROLE_SLASHING_ARBITRATOR,
     *         which can add entries but not remove them.
     */
    function denyResource(bytes32 resourceId) external restricted {
        _setDenied(resourceId, true);
    }

    /**
     * @notice Adds an issuer account to the denylist. Restricted to ROLE_SLASHING_ARBITRATOR,
     *         which can add entries but not remove them.
     */
    function denyIssuer(address issuer) external restricted {
        _setIssuerDenied(issuer, true);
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
     * @notice Returns the record of a file. All fields are zero if `notaId` was never minted.
     */
    function getNota(bytes32 notaId) external view returns (NotaRecord memory) {
        return _notas[notaId];
    }

    /**
     * @notice Returns what the registry knows about a resource. `canonical` is the value
     *         of `canonicalOf(resourceId)`.
     */
    function getResource(bytes32 resourceId) external view returns (ResourceInfo memory info) {
        info = _resources[resourceId];
        info.canonical = canonicalOf(resourceId);
    }

    /**
     * @notice Returns the issuer's current file for a resource, or zero. A head has
     *         status REGISTERED, PENDING, VERIFIED or DISPUTED; it may have expired.
     */
    function headOf(bytes32 resourceId, address issuer) external view returns (bytes32 notaId) {
        return _heads[resourceId][issuer];
    }

    /**
     * @notice Returns the VERIFIED, unexpired file that speaks for a resource, or zero.
     */
    function canonicalOf(bytes32 resourceId) public view returns (bytes32 notaId) {
        notaId = _resources[resourceId].canonical;
        if (notaId != bytes32(0)) {
            NotaRecord storage record = _notas[notaId];
            if (record.status != NotaStatus.VERIFIED || _isExpired(record)) return bytes32(0);
        }
    }

    /**
     * @notice True while a file is REGISTERED, PENDING, VERIFIED or DISPUTED and has not expired.
     */
    function isLive(bytes32 notaId) external view returns (bool) {
        NotaRecord storage record = _notas[notaId];
        if (record.mintedAt == 0 || _isExpired(record)) return false;
        NotaStatus status = record.status;
        return status != NotaStatus.REVOKED && status != NotaStatus.SUPERSEDED;
    }

    /**
     * @notice True when a verification request may be opened for a file: it is REGISTERED,
     *         not expired, its issuer's head, and no other issuer holds the canonical slot.
     */
    function isVerifiable(bytes32 notaId) external view returns (bool) {
        return _isVerifiable(notaId, _notas[notaId]);
    }

    /**
     * @notice True when a live file of another issuer holds the canonical slot of the
     *         file's resource, so that the file cannot become VERIFIED.
     */
    function canonicalHeldByOther(bytes32 notaId) external view returns (bool) {
        NotaRecord storage record = _notas[notaId];
        return _canonicalHeldByOther(record.resourceId, record.issuer);
    }

    /**
     * @notice Returns the file an alias currently points to: the head of the claim it is bound to.
     */
    function resolveAlias(string calldata alias_) external view returns (bytes32 notaId) {
        AliasBinding storage binding = _aliases[keccak256(bytes(alias_))];
        return _heads[binding.resourceId][binding.owner];
    }

    /**
     * @notice Returns the claim an alias is bound to. `owner` is zero if the alias is unbound.
     */
    function aliasInfo(string calldata alias_) external view returns (bytes32 resourceId, address owner) {
        AliasBinding storage binding = _aliases[keccak256(bytes(alias_))];
        return (binding.resourceId, binding.owner);
    }

    /**
     * @notice Computes the resource ID for a given type, chainId, and identifier.
     */
    function computeResourceId(uint8 resourceType, uint256 chainId, bytes calldata identifier)
        external
        pure
        returns (bytes32 resourceId)
    {
        return NotaHash.resourceId(resourceType, chainId, identifier);
    }

    /**
     * @notice Computes the `notaId` of a content layer under this registry's EIP-712 domain.
     */
    function hashNota(Nota calldata nota_) external view returns (bytes32 notaId) {
        return NotaHash.notaId(nota_, address(this));
    }

    /**
     * @notice EIP-712 `hashStruct` of a content layer, independent of any domain.
     */
    function hashNotaStruct(Nota calldata nota_) external pure returns (bytes32) {
        return NotaHash.structHash(nota_);
    }

    /// @notice EIP-712 type hash of `Nota`.
    function NOTA_TYPEHASH() external pure returns (bytes32) {
        return NotaHash.NOTA_TYPEHASH;
    }

    /// @notice EIP-712 domain separator: name "Notareum", version "1.1", this chain, this contract.
    function domainSeparator() external view returns (bytes32) {
        return NotaHash.domainSeparator(address(this));
    }

    /// @inheritdoc INotareumGateRegistry
    function mintStateRule(
        bytes32 notaId,
        bytes32 resourceId,
        address issuer,
        bytes32 supersedes,
        string calldata alias_
    ) external view override returns (uint8 rule) {
        return _mintStateRule(notaId, resourceId, issuer, supersedes, alias_);
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: minting
    // -------------------------------------------------------------------------
    /// @dev Checks what the gate returned against the registry's own derivation and its
    ///      own state rules, then writes the file. Returns the alias fee owed, if any.
    function _record(bytes32 notaId, bytes32 resourceId, ControlProof controlProof, Nota calldata nota_)
        private
        returns (uint256 aliasCharge)
    {
        // The registry derives its own keys and holds the gate to them.
        address issuer = nota_.issuer.account;
        if (issuer == address(0)) revert ZeroAddress();
        uint8 typeId = _typeIdOf(nota_.type_);
        if (
            notaId != NotaHash.notaId(nota_, address(this)) ||
            resourceId != NotaHash.resourceId(typeId, nota_.chain.chainId, bytes(nota_.resource.identifier))
        ) revert ConformanceGateMismatch();

        // Rules that protect registry state are enforced here whatever the gate did.
        uint8 rule = _mintStateRule(notaId, resourceId, issuer, nota_.supersedes, nota_.resource.alias_);
        if (rule != 0) revert ConformanceFailed(rule);

        _writeResource(resourceId, typeId, nota_);
        _writeRecord(notaId, resourceId, controlProof, nota_);
        _advanceHead(notaId, resourceId, issuer);
        return _bindAlias(resourceId, issuer, nota_.resource.alias_);
    }

    /// @dev Gate rules G10 to G13 as far as they concern stored state. Returns the first
    ///      rule that fails, or 0.
    function _mintStateRule(
        bytes32 notaId,
        bytes32 resourceId,
        address issuer,
        bytes32 supersedes,
        string calldata alias_
    ) private view returns (uint8) {
        // G10: no record exists for this notaId.
        if (_notas[notaId].mintedAt != 0) return 10;

        // G11: the issuer's live file for this resource, if any, is named by `supersedes`,
        // and is not in the middle of a verification request or a dispute.
        bytes32 head = _heads[resourceId][issuer];
        if (supersedes != head) return 11;
        if (head != bytes32(0)) {
            NotaStatus status = _notas[head].status;
            if (status != NotaStatus.REGISTERED && status != NotaStatus.VERIFIED) return 11;
        }

        // G12: neither the resource nor the issuer is on the denylist.
        if (isDenied[resourceId] || isIssuerDenied[issuer]) return 12;

        // G13: the alias is unbound and the claim has none yet, or it is this claim's alias.
        if (bytes(alias_).length != 0) {
            bytes32 aliasKey = keccak256(bytes(alias_));
            AliasBinding storage binding = _aliases[aliasKey];
            if (binding.owner == address(0)) {
                if (_claimAlias[resourceId][issuer] != bytes32(0)) return 13;
            } else if (binding.resourceId != resourceId || binding.owner != issuer) {
                return 13;
            }
        }
        return 0;
    }

    /// @dev Written the first time any file is minted for a resource.
    function _writeResource(bytes32 resourceId, uint8 typeId, Nota calldata nota_) private {
        ResourceInfo storage info = _resources[resourceId];
        if (info.identifier.length == 0) {
            if (typeId != 0) info.resourceType = typeId;
            info.chainId = nota_.chain.chainId;
            info.identifier = bytes(nota_.resource.identifier);
        }
    }

    function _writeRecord(bytes32 notaId, bytes32 resourceId, ControlProof controlProof, Nota calldata nota_)
        private
    {
        NotaRecord storage record = _notas[notaId];
        record.resourceId = resourceId;
        record.issuer = nota_.issuer.account;
        if (nota_.metadataHash != bytes32(0)) record.metadataHash = nota_.metadataHash;
        if (nota_.supersedes != bytes32(0)) record.supersedes = nota_.supersedes;
        // status is REGISTERED and level is BASIC: both are the zero value.
        record.controlProof = controlProof;
        record.ruleset = ruleset;
        record.mintedAt = uint64(block.timestamp);
        record.expiresAt = nota_.expiresAt;
        record.updatedAt = uint64(block.timestamp);
    }

    /// @dev Makes `notaId` the issuer's head and links the predecessor to it. A REGISTERED
    ///      predecessor is superseded at once; a VERIFIED one stays verified and canonical
    ///      until the successor is itself verified.
    function _advanceHead(bytes32 notaId, bytes32 resourceId, address issuer) private {
        bytes32 previous = _heads[resourceId][issuer];
        if (previous != bytes32(0)) {
            NotaRecord storage predecessor = _notas[previous];
            predecessor.supersededBy = notaId;
            if (predecessor.status == NotaStatus.REGISTERED) {
                _setStatus(previous, predecessor, NotaStatus.REGISTERED, NotaStatus.SUPERSEDED);
            } else {
                predecessor.updatedAt = uint64(block.timestamp);
            }
        }
        _heads[resourceId][issuer] = notaId;
    }

    /// @dev Binds a new alias to the claim. Returns the fee owed for it, zero if the alias
    ///      is empty or already belongs to this claim.
    function _bindAlias(bytes32 resourceId, address issuer, string calldata alias_) private returns (uint256) {
        if (bytes(alias_).length == 0) return 0;
        bytes32 aliasKey = keccak256(bytes(alias_));
        AliasBinding storage binding = _aliases[aliasKey];
        if (binding.owner != address(0)) return 0;

        binding.resourceId = resourceId;
        binding.owner = issuer;
        _claimAlias[resourceId][issuer] = aliasKey;
        emit AliasRegistered(resourceId, issuer, alias_);
        return aliasFee;
    }

    function _collectFees(bytes32 notaId, uint256 aliasCharge) private {
        uint256 mintCharge = mintFee;
        uint256 total = mintCharge + aliasCharge;
        if (total != 0) {
            nota.safeTransferFrom(msg.sender, feeCollector, total);
            emit MintFeesCollected(notaId, msg.sender, mintCharge, aliasCharge);
        }
    }

    function _typeIdOf(string calldata name) private view returns (uint8) {
        uint8 typeIdPlusOne = resourceTypeIdByName[keccak256(bytes(name))];
        if (typeIdPlusOne == 0) revert UnknownResourceType(name);
        unchecked {
            return typeIdPlusOne - 1;
        }
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: lifecycle
    // -------------------------------------------------------------------------
    function _requireNota(bytes32 notaId) private view returns (NotaRecord storage record) {
        record = _notas[notaId];
        if (record.mintedAt == 0) revert NotaNotFound(notaId);
    }

    function _setStatus(bytes32 notaId, NotaRecord storage record, NotaStatus old, NotaStatus status) private {
        record.status = status;
        record.updatedAt = uint64(block.timestamp);
        emit StatusChanged(notaId, old, status);
    }

    /// @dev Clears the pointers a revoked file held. If it was the issuer's head and the
    ///      issuer's earlier verified file still holds the canonical slot, that file is
    ///      the head again and no longer has a pending successor.
    function _afterRevoke(bytes32 notaId, NotaRecord storage record) private {
        bytes32 resourceId = record.resourceId;
        address issuer = record.issuer;
        ResourceInfo storage info = _resources[resourceId];

        bytes32 holder = info.canonical;
        if (holder == notaId) {
            info.canonical = bytes32(0);
            holder = bytes32(0);
            emit CanonicalChanged(resourceId, bytes32(0));
        }

        if (_heads[resourceId][issuer] == notaId) {
            if (holder != bytes32(0) && _notas[holder].issuer == issuer) {
                _heads[resourceId][issuer] = holder;
                _notas[holder].supersededBy = bytes32(0);
            } else {
                delete _heads[resourceId][issuer];
            }
        }

        emit NotaRevoked(notaId, issuer);
    }

    function _isExpired(NotaRecord storage record) private view returns (bool) {
        uint64 expiresAt = record.expiresAt;
        return expiresAt != 0 && block.timestamp > expiresAt;
    }

    function _isVerifiable(bytes32 notaId, NotaRecord storage record) private view returns (bool) {
        if (record.mintedAt == 0 || record.status != NotaStatus.REGISTERED || _isExpired(record)) return false;
        if (_heads[record.resourceId][record.issuer] != notaId) return false;
        return !_canonicalHeldByOther(record.resourceId, record.issuer);
    }

    /// @dev The slot stays reserved while its holder is in dispute, and is released when
    ///      the holder expires or is revoked.
    function _canonicalHeldByOther(bytes32 resourceId, address issuer) private view returns (bool) {
        bytes32 holder = _resources[resourceId].canonical;
        if (holder == bytes32(0)) return false;
        NotaRecord storage held = _notas[holder];
        return held.issuer != issuer && !_isExpired(held);
    }

    // -------------------------------------------------------------------------
    // Internal Helpers: configuration
    // -------------------------------------------------------------------------
    function _setDenied(bytes32 resourceId, bool denied) private {
        isDenied[resourceId] = denied;
        emit ResourceDenylistUpdated(resourceId, denied, msg.sender);
    }

    function _setIssuerDenied(address issuer, bool denied) private {
        isIssuerDenied[issuer] = denied;
        emit IssuerDenylistUpdated(issuer, denied, msg.sender);
    }

    /// @dev `[a-z0-9-]{1,32}`
    function _isTypeName(bytes calldata name) private pure returns (bool) {
        if (name.length == 0 || name.length > 32) return false;
        for (uint256 i = 0; i < name.length; i++) {
            bytes1 c = name[i];
            if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c == 0x2d)) return false;
        }
        return true;
    }

    function _registerType(uint8 typeId, string memory name) internal {
        validResourceTypes[typeId] = true;
        resourceTypeNames[typeId] = name;
        resourceTypeIdByName[keccak256(bytes(name))] = typeId + 1;
        resourceTypeCount++;
        emit ResourceTypeAdded(typeId, name);
    }

    /**
     * @dev Upgrades answer to the AccessManager, which assigns `upgradeToAndCall` to
     *      ROLE_UPGRADER. They stay available while the contract is paused.
     */
    function _authorizeUpgrade(address newImplementation) internal override restricted {}
}
