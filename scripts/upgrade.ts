/**
 * @file upgrade.ts
 * @description Upgrades one protocol contract to the version in this checkout.
 *
 * 1. Checks that the new version is upgrade safe and that its storage layout is compatible
 *    with the implementation now behind the proxy. Stops if it is not.
 * 2. Deploys the new implementation, unless this exact version is already deployed.
 * 3. Does what the signer's role allows:
 *      - ROLE_UPGRADER without a delay: upgrades now.
 *      - ROLE_UPGRADER with a delay: schedules the upgrade on the AccessManager. Run the
 *        same command again once the delay has passed to execute it.
 *      - no role: prints the call for the account that holds the role, such as a multisig.
 *
 * Usage:
 *   CONTRACT=NotareumNotaRegistry npx hardhat run scripts/upgrade.ts --network <network>
 *
 * Environment Variables:
 *   - CONTRACT: Contract to upgrade
 *   - PROXY: Its address. Defaults to the entry in deployments/<network>.json
 *   - CALL, ARGS: Optional function of the new version to run inside the upgrade, and its
 *     arguments as a JSON array, e.g. CALL=initializeV2 ARGS='["1000"]'. A new initializer
 *     must be run this way: left for a second transaction, anyone could call it first.
 *   - PRIVATE_KEY: Signer (public networks only)
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ethers, network, upgrades } from "hardhat";

function proxyAddress(contract: string): string {
  if (process.env.PROXY) return ethers.getAddress(process.env.PROXY);
  const file = join(__dirname, "..", "deployments", `${network.name}.json`);
  const address = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).contracts[contract] : undefined;
  if (!address) throw new Error(`No address for ${contract} on ${network.name}. Set PROXY.`);
  return address;
}

async function main() {
  const contract = process.env.CONTRACT;
  if (!contract) throw new Error("Set CONTRACT to the contract to upgrade, e.g. NotareumNotaRegistry.");
  const proxy = proxyAddress(contract);
  const [signer] = await ethers.getSigners();
  const factory = await ethers.getContractFactory(contract, signer);

  const current = await upgrades.erc1967.getImplementationAddress(proxy);
  console.log(`${contract} on ${network.name}`);
  console.log("   proxy:                 ", proxy);
  console.log("   current implementation:", current);

  const next = (await upgrades.prepareUpgrade(proxy, factory, { kind: "uups" })) as string;
  console.log("   new implementation:    ", next);
  if (next === current) {
    console.log("\nThe proxy already runs this version.");
    return;
  }

  const init = process.env.CALL
    ? factory.interface.encodeFunctionData(process.env.CALL, JSON.parse(process.env.ARGS ?? "[]"))
    : "0x";
  const target = await ethers.getContractAt("UUPSUpgradeable", proxy, signer);
  const data = target.interface.encodeFunctionData("upgradeToAndCall", [next, init]);

  const managed = await ethers.getContractAt("AccessManagedUpgradeable", proxy);
  const manager = await ethers.getContractAt("NotareumAccessManager", await managed.authority(), signer);
  const selector = target.interface.getFunction("upgradeToAndCall")!.selector;
  const [immediate, delay] = await manager.canCall(signer.address, proxy, selector);

  if (!immediate && delay === 0n) {
    console.log(`\n${signer.address} may not upgrade this contract. The holder of ROLE_UPGRADER must send:`);
    console.log("   to:  ", proxy);
    console.log("   data:", data);
    return;
  }

  if (!immediate) {
    const readyAt = await manager.getSchedule(await manager.hashOperation(signer.address, proxy, data));
    if (readyAt === 0n) {
      await (await manager.schedule(proxy, data, 0)).wait();
      console.log(`\nScheduled. Run the same command again in ${Number(delay) / 3600} hours to execute it.`);
      return;
    }
    const now = BigInt((await ethers.provider.getBlock("latest"))!.timestamp);
    if (now < readyAt) {
      console.log("\nAlready scheduled. It can be executed from", new Date(Number(readyAt) * 1000).toISOString());
      return;
    }
  }

  await (await target.upgradeToAndCall(next, init)).wait();
  if ((await upgrades.erc1967.getImplementationAddress(proxy)) !== next) {
    throw new Error("The upgrade transaction was mined but the proxy still runs the old implementation.");
  }
  console.log("\nUpgraded.");
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
