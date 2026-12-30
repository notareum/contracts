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
| [`NotareumSlashingManager`](contracts/NotareumSlashingManager.sol) | Bonded disputes against validators. A guilty verdict slashes the validator and rewards the reporter; an innocent one burns the bond. |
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

Sources are verified on each explorer. [`deployments/`](deployments) holds the same addresses as JSON, with the deployer and the first block to scan for events. Polygon Amoy, BNB Smart Chain Testnet and Base Sepolia share one set of addresses.

| Contract | Ethereum Sepolia | Polygon Amoy, BNB Smart Chain Testnet and Base Sepolia |
| --- | --- | --- |
| `NotareumAccessManager` | [`0x75A8431b6C1371A1388d82B2B55Cb454689615d4`](https://sepolia.etherscan.io/address/0x75A8431b6C1371A1388d82B2B55Cb454689615d4#code) | `0x9A51579F2D7A43Ec76037635B9500F1690aa1De1` ([Polygon](https://amoy.polygonscan.com/address/0x9A51579F2D7A43Ec76037635B9500F1690aa1De1#code), [BNB](https://testnet.bscscan.com/address/0x9A51579F2D7A43Ec76037635B9500F1690aa1De1#code), [Base](https://sepolia.basescan.org/address/0x9A51579F2D7A43Ec76037635B9500F1690aa1De1#code)) |
| `NotareumNOTAToken` | [`0x1c8b99e850Ecf2dCEe1895D98eBC4f8f9fa51010`](https://sepolia.etherscan.io/address/0x1c8b99e850Ecf2dCEe1895D98eBC4f8f9fa51010#code) | `0x8e97fb4A4F789E5dDf90C55d7bd2251BF77bBdDE` ([Polygon](https://amoy.polygonscan.com/address/0x8e97fb4A4F789E5dDf90C55d7bd2251BF77bBdDE#code), [BNB](https://testnet.bscscan.com/address/0x8e97fb4A4F789E5dDf90C55d7bd2251BF77bBdDE#code), [Base](https://sepolia.basescan.org/address/0x8e97fb4A4F789E5dDf90C55d7bd2251BF77bBdDE#code)) |
| `NotareumVeNOTA` | [`0xb8F446e4C6a2ac9dCae42dc9F87C73d6868b540f`](https://sepolia.etherscan.io/address/0xb8F446e4C6a2ac9dCae42dc9F87C73d6868b540f#code) | `0x7D46a0b09b93c45f722997cea2c37A9cd6B63707` ([Polygon](https://amoy.polygonscan.com/address/0x7D46a0b09b93c45f722997cea2c37A9cd6B63707#code), [BNB](https://testnet.bscscan.com/address/0x7D46a0b09b93c45f722997cea2c37A9cd6B63707#code), [Base](https://sepolia.basescan.org/address/0x7D46a0b09b93c45f722997cea2c37A9cd6B63707#code)) |
| `NotareumValidatorStaking` | [`0xF8b94cb73dB1Ce15DFaC3Af055cC109d16c43ab1`](https://sepolia.etherscan.io/address/0xF8b94cb73dB1Ce15DFaC3Af055cC109d16c43ab1#code) | `0x0F7dc15E004b434bD5BDDF48782FeA483754047A` ([Polygon](https://amoy.polygonscan.com/address/0x0F7dc15E004b434bD5BDDF48782FeA483754047A#code), [BNB](https://testnet.bscscan.com/address/0x0F7dc15E004b434bD5BDDF48782FeA483754047A#code), [Base](https://sepolia.basescan.org/address/0x0F7dc15E004b434bD5BDDF48782FeA483754047A#code)) |
| `NotareumNotaRegistry` | [`0xD3246f4524E97224ddEe101Cf17869515EB65B08`](https://sepolia.etherscan.io/address/0xD3246f4524E97224ddEe101Cf17869515EB65B08#code) | `0x92580851818Bd4CcAc7D622902c1e797b899Ce38` ([Polygon](https://amoy.polygonscan.com/address/0x92580851818Bd4CcAc7D622902c1e797b899Ce38#code), [BNB](https://testnet.bscscan.com/address/0x92580851818Bd4CcAc7D622902c1e797b899Ce38#code), [Base](https://sepolia.basescan.org/address/0x92580851818Bd4CcAc7D622902c1e797b899Ce38#code)) |
| `NotareumConformanceGate` | [`0x36de4dc39e42ebe4A8FF2b66a453C9D6A8e87B84`](https://sepolia.etherscan.io/address/0x36de4dc39e42ebe4A8FF2b66a453C9D6A8e87B84#code) | `0xF716e410cCbD2eFd7b84b90894624cf778028db5` ([Polygon](https://amoy.polygonscan.com/address/0xF716e410cCbD2eFd7b84b90894624cf778028db5#code), [BNB](https://testnet.bscscan.com/address/0xF716e410cCbD2eFd7b84b90894624cf778028db5#code), [Base](https://sepolia.basescan.org/address/0xF716e410cCbD2eFd7b84b90894624cf778028db5#code)) |
| `NotareumFeeManager` | [`0xF9E1bA65374Bf1190BAd900bc98AD7D10cc1A08A`](https://sepolia.etherscan.io/address/0xF9E1bA65374Bf1190BAd900bc98AD7D10cc1A08A#code) | `0xC234D4E38A42efeF680ED5557E7Ee9FB8F1a52d5` ([Polygon](https://amoy.polygonscan.com/address/0xC234D4E38A42efeF680ED5557E7Ee9FB8F1a52d5#code), [BNB](https://testnet.bscscan.com/address/0xC234D4E38A42efeF680ED5557E7Ee9FB8F1a52d5#code), [Base](https://sepolia.basescan.org/address/0xC234D4E38A42efeF680ED5557E7Ee9FB8F1a52d5#code)) |
| `NotareumSlashingManager` | [`0xD887c7f4eC6493cE7a828676A06e0BD011AD7Bad`](https://sepolia.etherscan.io/address/0xD887c7f4eC6493cE7a828676A06e0BD011AD7Bad#code) | `0x41B970D04260024065A70Ab50B974EAF57079241` ([Polygon](https://amoy.polygonscan.com/address/0x41B970D04260024065A70Ab50B974EAF57079241#code), [BNB](https://testnet.bscscan.com/address/0x41B970D04260024065A70Ab50B974EAF57079241#code), [Base](https://sepolia.basescan.org/address/0x41B970D04260024065A70Ab50B974EAF57079241#code)) |
| `NotareumVerificationEngine` | [`0x270EA2Da0dF1f63bEe78c3bED4921Ad5cf149978`](https://sepolia.etherscan.io/address/0x270EA2Da0dF1f63bEe78c3bED4921Ad5cf149978#code) | `0x0beCA40cb0fB42eF547ffc38aE2AF506AB65DEF8` ([Polygon](https://amoy.polygonscan.com/address/0x0beCA40cb0fB42eF547ffc38aE2AF506AB65DEF8#code), [BNB](https://testnet.bscscan.com/address/0x0beCA40cb0fB42eF547ffc38aE2AF506AB65DEF8#code), [Base](https://sepolia.basescan.org/address/0x0beCA40cb0fB42eF547ffc38aE2AF506AB65DEF8#code)) |

On all four networks the VerificationEngine holds `ROLE_OPERATOR` and the SlashingManager holds `ROLE_SLASHING_ARBITRATOR`. The deployer is the admin, the fee collector and the treasury, and received the initial NOTA supply.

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
- **Upgradeability.** The specification's security chapter still says that the contracts are not upgradeable. Here they are, as described under [Upgrades](#upgrades).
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
