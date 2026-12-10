// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {
    Nota,
    Resource,
    ControlProof,
    ConformanceFailed,
    INotareumConformanceGate,
    INotareumGateRegistry,
    NotaHash
} from "./NotareumNotaTypes.sol";

/**
 * @title NotareumConformanceGate
 * @author Notareum Labs
 * @notice On-chain validator invoked by every mint (protocol/v1.1/10-conformance-gate).
 *         Accepts a content layer only if it is well-formed, inert, authentically
 *         signed by its issuer, and admissible under the registry's current state.
 * @dev Stateless. Bound to one registry, whose EIP-712 domain the `notaId` is computed
 *      under. The rules are evaluated in the order G1 to G8, G10 to G13, then G9, so
 *      that an unsigned preflight reports every other failure before the signature.
 *      Rules G10 to G13 are read from the registry, which also enforces them itself.
 * @custom:security-contact security@notareum.com
 */
contract NotareumConformanceGate is INotareumConformanceGate {
    // -------------------------------------------------------------------------
    // Ruleset parameters
    // -------------------------------------------------------------------------
    uint16 public constant override RULESET = 1;

    /// @notice A signed request can be minted for this long after `issuedAt`.
    uint256 public constant MINT_WINDOW = 24 hours;

    /// @notice `issuedAt` may be at most this far ahead of the block timestamp.
    uint256 public constant MAX_CLOCK_SKEW = 15 minutes;

    /// @notice Largest integer a JSON number carries exactly (2^53 - 1).
    uint256 public constant MAX_SAFE_INTEGER = 9_007_199_254_740_991;

    /// @notice Deepest nesting of objects and arrays allowed in metadata.
    uint256 public constant MAX_METADATA_DEPTH = 8;

    // Field limits in UTF-8 bytes (01-nota-format).
    uint256 private constant MAX_IDENTIFIER_BYTES = 256;
    uint256 private constant MAX_NAME_BYTES = 64;
    uint256 private constant MAX_ALIAS_BYTES = 68;
    uint256 private constant MAX_DESCRIPTION_BYTES = 512;
    uint256 private constant MAX_NATIVE_IDENTIFIER_BYTES = 128;

    // -------------------------------------------------------------------------
    // Character classes: bit `c` is set when byte value `c` belongs to the class
    // -------------------------------------------------------------------------
    uint256 private constant DIGITS = ((1 << 10) - 1) << 0x30; // 0-9
    uint256 private constant LOWER = ((1 << 26) - 1) << 0x61; // a-z
    uint256 private constant UPPER = ((1 << 26) - 1) << 0x41; // A-Z
    uint256 private constant LOWER_ALNUM = DIGITS | LOWER;
    uint256 private constant LABEL = LOWER_ALNUM | (1 << 0x2d); // a-z 0-9 -
    uint256 private constant PRINTABLE = ((1 << 94) - 1) << 0x21; // U+0021 to U+007E
    uint256 private constant HEX_LOWER = DIGITS | (((1 << 6) - 1) << 0x61); // 0-9 a-f
    uint256 private constant HEX_ANY = HEX_LOWER | (((1 << 6) - 1) << 0x41); // 0-9 a-f A-F
    uint256 private constant BASE32_LOWER = LOWER | (((1 << 6) - 1) << 0x32); // a-z 2-7
    // base58btc: alphanumeric without 0, O, I, l
    uint256 private constant BASE58 =
        (DIGITS | LOWER | UPPER) & ~uint256((1 << 0x30) | (1 << 0x4f) | (1 << 0x49) | (1 << 0x6c));
    uint256 private constant URI_SCHEME = LOWER_ALNUM | (1 << 0x2b) | (1 << 0x2d) | (1 << 0x2e); // a-z 0-9 + - .
    // Bytes at which a display-string pattern can start: space, ':' and '0'
    uint256 private constant DISPLAY_TRIGGERS = (1 << 0x20) | (1 << 0x3a) | (1 << 0x30);

    // Word-at-a-time constants: one byte value repeated 32 times. The scanners test whole
    // 32-byte windows with them. To ask whether a 7-bit byte lies in [a, b], add (0x80 - a)
    // and (0x7f - b) to it: it does when the first sum has its high bit set and the second
    // does not. Neither sum can carry into the next byte.
    uint256 private constant WORD_HIGH_BITS = 0x8080808080808080808080808080808080808080808080808080808080808080;
    uint256 private constant WORD_LOW_BITS = 0x7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f;
    uint256 private constant WORD_ONES = 0x0101010101010101010101010101010101010101010101010101010101010101;
    uint256 private constant WORD_0X20 = 0x2020202020202020202020202020202020202020202020202020202020202020; // spaces
    uint256 private constant WORD_0X41 = 0x4141414141414141414141414141414141414141414141414141414141414141; // 'A's
    uint256 private constant WORD_0X60 = 0x6060606060606060606060606060606060606060606060606060606060606060; // 0x80 - 0x20
    uint256 private constant WORD_0X5F = 0x5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f5f; // 0x7f - 0x20
    uint256 private constant WORD_0X5E = 0x5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e; // 0x80 - 0x22
    uint256 private constant WORD_0X5D = 0x5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d5d; // 0x7f - 0x22
    uint256 private constant WORD_0X50 = 0x5050505050505050505050505050505050505050505050505050505050505050; // 0x80 - 0x30
    uint256 private constant WORD_0X4F = 0x4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f; // 0x7f - 0x30
    uint256 private constant WORD_0X46 = 0x4646464646464646464646464646464646464646464646464646464646464646; // 0x80 - 0x3a
    uint256 private constant WORD_0X45 = 0x4545454545454545454545454545454545454545454545454545454545454545; // 0x7f - 0x3a
    uint256 private constant WORD_0X25 = 0x2525252525252525252525252525252525252525252525252525252525252525; // 0x80 - 0x5b
    uint256 private constant WORD_0X22 = 0x2222222222222222222222222222222222222222222222222222222222222222; // 0x7f - 0x5d
    uint256 private constant WORD_0X08 = 0x0808080808080808080808080808080808080808080808080808080808080808; // 0x80 - 0x78
    uint256 private constant WORD_0X07 = 0x0707070707070707070707070707070707070707070707070707070707070707; // 0x7f - 0x78
    uint256 private constant WORD_0X05 = 0x0505050505050505050505050505050505050505050505050505050505050505; // 0x80 - 0x7b
    uint256 private constant WORD_0X02 = 0x0202020202020202020202020202020202020202020202020202020202020202; // 0x7f - 0x7d

    // UTF-8 lead bytes, as bit (lead - 0xc0), whose whole block of code points passes T2 to
    // T6 and cannot be encoded overlong: 0xc3-0xcc, 0xce-0xd7, 0xd9-0xdf, and 0xe4-0xec.
    uint256 private constant TWO_BYTE_SAFE_LEADS = 0xfeffdff8;
    uint256 private constant THREE_BYTE_SAFE_LEADS = 0x1ff000000000;

    // -------------------------------------------------------------------------
    // Fixed strings, compared by hash
    // -------------------------------------------------------------------------
    bytes32 private constant K_VERSION = keccak256("1.1");
    bytes32 private constant K_MAINNET = keccak256("mainnet");
    bytes32 private constant K_TESTNET = keccak256("testnet");
    bytes32 private constant K_DEVNET = keccak256("devnet");
    bytes32 private constant K_EMPTY = keccak256("");
    bytes32 private constant K_INDIVIDUAL = keccak256("individual");
    bytes32 private constant K_ORGANIZATION = keccak256("organization");

    // Well-known type names. The identifier grammar is selected by name, as in the
    // specification's table; the numeric type ID is read from the registry.
    bytes32 private constant K_ADDRESS = keccak256("address");
    bytes32 private constant K_TRANSACTION = keccak256("transaction");
    bytes32 private constant K_CONTRACT = keccak256("contract");
    bytes32 private constant K_IPFS = keccak256("ipfs");
    bytes32 private constant K_NFT = keccak256("nft");
    bytes32 private constant K_METADATA = keccak256("metadata");

    // -------------------------------------------------------------------------
    // Storage
    // -------------------------------------------------------------------------
    /// @notice The registry this gate validates mints for.
    INotareumGateRegistry public immutable registry;

    error ZeroAddress();

    /**
     * @param registry_ The NotareumNotaRegistry whose mints this gate validates.
     */
    constructor(address registry_) {
        if (registry_ == address(0)) revert ZeroAddress();
        registry = INotareumGateRegistry(registry_);
    }

    // -------------------------------------------------------------------------
    // Gate
    // -------------------------------------------------------------------------
    /**
     * @notice Validates a mint request against rules G1 through G13.
     * @dev G13 covers alias availability only. Fees are collected by the registry from
     *      the account that submits the mint, which this view cannot observe.
     * @param nota The content layer.
     * @param metadata The canonical metadata bytes, or empty.
     * @param signature The issuer's signature over `notaId`.
     * @return notaId EIP-712 digest of the content under the registry's domain.
     * @return resourceId Identifier of the resource the content describes.
     * @return controlProof Whether the gate established that the issuer controls the resource.
     */
    function check(Nota calldata nota, bytes calldata metadata, bytes calldata signature)
        external
        view
        override
        returns (bytes32 notaId, bytes32 resourceId, ControlProof controlProof)
    {
        // G1 to G8
        (uint8 typeId, bool identifierIsIssuer) = _checkContent(nota, metadata);

        notaId = NotaHash.notaId(nota, address(registry));
        resourceId = NotaHash.resourceId(typeId, nota.chain.chainId, bytes(nota.resource.identifier));

        // G10 to G13
        _checkState(nota, notaId, resourceId);

        // G9
        bool signedAsEoa = _checkSignature(notaId, nota.issuer.account, signature);

        // An externally owned account's key is the same on every EVM chain. A contract
        // account's ERC-1271 answer proves control only on the chain it was asked on.
        if (identifierIsIssuer && (signedAsEoa || nota.chain.chainId == block.chainid)) {
            controlProof = ControlProof.SELF;
        }
    }

    /**
     * @notice Applies the Content Safety Rules to a byte string.
     * @param text The bytes to scan.
     * @return rule 0 if `text` satisfies T1 through T6, otherwise the number (1 to 6)
     *         of the rule violated by the first offending code point.
     */
    function textRule(bytes calldata text) external pure returns (uint8 rule) {
        return uint8(_textRule(text));
    }

    /**
     * @notice Applies the Display String Rules (G6) to a byte string.
     */
    function isDisplayString(bytes calldata text) external pure returns (bool) {
        return _isDisplayString(text);
    }

    /**
     * @notice Applies the metadata structural scan (G7) to a byte string.
     */
    function isStructuredObject(bytes calldata metadata) external pure returns (bool) {
        return _isStructuredObject(metadata);
    }

    /// @dev Rules G1 to G8: everything that can be decided from the content and the clock.
    function _checkContent(Nota calldata nota, bytes calldata metadata)
        private
        view
        returns (uint8 typeId, bool identifierIsIssuer)
    {
        bytes32 typeKey = keccak256(bytes(nota.type_));

        typeId = _checkEnvelope(nota, typeKey); // G1
        _checkLimits(nota, metadata.length); // G2
        _checkTextSafety(nota.resource, bytes(nota.issuer.name), metadata); // G3
        identifierIsIssuer = _checkIdentifier(nota, typeKey); // G4
        if (!_isAlias(bytes(nota.resource.alias_))) revert ConformanceFailed(5); // G5
        _checkDisplayStrings(nota); // G6
        _checkMetadata(metadata, nota.metadataHash); // G7
        _checkTimeWindow(nota.issuedAt, nota.expiresAt); // G8
    }

    /// @dev Rules G10 to G13, as reported by the registry.
    function _checkState(Nota calldata nota, bytes32 notaId, bytes32 resourceId) private view {
        uint8 rule = registry.mintStateRule(
            notaId,
            resourceId,
            nota.issuer.account,
            nota.supersedes,
            nota.resource.alias_
        );
        if (rule != 0) revert ConformanceFailed(rule);
    }

    // -------------------------------------------------------------------------
    // G1 -- Envelope
    // -------------------------------------------------------------------------
    function _checkEnvelope(Nota calldata nota, bytes32 typeKey) private view returns (uint8 typeId) {
        if (keccak256(bytes(nota.version)) != K_VERSION) revert ConformanceFailed(1);

        uint8 typeIdPlusOne = registry.resourceTypeIdByName(typeKey);
        if (typeIdPlusOne == 0) revert ConformanceFailed(1);
        unchecked {
            typeId = typeIdPlusOne - 1;
        }

        bytes calldata chainName = bytes(nota.chain.name);
        if (chainName.length == 0 || chainName.length > 32 || !_allIn(chainName, 0, chainName.length, LABEL)) {
            revert ConformanceFailed(1);
        }

        bytes32 network = keccak256(bytes(nota.chain.network));
        if (network != K_MAINNET && network != K_TESTNET && network != K_DEVNET) {
            revert ConformanceFailed(1);
        }

        bytes32 entityType = keccak256(bytes(nota.issuer.entityType));
        if (entityType != K_EMPTY && entityType != K_INDIVIDUAL && entityType != K_ORGANIZATION) {
            revert ConformanceFailed(1);
        }
    }

    // -------------------------------------------------------------------------
    // G2 -- Field limits
    // -------------------------------------------------------------------------
    /// @dev `version`, `type`, `chain.name`, `chain.network` and `issuer.entityType` are
    ///      bounded by G1, which admits only fixed or registered values for them.
    function _checkLimits(Nota calldata nota, uint256 metadataLength) private view {
        if (
            bytes(nota.resource.identifier).length > MAX_IDENTIFIER_BYTES ||
            bytes(nota.resource.name).length > MAX_NAME_BYTES ||
            bytes(nota.resource.alias_).length > MAX_ALIAS_BYTES ||
            bytes(nota.resource.description).length > MAX_DESCRIPTION_BYTES ||
            bytes(nota.issuer.name).length > MAX_NAME_BYTES ||
            nota.chain.chainId > MAX_SAFE_INTEGER ||
            metadataLength > registry.maxMetadataBytes()
        ) revert ConformanceFailed(2);
    }

    // -------------------------------------------------------------------------
    // G3 -- Text safety
    // -------------------------------------------------------------------------
    /// @dev The strings G1 has already pinned to fixed ASCII values are not rescanned.
    function _checkTextSafety(Resource calldata resource, bytes calldata issuerName, bytes calldata metadata)
        private
        pure
    {
        if (
            _textRule(bytes(resource.identifier)) != 0 ||
            _textRule(bytes(resource.name)) != 0 ||
            _textRule(bytes(resource.alias_)) != 0 ||
            _textRule(bytes(resource.description)) != 0 ||
            _textRule(issuerName) != 0 ||
            _textRule(metadata) != 0
        ) revert ConformanceFailed(3);
    }

    /**
     * @dev Decodes `data` as UTF-8 and returns the first Content Safety Rule it breaks:
     *      1 for malformed UTF-8 (T1), otherwise 2 to 6 for a refused code point, or 0.
     *      Written in assembly because the scan runs over every byte of every mint. Windows
     *      of 32 bytes that hold only printable ASCII are accepted whole; a window that
     *      holds anything else is decoded one code point at a time.
     */
    function _textRule(bytes calldata data) private pure returns (uint256 rule) {
        assembly ("memory-safe") {
            // Content Safety Rule (2 to 6) that refuses scalar value `cp` >= U+0080, or 0.
            function codePointRule(cp) -> r {
                if lt(cp, 0x2000) {
                    if lt(cp, 0x034f) {
                        if gt(cp, 0xad) { leave }
                        if lt(cp, 0xa0) { r := 2 leave } // U+0080 to U+009F
                        if eq(cp, 0xa0) { r := 5 leave }
                        if eq(cp, 0xad) { r := 4 }
                        leave
                    }
                    if eq(cp, 0x034f) { r := 4 leave }
                    if eq(cp, 0x061c) { r := 3 leave }
                    if eq(cp, 0x1680) { r := 5 leave }
                    if eq(cp, 0x180e) { r := 4 }
                    leave
                }
                if lt(cp, 0xe000) {
                    if gt(cp, 0x3000) { leave }
                    if eq(cp, 0x3000) { r := 5 leave }
                    if gt(cp, 0x2069) { leave }
                    if lt(cp, 0x200b) { r := 5 leave } // U+2000 to U+200A
                    if lt(cp, 0x200e) { r := 4 leave } // U+200B to U+200D
                    if lt(cp, 0x2010) { r := 3 leave } // U+200E, U+200F
                    if lt(cp, 0x2028) { leave }
                    if lt(cp, 0x202a) { r := 4 leave } // U+2028, U+2029
                    if lt(cp, 0x202f) { r := 3 leave } // U+202A to U+202E
                    if eq(cp, 0x202f) { r := 5 leave }
                    if lt(cp, 0x205f) { leave }
                    if eq(cp, 0x205f) { r := 5 leave }
                    if lt(cp, 0x2065) { r := 4 leave } // U+2060 to U+2064
                    if gt(cp, 0x2065) { r := 3 } // U+2066 to U+2069
                    leave
                }
                if lt(cp, 0x10000) {
                    if lt(cp, 0xf900) { r := 6 leave } // private use area, U+E000 to U+F8FF
                    if and(gt(cp, 0xfdcf), lt(cp, 0xfdf0)) { r := 6 leave } // U+FDD0 to U+FDEF
                    if eq(cp, 0xfeff) { r := 4 leave }
                    if and(gt(cp, 0xfff8), lt(cp, 0xfffc)) { r := 4 leave } // U+FFF9 to U+FFFB
                    if gt(cp, 0xfffd) { r := 6 } // U+FFFE, U+FFFF
                    leave
                }
                if eq(and(cp, 0xfffe), 0xfffe) { r := 6 leave } // last two code points of every plane
                if and(gt(cp, 0xdffff), lt(cp, 0xe0080)) { r := 4 leave } // tags, U+E0000 to U+E007F
                if gt(cp, 0xeffff) { r := 6 } // planes 15 and 16
            }

            let p := data.offset
            let end := add(p, data.length)
            let bytewiseUntil := 0

            for {} lt(p, end) {} {
                let w := calldataload(p)

                if iszero(lt(p, bytewiseUntil)) {
                    let window := w
                    let left := sub(end, p)
                    if lt(left, 32) {
                        // The window runs past the end: the bytes beyond it are read as spaces.
                        let keep := not(shr(shl(3, left), not(0)))
                        window := or(and(window, keep), and(WORD_0X20, not(keep)))
                    }
                    // Every byte is below 0x80, at or above 0x20, and not 0x7f. The two
                    // additions cannot carry between bytes when the first test passes.
                    if iszero(
                        or(
                            and(window, WORD_HIGH_BITS),
                            or(
                                xor(and(add(window, WORD_0X60), WORD_HIGH_BITS), WORD_HIGH_BITS),
                                and(add(window, WORD_ONES), WORD_HIGH_BITS)
                            )
                        )
                    ) {
                        p := add(p, 32)
                        continue
                    }
                    bytewiseUntil := add(p, 32)
                }

                let lead := byte(0, w)
                if lt(lead, 0x80) {
                    if or(lt(lead, 0x20), eq(lead, 0x7f)) {
                        rule := 2
                        break
                    }
                    p := add(p, 1)
                    continue
                }

                // Most text outside ASCII lies in blocks where no code point is refused and no
                // encoding can be overlong or a surrogate. There only the continuation bytes
                // need checking. Bit (lead - 0xc0) of each mask marks such a lead byte:
                //   two bytes, lead 0xc3-0xcc, 0xce-0xd7, 0xd9-0xdf:
                //     U+00C0 to U+033F, U+0380 to U+05FF, U+0640 to U+07FF
                //   three bytes, lead 0xe4-0xec: U+4000 to U+CFFF
                // A lead below 0xc0 shifts both masks to zero and falls through.
                {
                    let index := sub(lead, 0xc0)
                    if and(shr(index, TWO_BYTE_SAFE_LEADS), 1) {
                        if or(lt(sub(end, p), 2), xor(and(byte(1, w), 0xc0), 0x80)) {
                            rule := 1
                            break
                        }
                        p := add(p, 2)
                        continue
                    }
                    if and(shr(index, THREE_BYTE_SAFE_LEADS), 1) {
                        if or(lt(sub(end, p), 3), xor(and(shr(232, w), 0xc0c0), 0x8080)) {
                            rule := 1
                            break
                        }
                        p := add(p, 3)
                        continue
                    }
                }

                // 0x80 to 0xbf is a continuation byte with no lead; 0xc0 and 0xc1 can only
                // begin an overlong encoding; 0xf5 and above encode beyond U+10FFFF.
                if or(lt(lead, 0xc2), gt(lead, 0xf4)) {
                    rule := 1
                    break
                }
                let size := add(2, add(gt(lead, 0xdf), gt(lead, 0xef)))
                if lt(sub(end, p), size) {
                    rule := 1
                    break
                }

                let c1 := byte(1, w)
                let cp := or(shl(6, and(lead, shr(size, 0x7f))), and(c1, 0x3f))
                let malformed := xor(and(c1, 0xc0), 0x80)
                if gt(size, 2) {
                    let c2 := byte(2, w)
                    cp := or(shl(6, cp), and(c2, 0x3f))
                    malformed := or(malformed, xor(and(c2, 0xc0), 0x80))
                    switch size
                    case 3 {
                        // overlong, or a surrogate
                        malformed := or(malformed, or(lt(cp, 0x800), and(gt(cp, 0xd7ff), lt(cp, 0xe000))))
                    }
                    default {
                        let c3 := byte(3, w)
                        cp := or(shl(6, cp), and(c3, 0x3f))
                        malformed := or(malformed, xor(and(c3, 0xc0), 0x80))
                        // overlong, or beyond U+10FFFF
                        malformed := or(malformed, or(lt(cp, 0x10000), gt(cp, 0x10ffff)))
                    }
                }
                if malformed {
                    rule := 1
                    break
                }

                rule := codePointRule(cp)
                if rule { break }
                p := add(p, size)
            }
        }
    }

    // -------------------------------------------------------------------------
    // G4 -- Identifier grammar
    // -------------------------------------------------------------------------
    /// @return identifierIsIssuer True when the file is an `address` on an EVM chain whose
    ///         identifier is `issuer.account` itself.
    function _checkIdentifier(Nota calldata nota, bytes32 typeKey) private pure returns (bool identifierIsIssuer) {
        bytes calldata id = bytes(nota.resource.identifier);
        uint256 len = id.length;
        bool ok;

        if (typeKey == K_IPFS) {
            ok = _isCid(id);
        } else if (typeKey == K_METADATA) {
            ok = _isUri(id);
        } else if (
            typeKey == K_ADDRESS || typeKey == K_CONTRACT || typeKey == K_TRANSACTION || typeKey == K_NFT
        ) {
            if (nota.chain.chainId == 0) {
                // No EIP-155 chain ID: only the character set is checked on-chain.
                ok = len != 0 && len <= MAX_NATIVE_IDENTIFIER_BYTES && _allIn(id, 0, len, PRINTABLE);
            } else if (typeKey == K_TRANSACTION) {
                ok = len == 66 && _byte(id, 0) == 0x30 && _byte(id, 1) == 0x78 && _allIn(id, 2, 66, HEX_LOWER);
            } else {
                address account;
                (ok, account) = _parseEip55(id);
                if (ok) {
                    if (typeKey == K_NFT) {
                        ok = _isTokenIdSuffix(id);
                    } else {
                        ok = len == 42;
                        identifierIsIssuer = ok && typeKey == K_ADDRESS && account == nota.issuer.account;
                    }
                }
            }
        } else {
            // Governance-added type with no grammar in this ruleset.
            ok = len != 0 && _allIn(id, 0, len, PRINTABLE);
        }

        if (!ok) revert ConformanceFailed(4);
    }

    /// @dev Parses `0x` and 40 hex digits at the start of `s` and validates the EIP-55 checksum:
    ///      a letter is uppercase exactly when the matching nibble of the keccak256 hash of
    ///      the lowercase hex string is 8 or more.
    function _parseEip55(bytes calldata s) private pure returns (bool ok, address account) {
        if (s.length < 42) return (false, address(0));
        assembly ("memory-safe") {
            if eq(shr(240, calldataload(s.offset)), 0x3078) {
                let base := add(s.offset, 2)
                let value := 0
                let letters := 0 // high bit of nibble i is set when hex digit i is a letter
                let uppers := 0 // ... and when it is an uppercase letter
                ok := 1
                for { let i := 0 } lt(i, 40) { i := add(i, 1) } {
                    let c := byte(0, calldataload(add(base, i)))
                    let nibble := sub(c, 0x30)
                    if gt(nibble, 9) {
                        let folded := or(c, 0x20)
                        nibble := sub(folded, 0x57)
                        if or(lt(nibble, 10), gt(nibble, 15)) {
                            ok := 0
                            break
                        }
                        let bit := shl(sub(255, shl(2, i)), 1)
                        letters := or(letters, bit)
                        if iszero(and(c, 0x20)) { uppers := or(uppers, bit) }
                        c := folded
                    }
                    mstore8(i, c) // scratch space holds the lowercase hex string
                    value := or(shl(4, value), nibble)
                }
                if ok {
                    ok := eq(and(keccak256(0, 40), letters), uppers)
                    account := value
                }
            }
        }
        if (!ok) account = address(0);
    }

    /// @dev `/` and a decimal token ID with no leading zeros that fits in a uint256, from offset 42.
    function _isTokenIdSuffix(bytes calldata s) private pure returns (bool) {
        uint256 len = s.length;
        if (len < 44 || _byte(s, 42) != 0x2f) return false;
        if (len - 43 > 78) return false;
        if (_byte(s, 43) == 0x30) return len == 44;

        uint256 value;
        unchecked {
            for (uint256 i = 43; i < len; ++i) {
                uint256 digit = _byte(s, i) - 0x30; // wraps to a large value below '0'
                if (digit > 9) return false;
                if (value > (type(uint256).max - digit) / 10) return false;
                value = value * 10 + digit;
            }
        }
        return true;
    }

    /// @dev A bare CID: CIDv0 (`Qm` and 44 base58btc characters) or CIDv1 in lowercase base32.
    function _isCid(bytes calldata s) private pure returns (bool) {
        uint256 len = s.length;
        if (len < 2) return false;
        uint256 first = _byte(s, 0);
        if (first == 0x51) return len == 46 && _byte(s, 1) == 0x6d && _allIn(s, 2, 46, BASE58);
        if (first == 0x62) return _allIn(s, 1, len, BASE32_LOWER);
        return false;
    }

    /// @dev A scheme matching `[a-z][a-z0-9+.-]*`, a colon, and one or more printable ASCII characters.
    function _isUri(bytes calldata s) private pure returns (bool) {
        uint256 len = s.length;
        if (len == 0) return false;
        uint256 c = _byte(s, 0);
        if (c < 0x61 || c > 0x7a) return false;

        uint256 i = 1;
        unchecked {
            while (i < len) {
                c = _byte(s, i);
                if (c == 0x3a) break;
                if ((URI_SCHEME >> c) & 1 == 0) return false;
                ++i;
            }
            return i + 1 < len && _allIn(s, i + 1, len, PRINTABLE);
        }
    }

    // -------------------------------------------------------------------------
    // G5 -- Alias grammar
    // -------------------------------------------------------------------------
    /// @dev Empty, or `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.nota`.
    function _isAlias(bytes calldata s) private pure returns (bool) {
        uint256 len = s.length;
        if (len == 0) return true;
        if (len < 6 || len > MAX_ALIAS_BYTES) return false;
        unchecked {
            uint256 labelLen = len - 5;
            if (bytes5(s[labelLen:]) != bytes5(".nota")) return false;
            if ((LOWER_ALNUM >> _byte(s, 0)) & 1 == 0) return false;
            if ((LOWER_ALNUM >> _byte(s, labelLen - 1)) & 1 == 0) return false;
            return _allIn(s, 0, labelLen, LABEL);
        }
    }

    // -------------------------------------------------------------------------
    // G6 -- Display strings
    // -------------------------------------------------------------------------
    function _checkDisplayStrings(Nota calldata nota) private pure {
        if (
            !_isDisplayString(bytes(nota.resource.name)) ||
            !_isDisplayString(bytes(nota.resource.description)) ||
            !_isDisplayString(bytes(nota.issuer.name))
        ) revert ConformanceFailed(6);
    }

    /**
     * @dev No leading, trailing or doubled space; no `://`; no `0x` or `0X` followed by
     *      eight or more hex digits. The string is read in 32-byte windows that overlap by
     *      one byte. A window is examined byte by byte only if it holds a colon, two
     *      adjacent spaces, or a zero followed by `x`.
     */
    function _isDisplayString(bytes calldata s) private pure returns (bool ok) {
        uint256 triggers = DISPLAY_TRIGGERS;
        uint256 hexAny = HEX_ANY;
        assembly ("memory-safe") {
            ok := 1
            let p := s.offset
            let end := add(p, s.length)
            if lt(p, end) {
                if or(eq(byte(0, calldataload(p)), 0x20), eq(byte(0, calldataload(sub(end, 1))), 0x20)) {
                    ok := 0
                }
            }

            for {} and(ok, lt(p, end)) {} {
                let limit := add(p, 31)
                {
                    let u := calldataload(p)
                    let left := sub(end, p)
                    if lt(left, 32) {
                        // The window runs past the end: the bytes beyond it are read as 'A'.
                        let keep := not(shr(shl(3, left), not(0)))
                        u := or(and(u, keep), and(WORD_0X41, not(keep)))
                        limit := end
                    }
                    // Bytes are reduced to 7 bits so the additions cannot carry. A byte equals
                    // v when adding (0x80 - v) sets its high bit and adding (0x7f - v) does
                    // not. A non-ASCII byte may pass for one of these; that only sends its
                    // window down the exact path below.
                    u := and(u, WORD_LOW_BITS)
                    let space := and(add(u, WORD_0X60), not(add(u, WORD_0X5F))) // 0x20
                    let zero := and(add(u, WORD_0X50), not(add(u, WORD_0X4F))) // 0x30
                    let found := and(add(u, WORD_0X46), not(add(u, WORD_0X45))) // 0x3a, anywhere
                    u := or(u, WORD_0X20)
                    let ex := and(add(u, WORD_0X08), not(add(u, WORD_0X07))) // 0x78 or 0x58
                    // ... or a space followed by a space, or a zero followed by an x
                    found := or(found, or(and(space, shl(8, space)), and(zero, shl(8, ex))))
                    if iszero(and(found, WORD_HIGH_BITS)) {
                        p := limit
                        continue
                    }
                }

                for {} lt(p, limit) { p := add(p, 1) } {
                    // `w` may run past `end`: every look-ahead below is bounded first.
                    let w := calldataload(p)
                    let c := byte(0, w)
                    if iszero(and(shr(c, triggers), 1)) { continue }
                    let left := sub(end, p)
                    switch c
                    case 0x20 {
                        // two consecutive spaces
                        if and(gt(left, 1), eq(byte(1, w), 0x20)) { ok := 0 }
                    }
                    case 0x3a {
                        // "://"
                        if and(gt(left, 2), eq(and(shr(232, w), 0xffff), 0x2f2f)) { ok := 0 }
                    }
                    default {
                        // '0', then 'x' or 'X', then eight hex digits
                        if and(gt(left, 9), eq(or(byte(1, w), 0x20), 0x78)) {
                            let allHex := 1
                            for { let k := 2 } lt(k, 10) { k := add(k, 1) } {
                                allHex := and(allHex, shr(byte(k, w), hexAny))
                            }
                            if allHex { ok := 0 }
                        }
                    }
                    if iszero(ok) { break }
                }
            }
        }
    }

    // -------------------------------------------------------------------------
    // G7 -- Metadata binding
    // -------------------------------------------------------------------------
    /// @dev Absent metadata has exactly one representation: no bytes and the zero hash.
    function _checkMetadata(bytes calldata metadata, bytes32 metadataHash) private pure {
        if (metadata.length == 0) {
            if (metadataHash != bytes32(0)) revert ConformanceFailed(7);
            return;
        }
        if (keccak256(metadata) != metadataHash || !_isStructuredObject(metadata)) revert ConformanceFailed(7);
    }

    /**
     * @dev The structural scan. One pass, no JSON parsing. Requires that the bytes open
     *      with `{` and that this object closes on the last byte; that braces and brackets
     *      outside strings pair up by kind and nest no deeper than MAX_METADATA_DEPTH; that
     *      every string is terminated; and that inside a string a backslash is followed
     *      only by `"` or `\`.
     *
     *      Only the six bytes `" \ { } [ ]` can change the scanner's state. Each 32-byte
     *      window is reduced to a mask of where those bytes are, and the scanner visits
     *      those positions in order. Everything between them is skipped.
     */
    function _isStructuredObject(bytes calldata m) private pure returns (bool ok) {
        uint256 maxDepth = MAX_METADATA_DEPTH;
        assembly ("memory-safe") {
            let p := m.offset
            let end := add(p, m.length)
            if and(
                gt(m.length, 1),
                and(eq(byte(0, calldataload(p)), 0x7b), eq(byte(0, calldataload(sub(end, 1))), 0x7d))
            ) {
                let depth := 0
                let kinds := 0 // one bit per open level, innermost lowest: 0 object, 1 array
                // 1: inside a string. 2: the last window ended on a backslash inside a string.
                // 4: the root object has closed. 8: the scan has failed.
                let state := 0

                for {} lt(p, end) { p := add(p, 32) } {
                    let w := calldataload(p)
                    let hits
                    {
                        let left := sub(end, p)
                        if lt(left, 32) {
                            // The window runs past the end: the bytes beyond it are read as spaces.
                            let keep := not(shr(shl(3, left), not(0)))
                            w := or(and(w, keep), and(WORD_0X20, not(keep)))
                        }
                        // Bytes are reduced to 7 bits so the additions cannot carry. A byte is
                        // in [a, b] when adding (0x80 - a) sets its high bit and adding
                        // (0x7f - b) does not. `not(w)` then drops the non-ASCII bytes, which
                        // leaves a set high bit exactly at each structural byte.
                        let u := and(w, WORD_LOW_BITS)
                        hits := and(add(u, WORD_0X5E), not(add(u, WORD_0X5D))) // 0x22
                        hits := or(hits, and(add(u, WORD_0X25), not(add(u, WORD_0X22)))) // 0x5b to 0x5d
                        hits := or(hits, and(add(u, WORD_0X05), not(add(u, WORD_0X02)))) // 0x7b to 0x7d
                        hits := and(and(hits, not(w)), WORD_HIGH_BITS)
                    }

                    if and(state, 2) {
                        // The first byte of this window is the character that was escaped.
                        let escaped := byte(0, w)
                        if iszero(or(eq(escaped, 0x22), eq(escaped, 0x5c))) {
                            state := 8
                            break
                        }
                        hits := and(hits, not(shl(255, 1)))
                        state := xor(state, 2)
                    }

                    for {} hits {} {
                        // Isolate the hit nearest the start of the window and read its byte.
                        let at := or(hits, shr(8, hits))
                        at := or(at, shr(16, at))
                        at := or(at, shr(32, at))
                        at := or(at, shr(64, at))
                        at := or(at, shr(128, at))
                        at := xor(at, shr(8, at))
                        hits := xor(hits, at)
                        let c := and(div(w, shr(7, at)), 0xff)

                        // Nothing structural may follow the end of the root object.
                        if and(state, 4) {
                            state := 8
                            break
                        }

                        if and(state, 1) {
                            if eq(c, 0x22) {
                                state := xor(state, 1)
                                continue
                            }
                            if eq(c, 0x5c) {
                                // A backslash escapes the next byte, which must be `"` or `\`
                                // and is not then visited as a structural byte.
                                at := shr(8, at)
                                switch at
                                case 0 {
                                    state := or(state, 2)
                                }
                                default {
                                    c := and(div(w, shr(7, at)), 0xff)
                                    if iszero(or(eq(c, 0x22), eq(c, 0x5c))) {
                                        state := 8
                                        break
                                    }
                                    hits := and(hits, not(at))
                                }
                            }
                            continue
                        }

                        if eq(c, 0x22) {
                            state := or(state, 1)
                            continue
                        }
                        if or(eq(c, 0x7b), eq(c, 0x5b)) {
                            if eq(depth, maxDepth) {
                                state := 8
                                break
                            }
                            kinds := or(shl(1, kinds), eq(c, 0x5b))
                            depth := add(depth, 1)
                            continue
                        }
                        // What remains is `}`, `]`, or a backslash outside a string. A closer
                        // needs an open level of its own kind.
                        if or(eq(c, 0x5c), or(iszero(depth), xor(and(kinds, 1), eq(c, 0x5d)))) {
                            state := 8
                            break
                        }
                        kinds := shr(1, kinds)
                        depth := sub(depth, 1)
                        if iszero(depth) { state := or(state, 4) }
                    }
                    if and(state, 8) { break }
                }
                // Closed, nothing left open, not inside a string or an escape.
                ok := eq(state, 4)
            }
        }
    }

    // -------------------------------------------------------------------------
    // G8 -- Time window
    // -------------------------------------------------------------------------
    /// @dev `expiresAt` is also held to the JSON integer range so that the content layer
    ///      can always be written as canonical JSON.
    function _checkTimeWindow(uint64 issuedAt, uint64 expiresAt) private view {
        if (
            uint256(issuedAt) + MINT_WINDOW < block.timestamp ||
            issuedAt > block.timestamp + MAX_CLOCK_SKEW ||
            (expiresAt != 0 && expiresAt <= block.timestamp) ||
            expiresAt > MAX_SAFE_INTEGER
        ) revert ConformanceFailed(8);
    }

    // -------------------------------------------------------------------------
    // G9 -- Signature
    // -------------------------------------------------------------------------
    /// @dev ECDSA (65 bytes, low `s`) for an account without code, ERC-1271 otherwise.
    /// @return signedAsEoa True when the signature was verified by ECDSA recovery.
    function _checkSignature(bytes32 notaId, address issuer, bytes calldata signature)
        private
        view
        returns (bool signedAsEoa)
    {
        if (issuer.code.length == 0) {
            (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecoverCalldata(notaId, signature);
            if (err != ECDSA.RecoverError.NoError || recovered != issuer) revert ConformanceFailed(9);
            return true;
        }
        if (!SignatureChecker.isValidERC1271SignatureNowCalldata(issuer, notaId, signature)) {
            revert ConformanceFailed(9);
        }
        return false;
    }

    // -------------------------------------------------------------------------
    // Byte access
    // -------------------------------------------------------------------------
    /// @dev True when every byte of `s[from:to]` is in the class `mask`. Requires `to <= s.length`.
    function _allIn(bytes calldata s, uint256 from, uint256 to, uint256 mask) private pure returns (bool ok) {
        assembly ("memory-safe") {
            ok := 1
            let end := add(s.offset, to)
            for { let p := add(s.offset, from) } lt(p, end) { p := add(p, 1) } {
                if iszero(and(shr(byte(0, calldataload(p)), mask), 1)) {
                    ok := 0
                    break
                }
            }
        }
    }

    /// @dev Byte `i` of `s`. The caller guarantees `i < s.length`.
    function _byte(bytes calldata s, uint256 i) private pure returns (uint256 b) {
        assembly ("memory-safe") {
            b := byte(0, calldataload(add(s.offset, i)))
        }
    }
}
