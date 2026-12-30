/**
 * @file deploy-all.ts
 * @description Deploys all Notareum Protocol contracts in the correct order.
 *
 * Every contract except the AccessManager and the ConformanceGate is deployed as an
 * implementation behind an ERC-1967 proxy. The proxy's address is the contract's address
 * for good: scripts/upgrade.ts replaces the implementation behind it. On a public network
 * the upgrades plugin records each implementation in .openzeppelin/<network>.json. Commit
 * that file: the storage-layout check of every later upgrade reads it.
 *
 * Deployment Order:
 * 1. NotareumAccessManager (deployer as initial admin)
 * 2. NOTAToken (AccessManager, deployer as holder of the initial supply)
 * 3. VeNOTA (NOTAToken, AccessManager)
 * 4. ValidatorStaking (NOTAToken, AccessManager)
 * 5. NotaRegistry (NOTAToken, aliasFee, feeCollector, AccessManager)
 * 6. ConformanceGate (NotaRegistry), then NotaRegistry.setConformanceGate(ConformanceGate)
 * 7. FeeManager (NOTAToken, burnAddress, treasury, AccessManager)
 * 8. SlashingManager (NOTAToken, ValidatorStaking, burnAddress, AccessManager)
 * 9. VerificationEngine (NOTAToken, NotaRegistry, ValidatorStaking, FeeManager, AccessManager)
 * 10. Configure permissions for all contracts via AccessManager.configureAllPermissions()
 *
 * The first gate is set in step 6, while setConformanceGate still answers to the deployer
 * as admin. From step 10 on it is restricted to ROLE_PROTOCOL_ADMIN, which governance is
 * expected to hold behind a timelock of at least 7 days (protocol/v1.1/07-governance).
 * This script grants no roles: ROLE_OPERATOR for the VerificationEngine and the
 * SlashingManager, ROLE_UPGRADER, and every other role, are granted separately. Until
 * someone holds ROLE_UPGRADER, nothing can be upgraded.
 *
 * On a public network each contract is recorded in cache/deploy-<network>.json as soon as
 * it is deployed. If the script is cut off, run it again: it continues where it stopped.
 * When it finishes, it writes deployments/<network>.json.
 *
 * Usage:
 *   npx hardhat run scripts/deploy-all.ts --network <network>
 *
 * Required Environment Variables:
 *   - PRIVATE_KEY: Deployer private key (public networks only)
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ethers, network, upgrades } from "hardhat";
import { parseEther } from "ethers";
import type { ContractTransactionResponse } from "ethers";

const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const ALIAS_FEE = parseEther("100"); // 100 NOTA to register an alias

const isPublic = !["hardhat", "localhost"].includes(network.name);
// Public RPC endpoints are load balanced: the node that answers next may be a block behind
// the one that saw the last transaction, and would not find the contract just deployed.
const CONFIRMATIONS = isPublic ? 3 : 1;

const PROGRESS = join(__dirname, "..", "cache", `deploy-${network.name}.json`);
type Deployed = { address: string; block: number };
const progress: Record<string, Deployed> =
  isPublic && existsSync(PROGRESS) ? JSON.parse(readFileSync(PROGRESS, "utf8")) : {};

const confirmed = async (tx: ContractTransactionResponse) => (await tx.wait(CONFIRMATIONS))!;

/** Deploys a contract unless an interrupted run already did, and records it. Returns its address. */
async function deployOnce(name: string, deploy: () => Promise<Deployed>): Promise<string> {
  if (progress[name]) {
    console.log("   already deployed");
  } else {
    progress[name] = await deploy();
    if (isPublic) {
      mkdirSync(join(PROGRESS, ".."), { recursive: true });
      writeFileSync(PROGRESS, JSON.stringify(progress, null, 2));
    }
  }
  return progress[name].address;
}

async function deployPlain(name: string, args: unknown[]): Promise<string> {
  return deployOnce(name, async () => {
    const contract = await (await ethers.getContractFactory(name)).deploy(...args);
    const receipt = await confirmed(contract.deploymentTransaction()!);
    return { address: await contract.getAddress(), block: receipt.blockNumber };
  });
}

/** Deploys an implementation and its proxy, initialized in one transaction. Returns the proxy's address. */
async function deployProxy(name: string, args: unknown[]): Promise<string> {
  return deployOnce(name, async () => {
    const factory = await ethers.getContractFactory(name);
    const deployment = await upgrades.deployImplementation(factory, { kind: "uups", getTxResponse: true });
    if (typeof deployment !== "string") await confirmed(deployment as ContractTransactionResponse);
    const proxy = await upgrades.deployProxy(factory, args, { kind: "uups" });
    const receipt = await confirmed(proxy.deploymentTransaction()!);
    const address = await proxy.getAddress();
    console.log("   implementation:", await upgrades.erc1967.getImplementationAddress(address));
    return { address, block: receipt.blockNumber };
  });
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const deployerAddr = deployer.address;
  console.log("Deployer:", deployerAddr);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployerAddr)), "ETH");
  console.log("");

  // 1. AccessManager
  console.log("1. Deploying NotareumAccessManager...");
  const amAddr = await deployPlain("NotareumAccessManager", [deployerAddr]);
  const accessManager = await ethers.getContractAt("NotareumAccessManager", amAddr);
  console.log("   NotareumAccessManager:", amAddr);

  // 2. NOTAToken
  console.log("2. Deploying NOTAToken...");
  const notaAddr = await deployProxy("NotareumNOTAToken", [amAddr, deployerAddr]);
  console.log("   NOTAToken:", notaAddr);

  // 3. VeNOTA
  console.log("3. Deploying VeNOTA...");
  const veNotaAddr = await deployProxy("NotareumVeNOTA", [notaAddr, amAddr]);
  console.log("   VeNOTA:", veNotaAddr);

  // 4. ValidatorStaking
  console.log("4. Deploying ValidatorStaking...");
  const stakingAddr = await deployProxy("NotareumValidatorStaking", [notaAddr, amAddr]);
  console.log("   ValidatorStaking:", stakingAddr);

  // 5. NotaRegistry
  console.log("5. Deploying NotaRegistry...");
  const registryAddr = await deployProxy("NotareumNotaRegistry", [notaAddr, ALIAS_FEE, deployerAddr, amAddr]);
  const registry = await ethers.getContractAt("NotareumNotaRegistry", registryAddr);
  console.log("   NotaRegistry:", registryAddr);

  // 6. ConformanceGate, bound to the registry, then installed on it
  console.log("6. Deploying ConformanceGate...");
  const gateAddr = await deployPlain("NotareumConformanceGate", [registryAddr]);
  const gate = await ethers.getContractAt("NotareumConformanceGate", gateAddr);
  console.log("   ConformanceGate:", gateAddr, "(ruleset", (await gate.RULESET()).toString() + ")");
  if ((await registry.conformanceGate()) !== gateAddr) {
    await confirmed(await registry.setConformanceGate(gateAddr));
  }
  console.log("   NotaRegistry now mints through the gate.");

  // 7. FeeManager
  console.log("7. Deploying FeeManager...");
  const feeManagerAddr = await deployProxy("NotareumFeeManager", [notaAddr, BURN_ADDRESS, deployerAddr, amAddr]);
  console.log("   FeeManager:", feeManagerAddr);

  // 8. SlashingManager
  console.log("8. Deploying SlashingManager...");
  const slashingAddr = await deployProxy("NotareumSlashingManager", [notaAddr, stakingAddr, BURN_ADDRESS, amAddr]);
  console.log("   SlashingManager:", slashingAddr);

  // 9. VerificationEngine
  console.log("9. Deploying VerificationEngine...");
  const engineAddr = await deployProxy("NotareumVerificationEngine", [
    notaAddr,
    registryAddr,
    stakingAddr,
    feeManagerAddr,
    amAddr,
  ]);
  console.log("   VerificationEngine:", engineAddr);

  // 10. Configure permissions for all contracts
  console.log("\n10. Configuring permissions for all contracts...");
  const tx = await accessManager.configureAllPermissions(
    notaAddr,
    veNotaAddr,
    stakingAddr,
    registryAddr,
    engineAddr,
    slashingAddr,
    feeManagerAddr
  );
  await confirmed(tx);
  console.log("   Permission configuration complete.");

  // Summary
  console.log("\n========================================");
  console.log("Notareum Protocol Deployment Summary");
  console.log("========================================");
  console.log("NotareumAccessManager:", amAddr);
  console.log("NOTAToken:            ", notaAddr);
  console.log("VeNOTA:               ", veNotaAddr);
  console.log("ValidatorStaking:     ", stakingAddr);
  console.log("NotaRegistry:         ", registryAddr);
  console.log("ConformanceGate:      ", gateAddr);
  console.log("FeeManager:           ", feeManagerAddr);
  console.log("SlashingManager:      ", slashingAddr);
  console.log("VerificationEngine:   ", engineAddr);
  console.log("========================================");

  if (isPublic) {
    const { chainId } = await ethers.provider.getNetwork();
    const started = await ethers.provider.getBlock(progress.NotareumAccessManager.block);
    const record = {
      network: network.name,
      chainId: Number(chainId),
      deployedAt: new Date(started!.timestamp * 1000).toISOString(),
      deployer: deployerAddr,
      startBlock: progress.NotareumAccessManager.block,
      registryBlock: progress.NotareumNotaRegistry.block,
      contracts: {
        NotareumAccessManager: amAddr,
        NotareumNOTAToken: notaAddr,
        NotareumVeNOTA: veNotaAddr,
        NotareumValidatorStaking: stakingAddr,
        NotareumNotaRegistry: registryAddr,
        NotareumConformanceGate: gateAddr,
        NotareumFeeManager: feeManagerAddr,
        NotareumSlashingManager: slashingAddr,
        NotareumVerificationEngine: engineAddr,
      },
    };
    writeFileSync(join(__dirname, "..", "deployments", `${network.name}.json`), JSON.stringify(record, null, 2) + "\n");
    rmSync(PROGRESS, { force: true });
    console.log(`Wrote deployments/${network.name}.json`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
