import type { NotareumVerificationEngine, NotareumNotaRegistry, NotareumValidatorStaking, NotareumFeeManager, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("VerificationEngine", function () {
  const BASIC_MIN = parseEther("10000");
  const FEE_BASIC = parseEther("100");
  const FEE_ENHANCED = parseEther("500");
  const FEE_INSTITUTIONAL = parseEther("2000");
  const QUORUM_BASIC = 3;
  const QUORUM_ENHANCED = 7;
  const QUORUM_INSTITUTIONAL = 15;

  // ResourceType.ADDRESS = 0
  const ResourceType = { ADDRESS: 0 };

  async function deployFixture() {
    const signers = await ethers.getSigners();
    const [deployer, requester, feeManagerAddr, ...validators] = signers;

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;
    const amAddr = await accessManager.getAddress();

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(amAddr) as unknown as NotareumNOTAToken;
    const notaAddr = await nota.getAddress();

    const ValidatorStaking = await ethers.getContractFactory("NotareumValidatorStaking");
    const staking = await ValidatorStaking.deploy(notaAddr, amAddr) as unknown as NotareumValidatorStaking;
    const stakingAddr = await staking.getAddress();

    const NotaRegistry = await ethers.getContractFactory("NotareumNotaRegistry");
    const registry = await NotaRegistry.deploy(notaAddr, parseEther("100"), deployer.address, amAddr) as unknown as NotareumNotaRegistry;
    const registryAddr = await registry.getAddress();

    const VerificationEngine = await ethers.getContractFactory("NotareumVerificationEngine");
    const engine = await VerificationEngine.deploy(
      notaAddr,
      registryAddr,
      stakingAddr,
      feeManagerAddr.address, // feeManager placeholder
      amAddr
    ) as unknown as NotareumVerificationEngine;
    const engineAddr = await engine.getAddress();

    // Grant deployer all roles needed for tests
    await accessManager.grantRole(6, deployer.address, 0);  // OPERATOR
    await accessManager.grantRole(5, deployer.address, 0);  // PAUSER

    // Wire ValidatorStaking functions
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("recordVerification")!.selector], 6);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("accrueRewards")!.selector], 6);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("unpause")!.selector], 5);

    // Wire NotaRegistry: setVerificationStatus must be callable by VerificationEngine
    // Grant engine OPERATOR role capability
    await accessManager.grantRole(6, engineAddr, 0);
    await accessManager.setTargetFunctionRole(registryAddr, [registry.interface.getFunction("setVerificationStatus")!.selector], 6);
    await accessManager.setTargetFunctionRole(registryAddr, [registry.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(registryAddr, [registry.interface.getFunction("unpause")!.selector], 5);

    // Wire engine pause
    await accessManager.setTargetFunctionRole(engineAddr, [engine.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(engineAddr, [engine.interface.getFunction("unpause")!.selector], 5);
    await accessManager.setTargetFunctionRole(engineAddr, [engine.interface.getFunction("setFeeManager")!.selector], 1);
    await accessManager.grantRole(1, deployer.address, 0);

    // Wire staking: engine needs to call recordVerification
    await accessManager.grantRole(6, engineAddr, 0);

    // Fund all validators and requester
    const amount = parseEther("2000000");
    for (const v of validators.slice(0, 20)) {
      await nota.transfer(v.address, amount);
      await nota.connect(v).approve(stakingAddr, ethers.MaxUint256);
      await staking.connect(v).stake(BASIC_MIN);
    }

    await nota.transfer(requester.address, parseEther("10000"));
    await nota.connect(requester).approve(engineAddr, ethers.MaxUint256);

    // Register a resource for testing
    const identifier = ethers.toUtf8Bytes("test-resource");
    const proof = ethers.hexlify(ethers.randomBytes(32));
    await nota.connect(requester).approve(registryAddr, ethers.MaxUint256);
    await registry.connect(requester).register(ResourceType.ADDRESS, 1n, identifier, proof, "");
    const resourceId = await registry.computeResourceId(ResourceType.ADDRESS, 1n, identifier);

    return {
      engine,
      registry,
      staking,
      nota,
      accessManager,
      deployer,
      requester,
      validators: validators.slice(0, 20),
      resourceId,
    };
  }

  // -------------------------------------------------------------------------
  // requestVerification
  // -------------------------------------------------------------------------
  describe("requestVerification", function () {
    it("pays fee and sets status to PENDING", async function () {
      const { engine, registry, nota, requester, resourceId } = await loadFixture(deployFixture);
      const balBefore = await nota.balanceOf(requester.address);

      await expect(engine.connect(requester).requestVerification(resourceId, 0)) // BASIC
        .to.emit(engine, "VerificationRequested");

      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_BASIC);

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(1); // PENDING
    });

    it("reverts on unknown resource", async function () {
      const { engine, requester } = await loadFixture(deployFixture);
      await expect(
        engine.connect(requester).requestVerification(ethers.hexlify(ethers.randomBytes(32)), 0)
      ).to.be.revertedWithCustomError(engine, "ResourceNotFound");
    });

    it("reverts if already pending", async function () {
      const { engine, requester, resourceId } = await loadFixture(deployFixture);
      await engine.connect(requester).requestVerification(resourceId, 0);
      await expect(engine.connect(requester).requestVerification(resourceId, 0))
        .to.be.revertedWithCustomError(engine, "AlreadyPendingVerification");
    });

    it("charges correct fee per level", async function () {
      const { engine, registry, nota, requester, deployer } = await loadFixture(deployFixture);

      // Register a fresh resource for ENHANCED
      const id2 = ethers.toUtf8Bytes("enhanced-resource");
      await nota.connect(requester).approve(await registry.getAddress(), ethers.MaxUint256);
      await registry.connect(requester).register(ResourceType.ADDRESS, 2n, id2, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId2 = await registry.computeResourceId(ResourceType.ADDRESS, 2n, id2);

      const balBefore = await nota.balanceOf(requester.address);
      await engine.connect(requester).requestVerification(resourceId2, 1); // ENHANCED
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_ENHANCED);
    });
  });

  // -------------------------------------------------------------------------
  // submitAttestation
  // -------------------------------------------------------------------------
  describe("submitAttestation", function () {
    async function withPendingRequest() {
      const base = await deployFixture();
      const { engine, requester, resourceId } = base;
      await engine.connect(requester).requestVerification(resourceId, 0); // BASIC
      return base;
    }

    it("only staked validators can attest", async function () {
      const { engine, deployer, resourceId } = await loadFixture(withPendingRequest);
      // deployer is not a validator
      await expect(engine.connect(deployer).submitAttestation(resourceId, true))
        .to.be.revertedWithCustomError(engine, "NotAValidator");
    });

    it("prevents double voting", async function () {
      const { engine, validators, resourceId } = await loadFixture(withPendingRequest);
      await engine.connect(validators[0]).submitAttestation(resourceId, true);
      await expect(engine.connect(validators[0]).submitAttestation(resourceId, true))
        .to.be.revertedWithCustomError(engine, "AlreadyVoted");
    });

    it("emits AttestationSubmitted", async function () {
      const { engine, validators, resourceId } = await loadFixture(withPendingRequest);
      await expect(engine.connect(validators[0]).submitAttestation(resourceId, true))
        .to.emit(engine, "AttestationSubmitted")
        .withArgs((v: bigint) => v > 0n, validators[0].address, true);
    });
  });

  // -------------------------------------------------------------------------
  // Quorum and consensus
  // -------------------------------------------------------------------------
  describe("Quorum -- BASIC (3 approvals, 67%)", function () {
    it("resolves VERIFIED when quorum reached with all approvals", async function () {
      const { engine, registry, nota, requester, validators, resourceId } = await loadFixture(deployFixture);

      await engine.connect(requester).requestVerification(resourceId, 0); // BASIC

      for (let i = 0; i < QUORUM_BASIC; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, true);
      }

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(2); // VERIFIED
    });

    it("resolves UNVERIFIED when majority rejects (2 reject, 1 approve)", async function () {
      const { engine, registry, requester, validators, resourceId } = await loadFixture(deployFixture);

      await engine.connect(requester).requestVerification(resourceId, 0); // BASIC
      // 1 approve, 2 reject = 33% approval < 67%
      await engine.connect(validators[0]).submitAttestation(resourceId, true);
      await engine.connect(validators[1]).submitAttestation(resourceId, false);
      await engine.connect(validators[2]).submitAttestation(resourceId, false);

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(0); // UNVERIFIED
    });

    it("partial refund to requester on rejection", async function () {
      const { engine, nota, requester, validators, resourceId } = await loadFixture(deployFixture);
      const balBefore = await nota.balanceOf(requester.address);
      await engine.connect(requester).requestVerification(resourceId, 0);

      await engine.connect(validators[0]).submitAttestation(resourceId, true);
      await engine.connect(validators[1]).submitAttestation(resourceId, false);
      await engine.connect(validators[2]).submitAttestation(resourceId, false);

      const balAfter = await nota.balanceOf(requester.address);
      // 50% refund of FEE_BASIC
      const refund = FEE_BASIC / 2n;
      expect(balAfter).to.equal(balBefore - FEE_BASIC + refund);
    });
  });

  describe("Quorum -- ENHANCED (7 attestations, 75%)", function () {
    async function withEnhancedRequest() {
      const base = await deployFixture();
      const { engine, registry, nota, requester } = base;

      // Register a resource for ENHANCED
      const id = ethers.toUtf8Bytes("enhanced-res-quorum");
      await nota.connect(requester).approve(await registry.getAddress(), ethers.MaxUint256);
      await registry.connect(requester).register(ResourceType.ADDRESS, 5n, id, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId2 = await registry.computeResourceId(ResourceType.ADDRESS, 5n, id);

      await engine.connect(requester).requestVerification(resourceId2, 1); // ENHANCED
      return { ...base, resourceId: resourceId2 };
    }

    it("resolves VERIFIED with 6 approvals out of 7 (>75%)", async function () {
      const { engine, registry, validators, resourceId } = await loadFixture(withEnhancedRequest);
      // 6 approve, 1 reject = 85.7%
      for (let i = 0; i < 6; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, true);
      }
      await engine.connect(validators[6]).submitAttestation(resourceId, false);

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(2); // VERIFIED
    });

    it("resolves UNVERIFIED when approval < 75%", async function () {
      const { engine, registry, validators, resourceId } = await loadFixture(withEnhancedRequest);
      // 5 approve, 2 reject = 71.4%
      for (let i = 0; i < 5; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, true);
      }
      await engine.connect(validators[5]).submitAttestation(resourceId, false);
      await engine.connect(validators[6]).submitAttestation(resourceId, false);

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(0); // UNVERIFIED
    });
  });

  describe("Quorum -- INSTITUTIONAL (15 attestations, 75%)", function () {
    async function withInstitutionalRequest() {
      const base = await deployFixture();
      const { engine, registry, nota, requester } = base;

      const id = ethers.toUtf8Bytes("institutional-res-quorum");
      await nota.connect(requester).approve(await registry.getAddress(), ethers.MaxUint256);
      await registry.connect(requester).register(ResourceType.ADDRESS, 9n, id, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId2 = await registry.computeResourceId(ResourceType.ADDRESS, 9n, id);

      // Approve large enough for INSTITUTIONAL fee
      await nota.connect(requester).approve(await engine.getAddress(), ethers.MaxUint256);
      await engine.connect(requester).requestVerification(resourceId2, 2); // INSTITUTIONAL
      return { ...base, resourceId: resourceId2 };
    }

    it("resolves VERIFIED with 12 approvals out of 15 (80%)", async function () {
      const { engine, registry, validators, resourceId } = await loadFixture(withInstitutionalRequest);
      for (let i = 0; i < 12; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, true);
      }
      for (let i = 12; i < 15; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, false);
      }

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(2); // VERIFIED
    });

    it("does not resolve before quorum of 15", async function () {
      const { engine, registry, validators, resourceId } = await loadFixture(withInstitutionalRequest);
      for (let i = 0; i < 14; i++) {
        await engine.connect(validators[i]).submitAttestation(resourceId, true);
      }

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(1); // still PENDING
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { engine } = await loadFixture(deployFixture);
      await expect(engine.pause()).to.emit(engine, "ContractPaused");
      await expect(engine.unpause()).to.emit(engine, "ContractUnpaused");
    });

    it("requestVerification reverts when paused", async function () {
      const { engine, requester, resourceId } = await loadFixture(deployFixture);
      await engine.pause();
      await expect(engine.connect(requester).requestVerification(resourceId, 0))
        .to.be.revertedWithCustomError(engine, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { engine, requester } = await loadFixture(deployFixture);
      await expect(engine.connect(requester).pause())
        .to.be.revertedWithCustomError(engine, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // setFeeManager
  // -------------------------------------------------------------------------
  describe("setFeeManager", function () {
    it("authorized can update feeManager", async function () {
      const { engine, validators } = await loadFixture(deployFixture);
      await expect(engine.setFeeManager(validators[0].address))
        .to.emit(engine, "FeeManagerUpdated")
        .withArgs(validators[0].address);
    });

    it("unauthorized cannot update feeManager", async function () {
      const { engine, requester, validators } = await loadFixture(deployFixture);
      await expect(engine.connect(requester).setFeeManager(validators[0].address))
        .to.be.revertedWithCustomError(engine, "AccessManagedUnauthorized");
    });
  });
});
