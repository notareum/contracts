// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {
    Nota,
    ControlProof,
    INotareumConformanceGate,
    INotareumGateRegistry,
    NotaHash
} from "../NotareumNotaTypes.sol";

/**
 * @title MockConformanceGate
 * @notice Test-only gate that admits everything. It derives the two identifiers the way
 *         the real gate does and checks nothing else, which lets tests exercise the rules
 *         the registry enforces on its own. It can also be told to return a wrong notaId.
 */
contract MockConformanceGate is INotareumConformanceGate {
    uint16 public immutable override RULESET;
    address public immutable registry;
    bool public corruptNotaId;

    constructor(address registry_, uint16 ruleset_) {
        registry = registry_;
        RULESET = ruleset_;
    }

    function setCorruptNotaId(bool corrupt) external {
        corruptNotaId = corrupt;
    }

    function check(Nota calldata nota, bytes calldata, bytes calldata)
        external
        view
        override
        returns (bytes32 notaId, bytes32 resourceId, ControlProof controlProof)
    {
        uint8 typeIdPlusOne = INotareumGateRegistry(registry).resourceTypeIdByName(keccak256(bytes(nota.type_)));
        notaId = NotaHash.notaId(nota, registry);
        if (corruptNotaId) notaId = bytes32(uint256(notaId) ^ 1);
        resourceId = NotaHash.resourceId(typeIdPlusOne - 1, nota.chain.chainId, bytes(nota.resource.identifier));
        controlProof = ControlProof.CLAIMED;
    }
}
