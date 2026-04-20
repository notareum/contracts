import type { NotareumValidatorStaking, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("ValidatorStaking", function () {
  const BASIC_MIN         = parseEther("10000");
  const PROFESSIONAL_MIN  = parseEther("50000");
  const ENTERPRISE_MIN    = parseEther("250000");
  const INSTITUTIONAL_MIN = parseEther("1000000");
  const UNBONDING_PERIOD  = 14 * 24 * 3600;

  async function deployFixture() {
    const [deployer, validator1, validator2, slasher] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(await accessManager.getAddress()) as unknown as NotareumNOTAToken;

    const ValidatorStaking = await ethers.getContractFactory("NotareumValidatorStaking");
    const staking = await ValidatorStaking.deploy(
      await nota.getAddress(),
      await accessManager.getAddress()
    ) as unknown as NotareumValidatorStaking;

    // Give validators tokens
    await nota.transfer(validator1.address, parseEther("2000000"));
    await nota.transfer(validator2.address, parseEther("2000000"));
    await nota.transfer(slasher.address, parseEther("100000"));

    await nota.connect(validator1).approve(await staking.getAddress(), ethers.MaxUint256);
    await nota.connect(validator2).approve(await staking.getAddress(), ethers.MaxUint256);

    // Grant deployer ROLE_SLASHING_ARBITRATOR (role 3) and ROLE_OPERATOR (role 6)
    // so we can call slash/accrueRewards/recordVerification directly
    await accessManager.grantRole(3, deployer.address, 0);
    await accessManager.grantRole(6, deployer.address, 0);

    // Wire staking functions
    const stakingAddr = await staking.getAddress();
    await accessManager.setTargetFunctionRole(
      stakingAddr,
      [staking.interface.getFunction("slash")!.selector],
      3
    );
    await accessManager.setTargetFunctionRole(
      stakingAddr,
      [staking.interface.getFunction("accrueRewards")!.selector],
      6
    );
    await accessManager.setTargetFunctionRole(
      stakingAddr,
      [staking.interface.getFunction("recordVerification")!.selector],
      6
    );
    await accessManager.setTargetFunctionRole(
      stakingAddr,
      [staking.interface.getFunction("pause")!.selector],
      5
    );
    await accessManager.setTargetFunctionRole(
      stakingAddr,
      [staking.interface.getFunction("unpause")!.selector],
      5
    );
    await accessManager.grantRole(5, deployer.address, 0);

    return { staking, nota, accessManager, deployer, validator1, validator2, slasher };
  }

  // -------------------------------------------------------------------------
  // Staking / Tier Assignment
  // -------------------------------------------------------------------------
  describe("stake", function () {
    it("assigns BASIC tier at 10K NOTA", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.tier).to.equal(1); // Tier.BASIC = 1
    });

    it("assigns PROFESSIONAL tier at 50K NOTA", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(PROFESSIONAL_MIN);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.tier).to.equal(2); // Tier.PROFESSIONAL = 2
    });

    it("assigns ENTERPRISE tier at 250K NOTA", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(ENTERPRISE_MIN);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.tier).to.equal(3); // Tier.ENTERPRISE = 3
    });

    it("assigns INSTITUTIONAL tier at 1M NOTA", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(INSTITUTIONAL_MIN);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.tier).to.equal(4); // Tier.INSTITUTIONAL = 4
    });

    it("emits Staked event", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).stake(BASIC_MIN))
        .to.emit(staking, "Staked")
        .withArgs(validator1.address, BASIC_MIN, 1n);
    });

    it("reverts on zero amount", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).stake(0))
        .to.be.revertedWithCustomError(staking, "ZeroAmount");
    });

    it("reverts below minimum stake", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).stake(BASIC_MIN - 1n))
        .to.be.revertedWithCustomError(staking, "BelowMinimumStake");
    });

    it("tier upgrades when adding more stake", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const infoBefore = await staking.getValidatorInfo(validator1.address);
      expect(infoBefore.tier).to.equal(1); // BASIC

      // Add enough to reach PROFESSIONAL
      await staking.connect(validator1).stake(PROFESSIONAL_MIN - BASIC_MIN);
      const infoAfter = await staking.getValidatorInfo(validator1.address);
      expect(infoAfter.tier).to.equal(2); // PROFESSIONAL
    });

    it("isValidator returns true after staking", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      expect(await staking.isValidator(validator1.address)).to.be.false;
      await staking.connect(validator1).stake(BASIC_MIN);
      expect(await staking.isValidator(validator1.address)).to.be.true;
    });

    it("transfers tokens from validator to contract", async function () {
      const { staking, nota, validator1 } = await loadFixture(deployFixture);
      const balBefore = await nota.balanceOf(validator1.address);
      await staking.connect(validator1).stake(BASIC_MIN);
      expect(await nota.balanceOf(validator1.address)).to.equal(balBefore - BASIC_MIN);
      expect(await nota.balanceOf(await staking.getAddress())).to.equal(BASIC_MIN);
    });
  });

  // -------------------------------------------------------------------------
  // Unstake flow
  // -------------------------------------------------------------------------
  describe("unstake flow", function () {
    it("requestUnstake reduces staked amount", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await staking.connect(validator1).requestUnstake(BASIC_MIN);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.stakedAmount).to.equal(0n);
    });

    it("requestUnstake emits event with releaseTime 14 days out", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const now = await time.latest();
      await expect(staking.connect(validator1).requestUnstake(BASIC_MIN))
        .to.emit(staking, "UnstakeRequested")
        .withArgs(
          validator1.address,
          BASIC_MIN,
          (v: bigint) => v >= BigInt(now + UNBONDING_PERIOD - 5)
        );
    });

    it("completeUnstake transfers tokens after unbonding period", async function () {
      const { staking, nota, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await staking.connect(validator1).requestUnstake(BASIC_MIN);
      const balBefore = await nota.balanceOf(validator1.address);

      await time.increase(UNBONDING_PERIOD + 1);
      await expect(staking.connect(validator1).completeUnstake())
        .to.emit(staking, "UnstakeCompleted")
        .withArgs(validator1.address, BASIC_MIN);

      expect(await nota.balanceOf(validator1.address)).to.equal(balBefore + BASIC_MIN);
    });

    it("completeUnstake reverts before unbonding period", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await staking.connect(validator1).requestUnstake(BASIC_MIN);

      // Advance only 10 days, not 14
      await time.increase(10 * 24 * 3600);
      await expect(staking.connect(validator1).completeUnstake())
        .to.be.revertedWithCustomError(staking, "NothingToClaim");
    });

    it("completeUnstake reverts if nothing to claim", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).completeUnstake())
        .to.be.revertedWithCustomError(staking, "NothingToClaim");
    });

    it("requestUnstake reverts when not a validator", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).requestUnstake(BASIC_MIN))
        .to.be.revertedWithCustomError(staking, "NotAValidator");
    });

    it("requestUnstake reverts with insufficient stake", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await expect(staking.connect(validator1).requestUnstake(BASIC_MIN + 1n))
        .to.be.revertedWithCustomError(staking, "InsufficientStake");
    });
  });

  // -------------------------------------------------------------------------
  // Slash
  // -------------------------------------------------------------------------
  describe("slash", function () {
    it("slash reduces validator stake", async function () {
      const { staking, validator1, deployer } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(PROFESSIONAL_MIN);
      const slashAmount = parseEther("5000");
      await staking.slash(validator1.address, slashAmount);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.stakedAmount).to.equal(PROFESSIONAL_MIN - slashAmount);
    });

    it("slash emits ValidatorSlashed", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const slashAmount = parseEther("1000");
      await expect(staking.slash(validator1.address, slashAmount))
        .to.emit(staking, "ValidatorSlashed")
        .withArgs(validator1.address, slashAmount);
    });

    it("slash sends tokens to caller", async function () {
      const { staking, nota, validator1, deployer } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const slashAmount = parseEther("1000");
      const balBefore = await nota.balanceOf(deployer.address);
      await staking.slash(validator1.address, slashAmount);
      expect(await nota.balanceOf(deployer.address)).to.equal(balBefore + slashAmount);
    });

    it("slash caps at full stake if amount exceeds it", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await staking.slash(validator1.address, BASIC_MIN * 2n);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.stakedAmount).to.equal(0n);
    });

    it("unauthorized cannot slash", async function () {
      const { staking, validator1, validator2 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await expect(staking.connect(validator2).slash(validator1.address, parseEther("1000")))
        .to.be.revertedWithCustomError(staking, "AccessManagedUnauthorized");
    });

    it("slash on non-validator reverts", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.slash(validator1.address, parseEther("1000")))
        .to.be.revertedWithCustomError(staking, "NotAValidator");
    });
  });

  // -------------------------------------------------------------------------
  // Rewards
  // -------------------------------------------------------------------------
  describe("claimRewards", function () {
    it("accrueRewards increases pending rewards", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const reward = parseEther("100");
      await staking.accrueRewards(validator1.address, reward);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.rewardsAccrued).to.equal(reward);
    });

    it("claimRewards transfers tokens to validator", async function () {
      const { staking, nota, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      const reward = parseEther("100");

      // Fund staking contract for rewards
      await nota.transfer(await staking.getAddress(), reward);
      await staking.accrueRewards(validator1.address, reward);

      const balBefore = await nota.balanceOf(validator1.address);
      await expect(staking.connect(validator1).claimRewards())
        .to.emit(staking, "RewardsClaimed")
        .withArgs(validator1.address, reward);

      expect(await nota.balanceOf(validator1.address)).to.equal(balBefore + reward);
    });

    it("claimRewards reverts when no rewards", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await expect(staking.connect(validator1).claimRewards())
        .to.be.revertedWithCustomError(staking, "NothingToClaim");
    });
  });

  // -------------------------------------------------------------------------
  // Daily Verification Limit
  // -------------------------------------------------------------------------
  describe("Daily verification limit", function () {
    it("recordVerification increments verification count", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);
      await staking.recordVerification(validator1.address);
      const info = await staking.getValidatorInfo(validator1.address);
      expect(info.verificationCount).to.equal(1n);
    });

    it("BASIC tier is limited to 100 daily verifications", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);

      for (let i = 0; i < 100; i++) {
        await staking.recordVerification(validator1.address);
      }

      await expect(staking.recordVerification(validator1.address))
        .to.be.revertedWithCustomError(staking, "DailyLimitExceeded");
    });

    it("daily counter resets after 1 day", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.connect(validator1).stake(BASIC_MIN);

      for (let i = 0; i < 100; i++) {
        await staking.recordVerification(validator1.address);
      }

      await time.increase(24 * 3600 + 1);
      // Should not revert after reset
      await expect(staking.recordVerification(validator1.address)).to.not.be.reverted;
    });

    it("recordVerification reverts for non-validator", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.recordVerification(validator1.address))
        .to.be.revertedWithCustomError(staking, "NotAValidator");
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { staking } = await loadFixture(deployFixture);
      await expect(staking.pause()).to.emit(staking, "ContractPaused");
      await expect(staking.unpause()).to.emit(staking, "ContractUnpaused");
    });

    it("stake reverts when paused", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await staking.pause();
      await expect(staking.connect(validator1).stake(BASIC_MIN))
        .to.be.revertedWithCustomError(staking, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { staking, validator1 } = await loadFixture(deployFixture);
      await expect(staking.connect(validator1).pause())
        .to.be.revertedWithCustomError(staking, "AccessManagedUnauthorized");
    });
  });
});
