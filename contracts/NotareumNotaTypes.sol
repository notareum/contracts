// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/**
 * @title Notareum v1.1 shared types
 * @author Notareum Labs
 * @notice Types, interfaces, and EIP-712 hashing shared by NotareumNotaRegistry,
 *         NotareumConformanceGate, and NotareumVerificationEngine.
 * @dev Field names and order follow protocol/v1.1 (01-nota-format, 02-resource-registry,
 *      10-conformance-gate). `type_` and `alias_` carry a trailing underscore because
 *      `type` and `alias` are reserved words in Solidity; the EIP-712 type string uses
 *      the JSON member names `type` and `alias`.
 * @custom:security-contact security@notareum.com
 */

// -----------------------------------------------------------------------------
// Content layer
// -----------------------------------------------------------------------------
struct Chain {
    string name;
    uint256 chainId;
    string network;
}

struct Resource {
    string identifier;
    string name;
    string alias_;
    string description;
}

struct Issuer {
    address account;
    string name;
    string entityType;
}

struct Nota {
    string version;
    string type_;
    Chain chain;
    Resource resource;
    Issuer issuer;
    bytes32 metadataHash;
    bytes32 supersedes;
    uint64 issuedAt;
    uint64 expiresAt;
}

// -----------------------------------------------------------------------------
// Registry state
// -----------------------------------------------------------------------------
enum ControlProof { CLAIMED, SELF }

enum NotaStatus { REGISTERED, PENDING, VERIFIED, DISPUTED, REVOKED, SUPERSEDED }

enum VerificationLevel { BASIC, ENHANCED, INSTITUTIONAL }

struct NotaRecord {
    bytes32 resourceId;
    address issuer;
    bytes32 metadataHash;
    bytes32 supersedes;
    bytes32 supersededBy;
    NotaStatus status;
    VerificationLevel level;
    ControlProof controlProof;
    uint16 ruleset;
    uint64 mintedAt;
    uint64 expiresAt;
    uint64 updatedAt;
}

struct ResourceInfo {
    uint8 resourceType;
    uint256 chainId;
    bytes identifier;
    bytes32 canonical; // notaId of the VERIFIED file for this resource, or zero
}

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------
/// @notice Content was refused. `rule` is the gate rule number, 1 (G1) through 13 (G13).
error ConformanceFailed(uint8 rule);

// -----------------------------------------------------------------------------
// Interfaces
// -----------------------------------------------------------------------------
interface INotareumConformanceGate {
    /**
     * @notice Validates a mint request. Reverts with `ConformanceFailed(rule)` on the
     *         first rule that fails.
     */
    function check(Nota calldata nota, bytes calldata metadata, bytes calldata signature)
        external
        view
        returns (bytes32 notaId, bytes32 resourceId, ControlProof controlProof);

    /// @notice Version number of the rules this gate enforces.
    function RULESET() external view returns (uint16);
}

/// @notice The registry views a gate reads.
interface INotareumGateRegistry {
    /// @notice keccak256(type name) => typeId + 1, or 0 if the name is not registered.
    function resourceTypeIdByName(bytes32 nameHash) external view returns (uint8);

    /// @notice Largest metadata payload a mint may carry.
    function maxMetadataBytes() external view returns (uint32);

    /**
     * @notice Evaluates the gate rules that depend on registry state (G10 through G13).
     * @return rule 0 if all pass, otherwise the number of the first rule that fails.
     */
    function mintStateRule(
        bytes32 notaId,
        bytes32 resourceId,
        address issuer,
        bytes32 supersedes,
        string calldata alias_
    ) external view returns (uint8 rule);
}

// -----------------------------------------------------------------------------
// Hashing
// -----------------------------------------------------------------------------
/**
 * @notice EIP-712 hashing of the content layer and derivation of the two identifiers.
 *         The registry and the gate both use this library, so they cannot disagree
 *         on a `notaId` or a `resourceId`.
 */
library NotaHash {
    bytes32 internal constant NOTA_TYPEHASH = keccak256(
        "Nota(string version,string type,Chain chain,Resource resource,Issuer issuer,bytes32 metadataHash,bytes32 supersedes,uint64 issuedAt,uint64 expiresAt)"
        "Chain(string name,uint256 chainId,string network)"
        "Issuer(address account,string name,string entityType)"
        "Resource(string identifier,string name,string alias,string description)"
    );
    bytes32 internal constant CHAIN_TYPEHASH =
        keccak256("Chain(string name,uint256 chainId,string network)");
    bytes32 internal constant RESOURCE_TYPEHASH =
        keccak256("Resource(string identifier,string name,string alias,string description)");
    bytes32 internal constant ISSUER_TYPEHASH =
        keccak256("Issuer(address account,string name,string entityType)");

    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant DOMAIN_NAME_HASH = keccak256("Notareum");
    bytes32 internal constant DOMAIN_VERSION_HASH = keccak256("1.1");

    /// @notice EIP-712 domain separator of the registry at `registry` on the current chain.
    function domainSeparator(address registry) internal view returns (bytes32) {
        return keccak256(
            abi.encode(DOMAIN_TYPEHASH, DOMAIN_NAME_HASH, DOMAIN_VERSION_HASH, block.chainid, registry)
        );
    }

    /// @notice `hashStruct(Nota)` as defined by EIP-712.
    function structHash(Nota calldata nota) internal pure returns (bytes32) {
        bytes memory head = abi.encode(
            NOTA_TYPEHASH,
            keccak256(bytes(nota.version)),
            keccak256(bytes(nota.type_)),
            _hashChain(nota.chain),
            _hashResource(nota.resource),
            _hashIssuer(nota.issuer)
        );
        return keccak256(
            bytes.concat(
                head,
                abi.encode(nota.metadataHash, nota.supersedes, nota.issuedAt, nota.expiresAt)
            )
        );
    }

    /// @notice `notaId`: the EIP-712 digest of the content under the registry's domain.
    function notaId(Nota calldata nota, address registry) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1901", domainSeparator(registry), structHash(nota)));
    }

    /// @notice `resourceId = keccak256(abi.encodePacked(uint8 resourceType, uint256 chainId, bytes identifier))`.
    function resourceId(uint8 resourceType, uint256 chainId, bytes calldata identifier)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encodePacked(resourceType, chainId, identifier));
    }

    function _hashChain(Chain calldata chain) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                CHAIN_TYPEHASH,
                keccak256(bytes(chain.name)),
                chain.chainId,
                keccak256(bytes(chain.network))
            )
        );
    }

    function _hashResource(Resource calldata resource) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                RESOURCE_TYPEHASH,
                keccak256(bytes(resource.identifier)),
                keccak256(bytes(resource.name)),
                keccak256(bytes(resource.alias_)),
                keccak256(bytes(resource.description))
            )
        );
    }

    function _hashIssuer(Issuer calldata issuer) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                ISSUER_TYPEHASH,
                issuer.account,
                keccak256(bytes(issuer.name)),
                keccak256(bytes(issuer.entityType))
            )
        );
    }
}
