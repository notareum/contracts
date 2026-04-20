import type { NotareumSlashingManager, NotareumValidatorStaking, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("SlashingManager", function () {
  const BASIC_MIN = parseEther("10000");
  const PROFESSIONAL_MIN = parseEther("50000");
  const ENTERPRISE_MIN = parseEther("250000");
  const INSTITUTIONAL_MIN = parseEther("1000000");

  const BOND_BASIC = parseEther("1000");
  const BOND_ENHANCED = parseEther("5000");
  const BOND_INSTITUTIONAL = parseEther("25000");

  const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";

  async function deployFixture() {
    const [deployer, validator, reporter, arbitrator, innocent] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;
    const amAddr = await accessManager.getAddress();

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(amAddr) as unknown as NotareumNOTAToken;
    const notaAddr = await nota.getAddress();

    const ValidatorStaking = await ethers.getContractFactory("NotareumValidatorStaking");
    const staking = await ValidatorStaking.deploy(notaAddr, amAddr) as unknown as NotareumValidatorStaking;
    const stakingAddr = await staking.getAddress();

    const SlashingManager = await ethers.getContractFactory("NotareumSlashingManager");
    const slashing = await SlashingManager.deploy(
      notaAddr,
      stakingAddr,
      BURN_ADDRESS,
      amAddr
    ) as unknown as NotareumSlashingManager;
    const slashingAddr = await slashing.getAddress();

    // Grant roles
    await accessManager.grantRole(3, deployer.address, 0); // SLASHING_ARBITRATOR
    await accessManager.grantRole(5, deployer.address, 0); // PAUSER
    await accessManager.grantRole(1, deployer.address, 0); // PROTOCOL_ADMIN

    // Wire ValidatorStaking: SlashingManager calls slash() on it
    await accessManager.grantRole(3, slashingAddr, 0);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("slash")!.selector], 3);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(stakingAddr, [staking.interface.getFunction("unpause")!.selector], 5);

    // Wire SlashingManager restricted functions
    await accessManager.setTargetFunctionRole(slashingAddr, [slashing.interface.getFunction("resolveDispute")!.selector], 3);
    await accessManager.setTargetFunctionRole(slashingAddr, [slashing.interface.getFunction("dismissDispute")!.selector], 3);
    await accessManager.setTargetFunctionRole(slashingAddr, [slashing.interface.getFunction("setBurnAddress")!.selector], 1);
    await accessManager.setTargetFunctionRole(slashingAddr, [slashing.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(slashingAddr, [slashing.interface.getFunction("unpause")!.selector], 5);

    // Fund users
    await nota.transfer(validator.address, parseEther("2000000"));
    await nota.transfer(reporter.address, parseEther("100000"));
    await nota.transfer(innocent.address, parseEther("100000"));

    await nota.connect(validator).approve(stakingAddr, ethers.MaxUint256);
    await nota.connect(reporter).approve(slashingAddr, ethers.MaxUint256);
    await nota.connect(innocent).approve(slashingAddr, ethers.MaxUint256);

    // validator stakes BASIC_MIN
    await staking.connect(validator).stake(BASIC_MIN);

    const resourceId = ethers.hexlify(ethers.randomBytes(32));
    const evidence = ethers.toUtf8Bytes("validator did bad thing");

    return {
      slashing,
      staking,
      nota,
      accessManager,
      deployer,
      validator,
      reporter,
      arbitrator,
      innocent,
      resourceId,
      evidence,
    };
  }

  // -------------------------------------------------------------------------
  // reportValidator
  // -------------------------------------------------------------------------
  describe("reportValidator", function () {
    it("reporter posts bond and creates dispute", async function () {
      const { slashing, nota, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      const balBefore = await nota.balanceOf(reporter.address);

      await expect(slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence))
        .to.emit(slashing, "DisputeReported");

      expect(await nota.balanceOf(reporter.address)).to.equal(balBefore - BOND_BASIC);
    });

    it("dispute stored with correct data", async function () {
      const { slashing, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      const tx = await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      await tx.wait();

      const dispute = await slashing.getDispute(1);
      expect(dispute.reporter).to.equal(reporter.address);
      expect(dispute.validator).to.equal(validator.address);
      expect(dispute.status).to.equal(0); // OPEN
      expect(dispute.bondAmount).to.equal(BOND_BASIC);
    });

    it("reverts for non-validator target", async function () {
      const { slashing, reporter, innocent, resourceId, evidence } =
        await loadFixture(deployFixture);

      await expect(
        slashing.connect(reporter).reportValidator(innocent.address, resourceId, evidence)
      ).to.be.revertedWithCustomError(slashing, "NotAValidator");
    });

    it("reverts with empty evidence", async function () {
      const { slashing, reporter, validator, resourceId } = await loadFixture(deployFixture);
      await expect(
        slashing.connect(reporter).reportValidator(validator.address, resourceId, "0x")
      ).to.be.revertedWithCustomError(slashing, "InvalidEvidence");
    });

    it("BASIC tier validator gets BOND_BASIC", async function () {
      const { slashing, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      const dispute = await slashing.getDispute(1);
      expect(dispute.bondAmount).to.equal(BOND_BASIC);
    });

    it("PROFESSIONAL tier validator gets BOND_ENHANCED", async function () {
      const { slashing, staking, nota, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      // Upgrade validator to PROFESSIONAL
      await staking.connect(validator).stake(PROFESSIONAL_MIN - BASIC_MIN);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      const dispute = await slashing.getDispute(1);
      expect(dispute.bondAmount).to.equal(BOND_ENHANCED);
    });

    it("INSTITUTIONAL tier validator gets BOND_INSTITUTIONAL", async function () {
      const { slashing, staking, nota, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      await staking.connect(validator).stake(INSTITUTIONAL_MIN - BASIC_MIN);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      const dispute = await slashing.getDispute(1);
      expect(dispute.bondAmount).to.equal(BOND_INSTITUTIONAL);
    });
  });

  // -------------------------------------------------------------------------
  // resolveDispute
  // -------------------------------------------------------------------------
  describe("resolveDispute -- guilty", function () {
    async function withOpenDispute() {
      const base = await deployFixture();
      const { slashing, reporter, validator, resourceId, evidence } = base;
      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      return { ...base, disputeId: 1n };
    }

    it("guilty: slashes validator, burns tokens, returns bond + reward to reporter", async function () {
      const { slashing, staking, nota, reporter, validator, deployer, disputeId } =
        await loadFixture(withOpenDispute);

      const infoBefore = await staking.getValidatorInfo(validator.address);
      const reporterBalBefore = await nota.balanceOf(reporter.address);

      await expect(slashing.resolveDispute(disputeId, true))
        .to.emit(slashing, "DisputeResolved");

      const infoAfter = await staking.getValidatorInfo(validator.address);
      expect(infoAfter.stakedAmount).to.be.lt(infoBefore.stakedAmount);

      const reporterBalAfter = await nota.balanceOf(reporter.address);
      expect(reporterBalAfter).to.be.gt(reporterBalBefore); // bond returned + reward
    });

    it("guilty: changes dispute status to RESOLVED_GUILTY", async function () {
      const { slashing, disputeId } = await loadFixture(withOpenDispute);
      await slashing.resolveDispute(disputeId, true);
      const dispute = await slashing.getDispute(disputeId);
      expect(dispute.status).to.equal(1); // RESOLVED_GUILTY
    });

    it("tokens are burned on guilty verdict", async function () {
      const { slashing, nota, validator, disputeId } = await loadFixture(withOpenDispute);
      const burnBalBefore = await nota.balanceOf(BURN_ADDRESS);
      await slashing.resolveDispute(disputeId, true);
      expect(await nota.balanceOf(BURN_ADDRESS)).to.be.gt(burnBalBefore);
    });
  });

  describe("resolveDispute -- innocent", function () {
    async function withOpenDispute() {
      const base = await deployFixture();
      const { slashing, reporter, validator, resourceId, evidence } = base;
      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      return { ...base, disputeId: 1n };
    }

    it("innocent: burns reporter bond, changes status to RESOLVED_INNOCENT", async function () {
      const { slashing, nota, reporter, disputeId } = await loadFixture(withOpenDispute);
      const burnBalBefore = await nota.balanceOf(BURN_ADDRESS);
      const reporterBalBefore = await nota.balanceOf(reporter.address);

      await slashing.resolveDispute(disputeId, false);

      const dispute = await slashing.getDispute(disputeId);
      expect(dispute.status).to.equal(2); // RESOLVED_INNOCENT

      expect(await nota.balanceOf(BURN_ADDRESS)).to.equal(burnBalBefore + BOND_BASIC);
      expect(await nota.balanceOf(reporter.address)).to.equal(reporterBalBefore); // no refund
    });
  });

  // -------------------------------------------------------------------------
  // dismissDispute
  // -------------------------------------------------------------------------
  describe("dismissDispute", function () {
    it("dismisses dispute and returns bond to reporter", async function () {
      const { slashing, nota, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      const reporterBalBefore = await nota.balanceOf(reporter.address);

      await expect(slashing.dismissDispute(1))
        .to.emit(slashing, "DisputeDismissed")
        .withArgs(1);

      expect(await nota.balanceOf(reporter.address)).to.equal(reporterBalBefore + BOND_BASIC);

      const dispute = await slashing.getDispute(1);
      expect(dispute.status).to.equal(3); // DISMISSED
    });
  });

  // -------------------------------------------------------------------------
  // Access Control
  // -------------------------------------------------------------------------
  describe("Access control", function () {
    it("only authorized arbitrator can resolveDispute", async function () {
      const { slashing, reporter, validator, resourceId, evidence, innocent } =
        await loadFixture(deployFixture);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      await expect(slashing.connect(innocent).resolveDispute(1, true))
        .to.be.revertedWithCustomError(slashing, "AccessManagedUnauthorized");
    });

    it("cannot resolve already-resolved dispute", async function () {
      const { slashing, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);

      await slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence);
      await slashing.resolveDispute(1, false);
      await expect(slashing.resolveDispute(1, false))
        .to.be.revertedWithCustomError(slashing, "DisputeAlreadyResolved");
    });

    it("resolveDispute on non-existent dispute reverts", async function () {
      const { slashing } = await loadFixture(deployFixture);
      await expect(slashing.resolveDispute(999, true))
        .to.be.revertedWithCustomError(slashing, "DisputeNotFound");
    });
  });

  // -------------------------------------------------------------------------
  // setBurnAddress
  // -------------------------------------------------------------------------
  describe("setBurnAddress", function () {
    it("authorized can update burn address", async function () {
      const { slashing, innocent } = await loadFixture(deployFixture);
      await expect(slashing.setBurnAddress(innocent.address))
        .to.emit(slashing, "BurnAddressUpdated")
        .withArgs(innocent.address);
    });

    it("unauthorized cannot update burn address", async function () {
      const { slashing, innocent } = await loadFixture(deployFixture);
      await expect(slashing.connect(innocent).setBurnAddress(innocent.address))
        .to.be.revertedWithCustomError(slashing, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { slashing } = await loadFixture(deployFixture);
      await expect(slashing.pause()).to.emit(slashing, "ContractPaused");
      await expect(slashing.unpause()).to.emit(slashing, "ContractUnpaused");
    });

    it("reportValidator reverts when paused", async function () {
      const { slashing, reporter, validator, resourceId, evidence } =
        await loadFixture(deployFixture);
      await slashing.pause();
      await expect(
        slashing.connect(reporter).reportValidator(validator.address, resourceId, evidence)
      ).to.be.revertedWithCustomError(slashing, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { slashing, reporter } = await loadFixture(deployFixture);
      await expect(slashing.connect(reporter).pause())
        .to.be.revertedWithCustomError(slashing, "AccessManagedUnauthorized");
    });
  });
});
