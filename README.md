<p align="center">
  <a href="https://notareum.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/notareum/.github/main/assets/lockup_horizontal_dark.png" />
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/notareum/.github/main/assets/lockup_horizontal_light.png" />
      <img src="https://raw.githubusercontent.com/notareum/.github/main/assets/lockup_horizontal_light.png" alt="Notareum" width="320" />
    </picture>
  </a>
</p>

<h1 align="center">Notareum Contracts</h1>

<p align="center">
  The Solidity contracts of the Notareum Protocol: the registry that mints <code>.nota</code> files,<br />
  the Conformance Gate every mint passes through, social verification, staking, and governance.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/solidity-0.8.27-363636?logo=solidity" alt="Solidity 0.8.27" />
  <img src="https://img.shields.io/badge/built%20with-Hardhat-f7df1e" alt="Built with Hardhat" />
  <img src="https://img.shields.io/badge/OpenZeppelin-5.x-4e5ee4?logo=openzeppelin" alt="OpenZeppelin 5.x" />
  <a href="https://github.com/notareum/protocol/tree/main/v1.1"><img src="https://img.shields.io/badge/protocol-v1.1-blue" alt="Protocol v1.1" /></a>
</p>

<p align="center">
  <a href="https://notareum.com">Website</a> ·
  <a href="https://docs.notareum.com">Docs</a> ·
  <a href="https://github.com/notareum/protocol">Protocol spec</a> ·
  <a href="https://github.com/notareum/notareum-ts-sdk">TypeScript SDK</a> ·
  <a href="https://app.notareum.com">dApp</a>
</p>

---

## Overview

A `.nota` file is a portable, signed container for a blockchain resource: a wallet address, a contract, a transaction, an NFT, or an IPFS CID. Under protocol v1.1 a file exists only once its content has been **minted** through these contracts, so every `.nota` file has an on-chain record from the moment it is created.

This repository is the reference implementation of that on-chain side. It follows [protocol v1.1](https://github.com/notareum/protocol/tree/main/v1.1), the active version.

> **Status: pre-release.** No audit report is published here, and the Hardhat config defines testnets only. Treat everything in this repository as subject to change.

## Contracts

| Contract | Role |
| --- | --- |
| [`NotareumNotaRegistry`](contracts/NotareumNotaRegistry.sol) | Mints files and keeps one record per file, keyed by `notaId`. Tracks succession (`supersedes`), the canonical file of each resource, aliases, expiry, and the denylist. |
| [`NotareumConformanceGate`](contracts/NotareumConformanceGate.sol) | Stateless validator called by every mint. Accepts content only if it is well formed, inert, signed by its issuer, and admissible under the registry's state. Also callable as a free `check()` preflight. |
| [`NotareumVerificationEngine`](contracts/NotareumVerificationEngine.sol) | Social verification. Takes a request for a minted file, collects attestations from staked validators, and resolves it by quorum. An approved file becomes `VERIFIED` and canonical for its resource. |
| [`NotareumValidatorStaking`](contracts/NotareumValidatorStaking.sol) | Validators stake NOTA. Four tiers are assigned by stake, each with a daily verification limit, a slash rate, and a reward multiplier. Unstaking has a 14-day unbonding period. |
| [`NotareumSlashingManager`](contracts/NotareumSlashingManager.sol) | Bonded disputes against validators. A guilty verdict slashes the validator, pays the reporter 10% of the slash and burns the rest; an innocent one burns the bond. |
| [`NotareumFeeManager`](contracts/NotareumFeeManager.sol) | Splits collected fees between a burn, the treasury, and validator rewards. Fees are paid in through `collectFee`; an operator calls `distributeFees` with the validators to reward. |
| [`NotareumNOTAToken`](contracts/NotareumNOTAToken.sol) | NOTA, the ERC-20 utility and governance token, with permit, votes, burn, and pause. |
| [`NotareumVeNOTA`](contracts/NotareumVeNOTA.sol) | Vote escrow. Locking NOTA for 91 days to 4 years mints an ERC-721 position whose voting power decays linearly to expiry. |
| [`NotareumAccessManager`](contracts/NotareumAccessManager.sol) | OpenZeppelin `AccessManager` with the protocol's named roles and the function-level permissions of every contract above. |
| [`NotareumNotaTypes`](contracts/NotareumNotaTypes.sol) | Shared structs, enums, interfaces, and the `NotaHash` library that derives `notaId` and `resourceId`. |

Seven of these contracts run behind proxies and can be upgraded; see [Upgrades](#upgrades). `contracts/mocks/` holds a mock gate, an ERC-1271 wallet, and next versions of two contracts, used only by the tests.

## How a file is minted

```mermaid
sequenceDiagram
    autonumber
    participant I as Issuer
    participant R as NotaRegistry
    participant G as ConformanceGate
    participant V as VerificationEngine
    participant S as Staked validators

    I->>G: check(), a free preflight
    I->>I: sign the content (EIP-712)
    I->>R: mint(nota, metadata, signature)
    R->>G: check(nota, metadata, signature)
    G-->>R: notaId, resourceId, controlProof
    R-->>I: NotaMinted event, status REGISTERED
    opt Social verification
        I->>V: requestVerification(notaId, level)
        S->>V: submitAttestation(notaId, approved)
        V->>R: setVerified(notaId, level) once quorum approves
    end
```

Two identifiers come out of a mint:

- **`notaId`** identifies one minted file. It is the EIP-712 digest of the content under the registry's domain (`name: "Notareum"`, `version: "1.1"`, the chain ID, and the registry address).
- **`resourceId`** identifies the resource a file describes: `keccak256(abi.encodePacked(uint8 resourceType, uint256 chainId, bytes identifier))`. Several files can describe one resource; at most one of them is canonical.

The `NotaMinted` event carries everything the file contains, so any `.nota` file can be rebuilt byte for byte from the chain.

A file's status moves through `REGISTERED`, `PENDING`, `VERIFIED`, `DISPUTED`, `REVOKED`, and `SUPERSEDED`. Registered is not verified: every minted file is registered, and only a file that validators approved is `VERIFIED`.

## Parameters in the code

These are constants or initializer defaults in this repository. The [protocol spec](https://github.com/notareum/protocol) is the authority on what they should be.

**Social verification** (`NotareumVerificationEngine`)

| Level | Quorum | Approval threshold | Fee |
| --- | --- | --- | --- |
| `BASIC` | 3 validators | 67% | 100 NOTA |
| `ENHANCED` | 7 validators | 75% | 500 NOTA |
| `INSTITUTIONAL` | 15 validators | 75% | 2,000 NOTA |

A rejected request refunds 50% of its fee.

**Validator tiers** (`NotareumValidatorStaking`)

| Tier | Minimum stake | Daily limit | Slash rate | Reward multiplier |
| --- | --- | --- | --- | --- |
| `BASIC` | 10,000 NOTA | 100 | 25% | 1.0x |
| `PROFESSIONAL` | 50,000 NOTA | 500 | 35% | 1.5x |
| `ENTERPRISE` | 250,000 NOTA | 2,500 | 50% | 2.5x |
| `INSTITUTIONAL` | 1,000,000 NOTA | Unlimited | 75% | 4.0x |

**Everything else**

| Parameter | Value |
| --- | --- |
| NOTA initial supply | 1,000,000,000 |
| Unbonding period | 14 days |
| veNOTA lock | 91 days to 1,461 days, up to 10x voting power |
| Gate ruleset | 1 |
| Mint window / clock skew | 24 hours / 15 minutes |
| `mintFee` | 0 at deployment, hard cap 10 NOTA |
| Alias fee | 100 NOTA (set by `deploy-all.ts`) |
| Dispute bond | 1,000 / 5,000 / 25,000 NOTA by level |
| Reporter reward | 10% of the slashed amount |
| Burn and treasury rates | 10% and 20% by default, capped at 50% each |

## Access control

Every privileged function is `restricted` and answers to `NotareumAccessManager`. `configureAllPermissions()` wires each function to one of these roles:

| Role | ID | Can |
| --- | --- | --- |
| `ROLE_ADMIN` | 0 | Grant and revoke roles, reconfigure permissions. |
| `ROLE_PROTOCOL_ADMIN` | 1 | Replace the Conformance Gate, set fees and limits, manage resource types, edit the denylist, set treasury and burn rates. |
| `ROLE_FEE_MANAGER` | 2 | Reserved for fee operations. |
| `ROLE_SLASHING_ARBITRATOR` | 3 | Resolve and dismiss disputes, slash, add entries to the denylist. |
| `ROLE_TREASURY` | 4 | Reserved for treasury operations. |
| `ROLE_PAUSER` | 5 | Pause and unpause any contract. |
| `ROLE_OPERATOR` | 6 | Contract-to-contract calls: change a file's status, record verifications, accrue rewards, mint and burn NOTA. Also collects fees into the FeeManager and distributes them. |
| `ROLE_UPGRADER` | 8 | Upgrade any contract that runs behind a proxy, and nothing else. |

ID 7 is reserved: the specification assigns it to `ROLE_GATE_ADMIN`, which is not implemented here yet.

## Upgrades

Seven contracts are UUPS proxies (ERC-1967): `NotareumNOTAToken`, `NotareumVeNOTA`, `NotareumValidatorStaking`, `NotareumNotaRegistry`, `NotareumFeeManager`, `NotareumSlashingManager`, and `NotareumVerificationEngine`. An upgrade replaces the code behind the proxy. The address, the balances, and all stored state stay. For the registry this also means that every `notaId` stays valid, because the EIP-712 domain it is computed under contains the registry's address.

Two contracts are not proxies:

- **`NotareumConformanceGate`** holds no state. It is replaced with `setConformanceGate`, and each record stores the ruleset that admitted it.
- **`NotareumAccessManager`** decides who may upgrade everything else. To replace it, move each contract to a new manager with `updateAuthority`.

`upgradeToAndCall` answers to `ROLE_UPGRADER`. **An upgrade can change any rule in these contracts, including the caps and delays that bind the other roles**, so on a public network grant the role to a multisig or governor, and with an execution delay of at least the 7 days that the specification requires for replacing the gate:

```js
await am.grantRole(8, "<multisig address>", 7 * 24 * 60 * 60); // ROLE_UPGRADER, 7-day delay
```

An upgrade is then announced on-chain by `schedule`, can be cancelled during the delay, and is executed afterwards. `ROLE_ADMIN` can grant the role without a delay, so the guarantee is only as strong as the control over `ROLE_ADMIN`. Upgrades work while a contract is paused.

To upgrade a contract, change it in place and run:

```bash
CONTRACT=NotareumNotaRegistry npx hardhat run scripts/upgrade.ts --network sepolia
```

The script checks the new version and its storage layout against the deployed one, deploys the implementation, and then upgrades, schedules, or prints the call for the account that holds the role. With a delay, run it again once the delay has passed. The header of [`scripts/upgrade.ts`](scripts/upgrade.ts) lists its options.

Rules for changing an upgradeable contract:

- Add new storage variables after the existing ones. Never reorder, retype, or remove one.
- Set new variables in a new `reinitializer(n)` function and run it inside the upgrade (`CALL` and `ARGS`). A constructor or an inline initial value has no effect on a proxy.
- A new restricted function answers to `ROLE_ADMIN` until the admin assigns it with `setTargetFunctionRole`.
- Commit `.openzeppelin/<network>.json` after every deployment and upgrade. The layout check reads it.

## Getting started

Requires Node.js 18 or newer.

```bash
git clone https://github.com/notareum/contracts.git
cd contracts
npm install
```

```bash
npm run compile   # hardhat compile: artifacts/ and typechain-types/
npm test          # hardhat test
```

To run one suite:

```bash
npx hardhat test test/NotaRegistry.test.ts
```

The in-process Hardhat network starts at a fixed date (`initialDate` in [`hardhat.config.ts`](hardhat.config.ts)) so that tests which mint the specification's example content do not depend on the wall clock.

## Deploying locally

Start a node, then deploy all nine contracts in dependency order:

```bash
npx hardhat node
```

```bash
npx hardhat run scripts/deploy-all.ts --network localhost
```

The script prints every address when it finishes. For a contract behind a proxy that is the proxy's address, the one to use everywhere. Two things to know about what it leaves undone:

- **It grants no roles.** The deployer stays admin and nothing else holds a role, so nothing can be upgraded until `ROLE_UPGRADER` is granted. Until the VerificationEngine holds `ROLE_OPERATOR` it cannot change a file's status, so `requestVerification` reverts. The same role lets it pay the unrefunded part of a rejected request's fee into the FeeManager. Likewise the SlashingManager needs `ROLE_SLASHING_ARBITRATOR` before a guilty verdict can slash a stake. On a local node, grant them from the Hardhat console:

  ```js
  // npx hardhat console --network localhost
  const am = await ethers.getContractAt("NotareumAccessManager", "<access manager address>");
  await am.grantRole(6, "<verification engine address>", 0); // ROLE_OPERATOR
  await am.grantRole(3, "<slashing manager address>", 0);    // ROLE_SLASHING_ARBITRATOR
  ```

- **The deployer is the fee collector and the treasury.** Change both before using the deployment for anything real.

### Other networks

`hardhat.config.ts` also defines four testnets:

| Network | `--network` | Chain ID |
| --- | --- | --- |
| Ethereum Sepolia | `sepolia` | 11155111 |
| Polygon Amoy | `polygonAmoy` | 80002 |
| BNB Smart Chain Testnet | `bscTestnet` | 97 |
| Base Sepolia | `baseSepolia` | 84532 |

Copy [`.env.example`](.env.example) to `.env`, which is gitignored, and set `PRIVATE_KEY` to a testnet-only deployer key. A full deployment uses about 26 million gas. Public RPC endpoints are used unless you set your own, and `ETHERSCAN_API_KEY` is needed only to verify sources.

```bash
npx hardhat run scripts/deploy-all.ts --network sepolia
```

If the script is cut off, run it again and it continues where it stopped. When it finishes it writes `deployments/<network>.json`.

### Testnet deployments

[`deployments/`](deployments) holds these addresses as JSON, with the deployer and the first block to scan for events. For a contract behind a proxy the address is the proxy's; [`.openzeppelin/`](.openzeppelin) records the implementations, with Polygon Amoy under `unknown-80002.json`. Polygon Amoy, BNB Smart Chain Testnet and Base Sepolia share one set of addresses.

| Contract | Ethereum Sepolia | Polygon Amoy, BNB Smart Chain Testnet and Base Sepolia |
| --- | --- | --- |
| `NotareumAccessManager` | [`0x432aD3CE16Fc6058e6fA6C730f40e7bBa0336959`](https://sepolia.etherscan.io/address/0x432aD3CE16Fc6058e6fA6C730f40e7bBa0336959#code) | `0x6F04c6f7671cb0f1Ae0EE363deaA65eC12f08b13` ([Amoy](https://amoy.polygonscan.com/address/0x6F04c6f7671cb0f1Ae0EE363deaA65eC12f08b13#code), [BNB](https://testnet.bscscan.com/address/0x6F04c6f7671cb0f1Ae0EE363deaA65eC12f08b13#code), [Base](https://sepolia.basescan.org/address/0x6F04c6f7671cb0f1Ae0EE363deaA65eC12f08b13#code)) |
| `NotareumNOTAToken` | [`0xb20b635fA6ffb22524AA2c741b75Ff036f49E3D4`](https://sepolia.etherscan.io/address/0xb20b635fA6ffb22524AA2c741b75Ff036f49E3D4#code) | `0xE45cd178eA93E342eEBE146e0233E777c6369479` ([Amoy](https://amoy.polygonscan.com/address/0xE45cd178eA93E342eEBE146e0233E777c6369479#code), [BNB](https://testnet.bscscan.com/address/0xE45cd178eA93E342eEBE146e0233E777c6369479#code), [Base](https://sepolia.basescan.org/address/0xE45cd178eA93E342eEBE146e0233E777c6369479#code)) |
| `NotareumVeNOTA` | [`0x467a6C975DA7bf8EFedA119e4BD36Cdc2257602B`](https://sepolia.etherscan.io/address/0x467a6C975DA7bf8EFedA119e4BD36Cdc2257602B#code) | `0xb5AE56893aA630a0fC9AD96944620775915C598E` ([Amoy](https://amoy.polygonscan.com/address/0xb5AE56893aA630a0fC9AD96944620775915C598E#code), [BNB](https://testnet.bscscan.com/address/0xb5AE56893aA630a0fC9AD96944620775915C598E#code), [Base](https://sepolia.basescan.org/address/0xb5AE56893aA630a0fC9AD96944620775915C598E#code)) |
| `NotareumValidatorStaking` | [`0xdC3096A4ff8bb3D54391E4c098E2bD80F7837E8D`](https://sepolia.etherscan.io/address/0xdC3096A4ff8bb3D54391E4c098E2bD80F7837E8D#code) | `0xb979dD8b3e9635d3FC10dcE05C3C824833FDE7B3` ([Amoy](https://amoy.polygonscan.com/address/0xb979dD8b3e9635d3FC10dcE05C3C824833FDE7B3#code), [BNB](https://testnet.bscscan.com/address/0xb979dD8b3e9635d3FC10dcE05C3C824833FDE7B3#code), [Base](https://sepolia.basescan.org/address/0xb979dD8b3e9635d3FC10dcE05C3C824833FDE7B3#code)) |
| `NotareumNotaRegistry` | [`0x958E9052b50C1b3a70AbFACEd6f58D806B63BEBE`](https://sepolia.etherscan.io/address/0x958E9052b50C1b3a70AbFACEd6f58D806B63BEBE#code) | `0x5075990fFb6b59286138286EA60db06Bcc0c6156` ([Amoy](https://amoy.polygonscan.com/address/0x5075990fFb6b59286138286EA60db06Bcc0c6156#code), [BNB](https://testnet.bscscan.com/address/0x5075990fFb6b59286138286EA60db06Bcc0c6156#code), [Base](https://sepolia.basescan.org/address/0x5075990fFb6b59286138286EA60db06Bcc0c6156#code)) |
| `NotareumConformanceGate` | [`0xe1cD8f2d4257Ddba52bD733A3fC60aDa448ECe95`](https://sepolia.etherscan.io/address/0xe1cD8f2d4257Ddba52bD733A3fC60aDa448ECe95#code) | `0xf21Ae21B8a5A6F48C27c8367740BbbA503fAC0C0` ([Amoy](https://amoy.polygonscan.com/address/0xf21Ae21B8a5A6F48C27c8367740BbbA503fAC0C0#code), [BNB](https://testnet.bscscan.com/address/0xf21Ae21B8a5A6F48C27c8367740BbbA503fAC0C0#code), [Base](https://sepolia.basescan.org/address/0xf21Ae21B8a5A6F48C27c8367740BbbA503fAC0C0#code)) |
| `NotareumFeeManager` | [`0x10a59BA9Bd853d253743655D20D38A365fd80D06`](https://sepolia.etherscan.io/address/0x10a59BA9Bd853d253743655D20D38A365fd80D06#code) | `0xf383E5fc7E1083EDf7efd9c5FBD6EC901E9974b6` ([Amoy](https://amoy.polygonscan.com/address/0xf383E5fc7E1083EDf7efd9c5FBD6EC901E9974b6#code), [BNB](https://testnet.bscscan.com/address/0xf383E5fc7E1083EDf7efd9c5FBD6EC901E9974b6#code), [Base](https://sepolia.basescan.org/address/0xf383E5fc7E1083EDf7efd9c5FBD6EC901E9974b6#code)) |
| `NotareumSlashingManager` | [`0xdE83f3943E80318144EEEF9bc510C6d9b3E82261`](https://sepolia.etherscan.io/address/0xdE83f3943E80318144EEEF9bc510C6d9b3E82261#code) | `0xb5804E99e066B87782A0575cA401CCEB95b4B062` ([Amoy](https://amoy.polygonscan.com/address/0xb5804E99e066B87782A0575cA401CCEB95b4B062#code), [BNB](https://testnet.bscscan.com/address/0xb5804E99e066B87782A0575cA401CCEB95b4B062#code), [Base](https://sepolia.basescan.org/address/0xb5804E99e066B87782A0575cA401CCEB95b4B062#code)) |
| `NotareumVerificationEngine` | [`0xfF4d06aeA585187c230796A3924Ce4e335F3FD30`](https://sepolia.etherscan.io/address/0xfF4d06aeA585187c230796A3924Ce4e335F3FD30#code) | `0x1Ab7a90a8Bb683A47dB39a5C27121c94566743d0` ([Amoy](https://amoy.polygonscan.com/address/0x1Ab7a90a8Bb683A47dB39a5C27121c94566743d0#code), [BNB](https://testnet.bscscan.com/address/0x1Ab7a90a8Bb683A47dB39a5C27121c94566743d0#code), [Base](https://sepolia.basescan.org/address/0x1Ab7a90a8Bb683A47dB39a5C27121c94566743d0#code)) |

On all four networks the VerificationEngine holds `ROLE_OPERATOR` and the SlashingManager holds `ROLE_SLASHING_ARBITRATOR`. The deployer is the admin, the fee collector and the treasury, and received the initial NOTA supply. Nobody holds `ROLE_UPGRADER` yet: it is meant for governance, once the governance layer is complete.

> **Waiting for an upgrade.** The deployed `NotareumSlashingManager` contracts still pay a reporter's reward from the bonds of other disputes. The source pays it out of the slashed stake.

## Repository layout

```
contracts/
├── contracts/          Solidity sources
│   ├── mocks/          Test-only mocks
│   └── proxy/          Compiles OpenZeppelin's ERC1967Proxy with the project
├── test/               One suite per contract, plus helpers that build and sign content
├── scripts/
│   ├── deploy-all.ts   Ordered deployment of the whole protocol
│   └── upgrade.ts      Checks and upgrades one contract
├── ignition/modules/   Hardhat Ignition module per contract
├── deployments/        Testnet addresses, one JSON file per network
├── .openzeppelin/      Implementations behind the proxies, for storage-layout checks
├── hardhat.config.ts   Solidity 0.8.27, optimizer 200 runs, EVM "cancun"
└── .env.example
```

`artifacts/`, `cache/`, and `typechain-types/` are build output and are not committed.

## Using the contracts from an application

Application code should not need this repository. The [TypeScript SDK](https://github.com/notareum/notareum-ts-sdk) ships the ABIs of all nine contracts as typed constants and wraps the mint flow, registry reads, verification, staking, and governance.

## Where the code and the specification differ

This implementation does not follow v1.1 in these places yet:

- **Request expiry.** A social verification request has no deadline, and there is no `expireRequest`.
- **Signature size.** The gate does not cap a signature at 4,096 bytes.
- **Gate replacement role.** `setConformanceGate` answers to `ROLE_PROTOCOL_ADMIN`; the dedicated `ROLE_GATE_ADMIN` with its 7-day delay does not exist.
- **Content reports.** `NotareumSlashingManager` handles disputes against validators only. `reportNota` and its resolution functions are not implemented.

The protocol [changelog](https://github.com/notareum/protocol/blob/main/CHANGELOG.md) tracks these.

## Security

Please do not open a public issue for a vulnerability. Email **security@notareum.com** with the details and a way to reproduce it.

## Contributing

Issues and pull requests are welcome.

1. Open an issue first for anything that changes behaviour. A change to protocol rules belongs in the [protocol repository](https://github.com/notareum/protocol) before it belongs here.
2. Add or update tests for every change, and make sure `npm test` passes.
3. Use [Conventional Commits](https://www.conventionalcommits.org/), one logical change per commit.

## License

[MIT](./LICENSE) © Notareum Labs
