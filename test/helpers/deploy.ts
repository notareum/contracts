import { ethers, upgrades } from "hardhat";

/**
 * Deploys a protocol contract the way it runs in production: an implementation behind an
 * ERC-1967 proxy, initialized in the same transaction. The plugin refuses an
 * implementation that is not upgrade safe. Returns the contract at the proxy's address.
 */
export async function deployProxy<T>(name: string, args: unknown[]): Promise<T> {
  const factory = await ethers.getContractFactory(name);
  const proxy = await upgrades.deployProxy(factory, args, { kind: "uups" });
  await proxy.waitForDeployment();
  return proxy as unknown as T;
}
