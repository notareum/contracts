/**
 * @file deploy-all.ts
 * @description Deploys all Notareum Protocol contracts in the correct order.
 *
 * Deployment Order:
 * 1. NotareumAccessManager (deployer as initial admin)
 * 2. NOTAToken (AccessManager)
 * 3. VeNOTA (NOTAToken, AccessManager)
 * 4. ValidatorStaking (NOTAToken, AccessManager)
 * 5. NotaRegistry (NOTAToken, aliasFee, feeCollector, AccessManager)
 * 6. FeeManager (NOTAToken, burnAddress, treasury, AccessManager)
 * 7. SlashingManager (NOTAToken, ValidatorStaking, burnAddress, AccessManager)
 * 8. VerificationEngine (NOTAToken, NotaRegistry, ValidatorStaking, FeeManager, AccessManager)
 * 9. Configure permissions for all contracts via AccessManager.configureAllPermissions()
 *
 * Usage:
 *   npx hardhat run scripts/deploy-all.ts --network <network>
 *
 * Required Environment Variables:
 *   - WALLET_KEY: Deployer private key
 */

import { ethers } from "hardhat";
import { parseEther } from "ethers";

const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const ALIAS_FEE = parseEther("100"); // 100 NOTA to register an alias

async function main() {
  const [deployer] = await ethers.getSigners();
  const deployerAddr = deployer.address;
  console.log("Deployer:", deployerAddr);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployerAddr)), "ETH");
  console.log("");

  // 1. AccessManager
  console.log("1. Deploying NotareumAccessManager...");
  const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
  const accessManager = await AccessManager.deploy(deployerAddr);
  await accessManager.waitForDeployment();
  const amAddr = await accessManager.getAddress();
  console.log("   NotareumAccessManager:", amAddr);

  // 2. NOTAToken
  console.log("2. Deploying NOTAToken...");
  const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
  const nota = await NOTAToken.deploy(amAddr);
  await nota.waitForDeployment();
  const notaAddr = await nota.getAddress();
  console.log("   NOTAToken:", notaAddr);

  // 3. VeNOTA
  console.log("3. Deploying VeNOTA...");
  const VeNOTA = await ethers.getContractFactory("NotareumVeNOTA");
  const veNota = await VeNOTA.deploy(notaAddr, amAddr);
  await veNota.waitForDeployment();
  const veNotaAddr = await veNota.getAddress();
  console.log("   VeNOTA:", veNotaAddr);

  // 4. ValidatorStaking
  console.log("4. Deploying ValidatorStaking...");
  const ValidatorStaking = await ethers.getContractFactory("NotareumValidatorStaking");
  const staking = await ValidatorStaking.deploy(notaAddr, amAddr);
  await staking.waitForDeployment();
  const stakingAddr = await staking.getAddress();
  console.log("   ValidatorStaking:", stakingAddr);

  // 5. NotaRegistry
  console.log("5. Deploying NotaRegistry...");
  const NotaRegistry = await ethers.getContractFactory("NotareumNotaRegistry");
  const registry = await NotaRegistry.deploy(notaAddr, ALIAS_FEE, deployerAddr, amAddr);
  await registry.waitForDeployment();
  const registryAddr = await registry.getAddress();
  console.log("   NotaRegistry:", registryAddr);

  // 6. FeeManager
  console.log("6. Deploying FeeManager...");
  const FeeManager = await ethers.getContractFactory("NotareumFeeManager");
  const feeManager = await FeeManager.deploy(notaAddr, BURN_ADDRESS, deployerAddr, amAddr);
  await feeManager.waitForDeployment();
  const feeManagerAddr = await feeManager.getAddress();
  console.log("   FeeManager:", feeManagerAddr);

  // 7. SlashingManager
  console.log("7. Deploying SlashingManager...");
  const SlashingManager = await ethers.getContractFactory("NotareumSlashingManager");
  const slashing = await SlashingManager.deploy(notaAddr, stakingAddr, BURN_ADDRESS, amAddr);
  await slashing.waitForDeployment();
  const slashingAddr = await slashing.getAddress();
  console.log("   SlashingManager:", slashingAddr);

  // 8. VerificationEngine
  console.log("8. Deploying VerificationEngine...");
  const VerificationEngine = await ethers.getContractFactory("NotareumVerificationEngine");
  const engine = await VerificationEngine.deploy(notaAddr, registryAddr, stakingAddr, feeManagerAddr, amAddr);
  await engine.waitForDeployment();
  const engineAddr = await engine.getAddress();
  console.log("   VerificationEngine:", engineAddr);

  // 9. Configure permissions for all contracts
  console.log("\n9. Configuring permissions for all contracts...");
  const tx = await accessManager.configureAllPermissions(
    notaAddr,
    veNotaAddr,
    stakingAddr,
    registryAddr,
    engineAddr,
    slashingAddr,
    feeManagerAddr
  );
  await tx.wait();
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
  console.log("FeeManager:           ", feeManagerAddr);
  console.log("SlashingManager:      ", slashingAddr);
  console.log("VerificationEngine:   ", engineAddr);
  console.log("========================================");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
