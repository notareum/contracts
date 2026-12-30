import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";
import type {
  MockFeeManagerV2,
  MockNotaRegistryV2,
  NotareumFeeManager,
  NotareumNOTAToken,
  NotareumSlashingManager,
  NotareumValidatorStaking,
  NotareumVeNOTA,
  NotareumVerificationEngine,
  UUPSUpgradeable,
} from "../typechain-types";
import {
  DAY,
  Level,
  ROLE,
  ResourceType,
  Status,
  addressContent,
  deployRegistryFixture,
  mintNota,
  resourceIdOf,
  signNota,
  toStruct,
} from "./helpers/nota";
import { deployProxy } from "./helpers/deploy";

const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const UPGRADE_DELAY = 7 * DAY;

/** The contracts that run behind a proxy. */
const UPGRADEABLE = [
  "NotareumNOTAToken",
  "NotareumVeNOTA",
  "NotareumValidatorStaking",
  "NotareumNotaRegistry",
  "NotareumFeeManager",
  "NotareumSlashingManager",
  "NotareumVerificationEngine",
] as const;
type Name = (typeof UPGRADEABLE)[number];

describe("Upgrades", function () {
  /** The whole protocol, wired by `configureAllPermissions` as scripts/deploy-all.ts does. */
  async function protocolFixture() {
    const ctx = await deployRegistryFixture();
    const { accessManager, nota, registry, deployer } = ctx;
    const [, , , , , , , upgrader, treasury, v1, v2, v3] = await ethers.getSigners();
    const validators = [v1, v2, v3];

    const authority = await accessManager.getAddress();
    const notaAddr = await nota.getAddress();
    const registryAddr = await registry.getAddress();

    const veNota = await deployProxy<NotareumVeNOTA>("NotareumVeNOTA", [notaAddr, authority]);
    const staking = await deployProxy<NotareumValidatorStaking>("NotareumValidatorStaking", [notaAddr, authority]);
    const stakingAddr = await staking.getAddress();
    const feeManager = await deployProxy<NotareumFeeManager>("NotareumFeeManager", [
      notaAddr,
      BURN_ADDRESS,
      treasury.address,
      authority,
    ]);
    const feeManagerAddr = await feeManager.getAddress();
    const slashing = await deployProxy<NotareumSlashingManager>("NotareumSlashingManager", [
      notaAddr,
      stakingAddr,
      BURN_ADDRESS,
      authority,
    ]);
    const engine = await deployProxy<NotareumVerificationEngine>("NotareumVerificationEngine", [
      notaAddr,
      registryAddr,
      stakingAddr,
      feeManagerAddr,
      authority,
    ]);

    await accessManager.configureAllPermissions(
      notaAddr,
      await veNota.getAddress(),
      stakingAddr,
      registryAddr,
      await engine.getAddress(),
      await slashing.getAddress(),
      feeManagerAddr,
    );
    await accessManager.grantRole(ROLE.OPERATOR, await engine.getAddress(), 0);
    await accessManager.grantRole(ROLE.SLASHING_ARBITRATOR, await slashing.getAddress(), 0);
    await accessManager.grantRole(ROLE.UPGRADER, upgrader.address, 0);

    for (const v of validators) {
      await nota.transfer(v.address, parseEther("10000"));
      await nota.connect(v).approve(stakingAddr, ethers.MaxUint256);
      await staking.connect(v).stake(parseEther("10000"));
    }

    const proxies: Record<Name, UUPSUpgradeable> = {
      NotareumNOTAToken: nota as unknown as UUPSUpgradeable,
      NotareumVeNOTA: veNota as unknown as UUPSUpgradeable,
      NotareumValidatorStaking: staking as unknown as UUPSUpgradeable,
      NotareumNotaRegistry: registry as unknown as UUPSUpgradeable,
      NotareumFeeManager: feeManager as unknown as UUPSUpgradeable,
      NotareumSlashingManager: slashing as unknown as UUPSUpgradeable,
      NotareumVerificationEngine: engine as unknown as UUPSUpgradeable,
    };

    return { ...ctx, veNota, staking, feeManager, slashing, engine, proxies, upgrader, treasury, validators, deployer };
  }

  async function newImplementation(name: string): Promise<string> {
    const implementation = await (await ethers.getContractFactory(name)).deploy();
    return implementation.getAddress();
  }

  const implementationOf = async (proxy: UUPSUpgradeable) =>
    upgrades.erc1967.getImplementationAddress(await proxy.getAddress());

  // -------------------------------------------------------------------------
  // Every upgradeable contract
  // -------------------------------------------------------------------------
  for (const name of UPGRADEABLE) {
    describe(name, function () {
      const zeroArgs = (count: number, types: readonly { type: string }[]) =>
        types.slice(0, count).map((t) => (t.type === "address" ? BURN_ADDRESS : 0));

      it("cannot be initialized twice, nor on the implementation itself", async function () {
        const { proxies } = await loadFixture(protocolFixture);
        const factory = await ethers.getContractFactory(name);
        const inputs = factory.interface.getFunction("initialize")!.inputs;
        const args = zeroArgs(inputs.length, inputs);

        for (const address of [await proxies[name].getAddress(), await implementationOf(proxies[name])]) {
          const contract = await ethers.getContractAt(name, address);
          await expect(contract.getFunction("initialize")(...args)).to.be.revertedWithCustomError(
            contract,
            "InvalidInitialization",
          );
        }
      });

      it("is upgraded by ROLE_UPGRADER and by nobody else", async function () {
        const { accessManager, proxies, deployer, upgrader, outsider } = await loadFixture(protocolFixture);
        const proxy = proxies[name];
        const next = await newImplementation(name);

        // The deployer holds ROLE_ADMIN, ROLE_PROTOCOL_ADMIN, ROLE_PAUSER and ROLE_OPERATOR.
        await accessManager.grantRole(ROLE.FEE_MANAGER, deployer.address, 0);
        await accessManager.grantRole(ROLE.TREASURY, deployer.address, 0);
        await accessManager.grantRole(ROLE.SLASHING_ARBITRATOR, deployer.address, 0);
        for (const account of [deployer, outsider]) {
          await expect(proxy.connect(account).upgradeToAndCall(next, "0x"))
            .to.be.revertedWithCustomError(proxy, "AccessManagedUnauthorized")
            .withArgs(account.address);
        }

        await expect(proxy.connect(upgrader).upgradeToAndCall(next, "0x"))
          .to.emit(proxy, "Upgraded")
          .withArgs(next);
        expect(await implementationOf(proxy)).to.equal(next);
      });

      it("refuses an implementation that could not be upgraded again", async function () {
        const { gate, proxies, upgrader } = await loadFixture(protocolFixture);
        const proxy = proxies[name].connect(upgrader);
        await expect(proxy.upgradeToAndCall(await gate.getAddress(), "0x")).to.be.revertedWithCustomError(
          proxy,
          "ERC1967InvalidImplementation",
        );
      });

      it("can be upgraded while paused, and stays paused", async function () {
        const { proxies, deployer, upgrader } = await loadFixture(protocolFixture);
        const contract = await ethers.getContractAt(name, await proxies[name].getAddress(), deployer);
        await contract.getFunction("pause")();
        await proxies[name].connect(upgrader).upgradeToAndCall(await newImplementation(name), "0x");
        expect(await contract.getFunction("paused")()).to.equal(true);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Who may upgrade, and when
  // -------------------------------------------------------------------------
  describe("Authorization", function () {
    it("only the admin can upgrade before permissions are configured", async function () {
      const { accessManager, nota, deployer, upgrader, treasury } = await loadFixture(protocolFixture);
      const fresh = await deployProxy<NotareumFeeManager>("NotareumFeeManager", [
        await nota.getAddress(),
        BURN_ADDRESS,
        treasury.address,
        await accessManager.getAddress(),
      ]);
      const next = await newImplementation("NotareumFeeManager");
      await expect(fresh.connect(upgrader).upgradeToAndCall(next, "0x")).to.be.revertedWithCustomError(
        fresh,
        "AccessManagedUnauthorized",
      );
      await expect(fresh.connect(deployer).upgradeToAndCall(next, "0x")).to.emit(fresh, "Upgraded");
    });

    it("an upgrader with an execution delay must announce an upgrade and wait", async function () {
      const { accessManager, registry, outsider: delayed } = await loadFixture(protocolFixture);
      await accessManager.grantRole(ROLE.UPGRADER, delayed.address, UPGRADE_DELAY);
      const target = await registry.getAddress();
      const next = await newImplementation("NotareumNotaRegistry");
      const data = registry.interface.encodeFunctionData("upgradeToAndCall", [next, "0x"]);

      await expect(registry.connect(delayed).upgradeToAndCall(next, "0x")).to.be.revertedWithCustomError(
        accessManager,
        "AccessManagerNotScheduled",
      );

      await expect(accessManager.connect(delayed).schedule(target, data, 0)).to.emit(
        accessManager,
        "OperationScheduled",
      );
      await expect(registry.connect(delayed).upgradeToAndCall(next, "0x")).to.be.revertedWithCustomError(
        accessManager,
        "AccessManagerNotReady",
      );

      await time.increase(UPGRADE_DELAY);
      await expect(registry.connect(delayed).upgradeToAndCall(next, "0x"))
        .to.emit(registry, "Upgraded")
        .withArgs(next);
    });

    it("the admin can cancel an announced upgrade", async function () {
      const { accessManager, registry, deployer, outsider: delayed } = await loadFixture(protocolFixture);
      await accessManager.grantRole(ROLE.UPGRADER, delayed.address, UPGRADE_DELAY);
      const target = await registry.getAddress();
      const next = await newImplementation("NotareumNotaRegistry");
      const data = registry.interface.encodeFunctionData("upgradeToAndCall", [next, "0x"]);

      await accessManager.connect(delayed).schedule(target, data, 0);
      await accessManager.connect(deployer).cancel(delayed.address, target, data);
      await time.increase(UPGRADE_DELAY);
      await expect(registry.connect(delayed).upgradeToAndCall(next, "0x")).to.be.revertedWithCustomError(
        accessManager,
        "AccessManagerNotScheduled",
      );
    });
  });

  // -------------------------------------------------------------------------
  // What an upgrade must not change
  // -------------------------------------------------------------------------
  describe("Registry", function () {
    it("keeps every file, its identity and its history", async function () {
      const ctx = await loadFixture(protocolFixture);
      const { registry, upgrader, alice, bob } = ctx;
      const resourceId = resourceIdOf(ResourceType.ADDRESS, 1, alice.address);

      const content = await addressContent(alice.address);
      content.resource.alias = "alice.nota";
      const { notaId } = await mintNota(registry, alice, content);
      await registry.setStatus(notaId, Status.PENDING);
      await registry.setVerified(notaId, Level.ENHANCED);
      await registry.setMintFee(parseEther("1"));

      // Signed before the upgrade, submitted after it.
      const pending = await addressContent(bob.address);
      const signature = await signNota(bob, ctx.domain, pending);

      const recordBefore = await registry.getNota(notaId);
      const separatorBefore = await registry.domainSeparator();

      const v2 = (await upgrades.upgradeProxy(
        await registry.getAddress(),
        await ethers.getContractFactory("MockNotaRegistryV2", upgrader),
      )) as unknown as MockNotaRegistryV2;

      expect(await v2.version()).to.equal(2);
      expect(await v2.getAddress()).to.equal(await registry.getAddress());
      expect(await registry.domainSeparator()).to.equal(separatorBefore);
      expect(await registry.hashNota(toStruct(content))).to.equal(notaId);
      expect(await registry.getNota(notaId)).to.deep.equal(recordBefore);
      expect(await registry.canonicalOf(resourceId)).to.equal(notaId);
      expect(await registry.resolveAlias("alice.nota")).to.equal(notaId);
      expect(await registry.mintFee()).to.equal(parseEther("1"));
      expect(await registry.conformanceGate()).to.equal(await ctx.gate.getAddress());

      await expect(registry.connect(bob).mint(toStruct(pending), "0x", signature)).to.emit(registry, "NotaMinted");

      const successor = await addressContent(alice.address);
      successor.supersedes = notaId;
      successor.resource.name = "Next version";
      const next = await mintNota(registry, alice, successor);
      expect((await registry.getNota(notaId)).supersededBy).to.equal(next.notaId);
    });
  });

  describe("FeeManager", function () {
    it("keeps its accounting and runs a new version's initializer once", async function () {
      const { feeManager, nota, deployer, alice, upgrader, validators, treasury } = await loadFixture(protocolFixture);
      const address = await feeManager.getAddress();
      await nota.connect(alice).approve(address, ethers.MaxUint256);
      await feeManager.connect(deployer).setBurnRate(500);
      await feeManager.collectFee(alice.address, parseEther("100"), 0);
      await feeManager.distributeFees([validators[0].address]);
      await feeManager.collectFee(alice.address, parseEther("40"), 1);

      const v2 = (await upgrades.upgradeProxy(address, await ethers.getContractFactory("MockFeeManagerV2", upgrader), {
        call: { fn: "initializeV2", args: [parseEther("10")] },
      })) as unknown as MockFeeManagerV2;

      expect(await v2.minimumDistribution()).to.equal(parseEther("10"));
      expect(await v2.nota()).to.equal(await nota.getAddress());
      expect(await v2.treasury()).to.equal(treasury.address);
      expect(await v2.burnRate()).to.equal(500);
      expect(await v2.pendingFees()).to.equal(parseEther("40"));
      expect(await v2.feesCollectedByType(1)).to.equal(parseEther("40"));
      expect(await v2.pendingReward(validators[0].address)).to.equal(parseEther("75"));
      await expect(v2.initializeV2(1)).to.be.revertedWithCustomError(v2, "InvalidInitialization");

      await expect(v2.connect(validators[0]).claimReward()).to.changeTokenBalance(
        nota,
        validators[0],
        parseEther("75"),
      );
    });
  });

  describe("Whole protocol", function () {
    it("finishes everything that was in flight when all seven contracts were upgraded", async function () {
      const ctx = await loadFixture(protocolFixture);
      const { nota, veNota, staking, registry, slashing, engine, proxies } = ctx;
      const { deployer, alice, bob, upgrader, validators } = ctx;

      // Votes and an allowance on the token
      await nota.connect(alice).delegate(alice.address);
      // A lock
      await nota.connect(alice).approve(await veNota.getAddress(), ethers.MaxUint256);
      await veNota.connect(alice).createLock(parseEther("500"), 91 * DAY);
      // A verification request with two of three votes
      await nota.connect(alice).approve(await engine.getAddress(), ethers.MaxUint256);
      const { notaId } = await mintNota(registry, alice, await addressContent(alice.address));
      await engine.connect(alice).requestVerification(notaId, Level.BASIC);
      await engine.connect(validators[0]).submitAttestation(notaId, true);
      await engine.connect(validators[1]).submitAttestation(notaId, true);
      // An open dispute
      await nota.connect(bob).approve(await slashing.getAddress(), ethers.MaxUint256);
      await slashing.connect(bob).reportValidator(validators[0].address, ethers.ZeroHash, "0x01");
      // A stake that is unbonding
      await staking.connect(validators[1]).requestUnstake(parseEther("10000"));

      const votes = await nota.getVotes(alice.address);
      const supply = await nota.totalSupply();
      const permitDomain = await nota.eip712Domain();
      const lock = await veNota.lockInfo(0);

      for (const name of UPGRADEABLE) {
        await proxies[name].connect(upgrader).upgradeToAndCall(await newImplementation(name), "0x");
      }

      expect(await nota.getVotes(alice.address)).to.equal(votes);
      expect(await nota.totalSupply()).to.equal(supply);
      expect(await nota.eip712Domain()).to.deep.equal(permitDomain);
      expect(await veNota.lockInfo(0)).to.deep.equal(lock);
      expect(await veNota.name()).to.equal("Notareum Vote-Escrow");

      // The third vote reaches the quorum.
      await engine.connect(validators[2]).submitAttestation(notaId, true);
      expect((await registry.getNota(notaId)).status).to.equal(Status.VERIFIED);

      // A guilty verdict slashes 25% of a BASIC stake, across two upgraded contracts.
      await ctx.accessManager.grantRole(ROLE.SLASHING_ARBITRATOR, deployer.address, 0);
      await slashing.connect(deployer).resolveDispute(1, true);
      expect((await staking.getValidatorInfo(validators[0].address)).stakedAmount).to.equal(parseEther("7500"));

      // The unstaked validator and the locker get their NOTA back.
      await time.increase(91 * DAY);
      await expect(staking.connect(validators[1]).completeUnstake()).to.changeTokenBalance(
        nota,
        validators[1],
        parseEther("10000"),
      );
      await expect(veNota.connect(alice).withdraw(0)).to.changeTokenBalance(nota, alice, parseEther("500"));
    });
  });
});
