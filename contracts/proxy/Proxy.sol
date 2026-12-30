// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

// Compiles OpenZeppelin's proxy with this project, so that the Ignition modules can deploy
// it and explorers can verify it. No protocol code lives here.
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
