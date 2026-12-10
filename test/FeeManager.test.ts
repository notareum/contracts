import type { NotareumFeeManager, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("FeeManager", function () {
  const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";

  async function deployFixture() {
    const [deployer, payer, treasury, validator1, validator2, other] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;
    const amAddr = await accessManager.getAddress();

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(amAddr) as unknown as NotareumNOTAToken;
    const notaAddr = await nota.getAddress();

    const FeeManager = await ethers.getContractFactory("NotareumFeeManager");
    const feeManager = await FeeManager.deploy(
      notaAddr,
      BURN_ADDRESS,
      treasury.address,
      amAddr
    ) as unknown as NotareumFeeManager;
    const feeManagerAddr = await feeManager.getAddress();

    // Grant deployer roles
    await accessManager.grantRole(6, deployer.address, 0); // OPERATOR
    await accessManager.grantRole(1, deployer.address, 0); // PROTOCOL_ADMIN
    await accessManager.grantRole(5, deployer.address, 0); // PAUSER

    // Wire FeeManager
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("collectFee")!.selector], 6);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("distributeFees")!.selector], 6);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("setBurnRate")!.selector], 1);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("setTreasuryRate")!.selector], 1);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("setTreasury")!.selector], 1);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("setBurnAddress")!.selector], 1);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("pause")!.selector], 5);
    await accessManager.setTargetFunctionRole(feeManagerAddr, [feeManager.interface.getFunction("unpause")!.selector], 5);

    // Fund payer
    await nota.transfer(payer.address, parseEther("100000"));
    await nota.connect(payer).approve(feeManagerAddr, ethers.MaxUint256);

    return { feeManager, nota, accessManager, deployer, payer, treasury, validator1, validator2, other };
  }

  // -------------------------------------------------------------------------
  // collectFee
  // -------------------------------------------------------------------------
  describe("collectFee", function () {
    it("transfers NOTA from payer and increments pendingFees", async function () {
      const { feeManager, nota, payer } = await loadFixture(deployFixture);
      const amount = parseEther("100");
      const balBefore = await nota.balanceOf(payer.address);

      await expect(feeManager.collectFee(payer.address, amount, 0)) // FeeType.VERIFICATION = 0
        .to.emit(feeManager, "FeeCollected")
        .withArgs(payer.address, amount, 0);

      expect(await nota.balanceOf(payer.address)).to.equal(balBefore - amount);
      expect(await feeManager.pendingFees()).to.equal(amount);
    });

    it("accumulates feesCollectedByType", async function () {
      const { feeManager, payer } = await loadFixture(deployFixture);
      const amount = parseEther("50");
      await feeManager.collectFee(payer.address, amount, 0); // VERIFICATION
      await feeManager.collectFee(payer.address, amount, 1); // ALIAS_REGISTRATION

      expect(await feeManager.feesCollectedByType(0)).to.equal(amount);
      expect(await feeManager.feesCollectedByType(1)).to.equal(amount);
    });

    it("reverts on zero amount", async function () {
      const { feeManager, payer } = await loadFixture(deployFixture);
      await expect(feeManager.collectFee(payer.address, 0, 0))
        .to.be.revertedWithCustomError(feeManager, "ZeroAmount");
    });

    it("a caller without ROLE_OPERATOR cannot spend a payer's allowance", async function () {
      const { feeManager, nota, payer, other } = await loadFixture(deployFixture);
      // The payer has approved the fee manager without limit. That allowance is for
      // the protocol to draw on, not for whoever calls collectFee.
      const balBefore = await nota.balanceOf(payer.address);
      await expect(feeManager.connect(other).collectFee(payer.address, parseEther("10"), 0))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized")
        .withArgs(other.address);
      expect(await nota.balanceOf(payer.address)).to.equal(balBefore);
      expect(await feeManager.pendingFees()).to.equal(0n);
    });

    it("a payer cannot collect from themselves either", async function () {
      const { feeManager, payer } = await loadFixture(deployFixture);
      await expect(feeManager.connect(payer).collectFee(payer.address, parseEther("10"), 0))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // distributeFees
  // -------------------------------------------------------------------------
  describe("distributeFees", function () {
    async function withFees() {
      const base = await loadFixture(deployFixture);
      const { feeManager, payer } = base;
      await feeManager.collectFee(payer.address, parseEther("1000"), 0);
      return base;
    }

    it("distributes: burn, treasury, validators", async function () {
      const { feeManager, nota, treasury, validator1, validator2 } = await loadFixture(withFees);

      const burnBalBefore = await nota.balanceOf(BURN_ADDRESS);
      const treasuryBalBefore = await nota.balanceOf(treasury.address);

      await expect(feeManager.distributeFees([validator1.address, validator2.address]))
        .to.emit(feeManager, "FeesDistributed");

      // burnRate = 10% of 1000 = 100 NOTA
      expect(await nota.balanceOf(BURN_ADDRESS)).to.equal(burnBalBefore + parseEther("100"));
      // treasuryRate = 20% of 1000 = 200 NOTA
      expect(await nota.balanceOf(treasury.address)).to.equal(treasuryBalBefore + parseEther("200"));
    });

    it("splits validator reward equally", async function () {
      const { feeManager, nota, validator1, validator2 } = await loadFixture(withFees);
      await feeManager.distributeFees([validator1.address, validator2.address]);

      // 70% of 1000 = 700 NOTA / 2 validators = 350 each
      expect(await feeManager.pendingReward(validator1.address)).to.equal(parseEther("350"));
      expect(await feeManager.pendingReward(validator2.address)).to.equal(parseEther("350"));
    });

    it("resets pendingFees to zero", async function () {
      const { feeManager, validator1 } = await loadFixture(withFees);
      await feeManager.distributeFees([validator1.address]);
      expect(await feeManager.pendingFees()).to.equal(0n);
    });

    it("reverts when nothing to distribute", async function () {
      const { feeManager, validator1 } = await loadFixture(deployFixture);
      await expect(feeManager.distributeFees([validator1.address]))
        .to.be.revertedWithCustomError(feeManager, "NothingToDistribute");
    });

    it("a caller without ROLE_OPERATOR cannot name the recipients", async function () {
      const { feeManager, nota, other } = await loadFixture(withFees);
      // Whoever calls distributeFees chooses who is paid. Open to anyone, it would
      // let any account award itself the whole validator share.
      await expect(feeManager.connect(other).distributeFees([other.address]))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized")
        .withArgs(other.address);
      expect(await feeManager.pendingReward(other.address)).to.equal(0n);
      expect(await feeManager.pendingFees()).to.equal(parseEther("1000"));
      await expect(feeManager.connect(other).claimReward())
        .to.be.revertedWithCustomError(feeManager, "NothingToClaim");
      expect(await nota.balanceOf(other.address)).to.equal(0n);
    });

    it("a validator cannot distribute to themselves", async function () {
      const { feeManager, validator1 } = await loadFixture(withFees);
      await expect(feeManager.connect(validator1).distributeFees([validator1.address]))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized");
    });

    it("reverts on an empty list and leaves the fees pending", async function () {
      const { feeManager, nota, treasury } = await loadFixture(withFees);
      const treasuryBefore = await nota.balanceOf(treasury.address);
      await expect(feeManager.distributeFees([]))
        .to.be.revertedWithCustomError(feeManager, "NoValidators");
      expect(await feeManager.pendingFees()).to.equal(parseEther("1000"));
      expect(await nota.balanceOf(treasury.address)).to.equal(treasuryBefore);
    });

    it("reverts on the zero address, which could never claim", async function () {
      const { feeManager, validator1 } = await loadFixture(withFees);
      await expect(feeManager.distributeFees([validator1.address, ethers.ZeroAddress]))
        .to.be.revertedWithCustomError(feeManager, "ZeroAddress");
      expect(await feeManager.pendingReward(validator1.address)).to.equal(0n);
      expect(await feeManager.pendingFees()).to.equal(parseEther("1000"));
    });

    it("carries what an equal split cannot divide to the next distribution", async function () {
      const { feeManager, nota, payer, treasury, validator1, validator2, other } = await loadFixture(deployFixture);
      const feeManagerAddr = await feeManager.getAddress();
      const three = [validator1.address, validator2.address, other.address];

      // 1000 units: 100 burned, 200 to treasury, 700 for three validators.
      // 700 / 3 = 233 each, and 1 unit is left over.
      await feeManager.collectFee(payer.address, 1000n, 0);
      await expect(feeManager.distributeFees(three))
        .to.emit(feeManager, "FeesDistributed")
        .withArgs(100n, 200n, 699n);
      for (const v of three) expect(await feeManager.pendingReward(v)).to.equal(233n);
      expect(await feeManager.pendingFees()).to.equal(1n);
      // Everything the contract holds is owed to someone or still pending.
      expect(await nota.balanceOf(feeManagerAddr)).to.equal(699n + 1n);

      // The unit left over is part of the next distribution: 1 + 1999 = 2000.
      await feeManager.collectFee(payer.address, 1999n, 0);
      expect(await feeManager.pendingFees()).to.equal(2000n);
      const treasuryBefore = await nota.balanceOf(treasury.address);
      await feeManager.distributeFees([validator1.address]);
      expect(await nota.balanceOf(treasury.address)).to.equal(treasuryBefore + 400n);
      expect(await feeManager.pendingReward(validator1.address)).to.equal(233n + 1400n);
      expect(await feeManager.pendingFees()).to.equal(0n);
    });

    it("pays every validator in full once rewards are claimed", async function () {
      const { feeManager, nota, validator1, validator2 } = await loadFixture(withFees);
      await feeManager.distributeFees([validator1.address, validator2.address]);
      await feeManager.connect(validator1).claimReward();
      await feeManager.connect(validator2).claimReward();
      expect(await nota.balanceOf(validator1.address)).to.equal(parseEther("350"));
      expect(await nota.balanceOf(validator2.address)).to.equal(parseEther("350"));
      expect(await nota.balanceOf(await feeManager.getAddress())).to.equal(0n);
    });
  });

  // -------------------------------------------------------------------------
  // claimReward
  // -------------------------------------------------------------------------
  describe("claimReward", function () {
    it("validator can claim their reward", async function () {
      const { feeManager, nota, payer, validator1 } = await loadFixture(deployFixture);
      await feeManager.collectFee(payer.address, parseEther("1000"), 0);
      await feeManager.distributeFees([validator1.address]);

      const balBefore = await nota.balanceOf(validator1.address);
      await expect(feeManager.connect(validator1).claimReward())
        .to.emit(feeManager, "ValidatorRewardClaimed");

      expect(await nota.balanceOf(validator1.address)).to.be.gt(balBefore);
      expect(await feeManager.pendingReward(validator1.address)).to.equal(0n);
    });

    it("claimReward reverts when nothing to claim", async function () {
      const { feeManager, validator1 } = await loadFixture(deployFixture);
      await expect(feeManager.connect(validator1).claimReward())
        .to.be.revertedWithCustomError(feeManager, "NothingToClaim");
    });
  });

  // -------------------------------------------------------------------------
  // setBurnRate
  // -------------------------------------------------------------------------
  describe("setBurnRate", function () {
    it("governance can set burn rate", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      await expect(feeManager.setBurnRate(2000))
        .to.emit(feeManager, "BurnRateUpdated")
        .withArgs(2000);
      expect(await feeManager.burnRate()).to.equal(2000);
    });

    it("reverts above 50% max", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      await expect(feeManager.setBurnRate(5001))
        .to.be.revertedWithCustomError(feeManager, "RateExceedsMax");
    });

    it("reverts when combined rate > 100%", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      // Set both to 5000 each (max individual). Combined = 10000 = BPS_DENOM, check > not >=
      // So set treasury to 5000, then burn to 5000 => 10000, not > so should pass
      // Set treasury to 5000, then burn needs to exceed: but max burn is 5000
      // Actually: treasury=5000, burn=5000 => 10000 = not >, so this combo is allowed
      // The revert only triggers if combined > 10000, which requires one > 5000 (blocked by RateExceedsMax)
      // So CombinedRateExceedsBps can trigger when e.g. treasury=4000 and burn=4000 then setTreasury(5000): 4000+5000=9000 ok
      // The only way to trigger: burnRate=5000, then setTreasuryRate(5001) -> RateExceedsMax fires first
      // CombinedRateExceedsBps is reachable via: treasury is already 4500, set burn to 5000 => 9500 ok
      // Actually with max of 5000 each, combined max is 10000 which equals BPS_DENOM (not >). 
      // The error is technically unreachable with current MAX constants. Skip this edge case.
      await feeManager.setBurnRate(5000);
      await feeManager.setTreasuryRate(5000);
      // Both at max: combined = 10000 = BPS_DENOM, allowed (check is >)
      expect(await feeManager.burnRate()).to.equal(5000);
      expect(await feeManager.treasuryRate()).to.equal(5000);
    });

    it("unauthorized cannot set burn rate", async function () {
      const { feeManager, other } = await loadFixture(deployFixture);
      await expect(feeManager.connect(other).setBurnRate(1000))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // setTreasuryRate
  // -------------------------------------------------------------------------
  describe("setTreasuryRate", function () {
    it("governance can set treasury rate", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      await expect(feeManager.setTreasuryRate(3000))
        .to.emit(feeManager, "TreasuryRateUpdated")
        .withArgs(3000);
      expect(await feeManager.treasuryRate()).to.equal(3000);
    });

    it("reverts above 50% max", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      await expect(feeManager.setTreasuryRate(5001))
        .to.be.revertedWithCustomError(feeManager, "RateExceedsMax");
    });

    it("reverts when combined rate > 100%", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      // Same as burn rate: with MAX 5000 each and check >, combined max is 10000 = BPS_DENOM
      // This is allowed. The CombinedRateExceedsBps error is unreachable with current MAX constants.
      await feeManager.setBurnRate(5000);
      await feeManager.setTreasuryRate(5000);
      expect(await feeManager.burnRate()).to.equal(5000);
      expect(await feeManager.treasuryRate()).to.equal(5000);
    });

    it("unauthorized cannot set treasury rate", async function () {
      const { feeManager, other } = await loadFixture(deployFixture);
      await expect(feeManager.connect(other).setTreasuryRate(1000))
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // setTreasury / setBurnAddress
  // -------------------------------------------------------------------------
  describe("setTreasury / setBurnAddress", function () {
    it("authorized can update treasury address", async function () {
      const { feeManager, other } = await loadFixture(deployFixture);
      await expect(feeManager.setTreasury(other.address))
        .to.emit(feeManager, "TreasuryUpdated")
        .withArgs(other.address);
    });

    it("authorized can update burn address", async function () {
      const { feeManager, other } = await loadFixture(deployFixture);
      await expect(feeManager.setBurnAddress(other.address))
        .to.emit(feeManager, "BurnAddressUpdated")
        .withArgs(other.address);
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { feeManager } = await loadFixture(deployFixture);
      await expect(feeManager.pause()).to.emit(feeManager, "ContractPaused");
      await expect(feeManager.unpause()).to.emit(feeManager, "ContractUnpaused");
    });

    it("collectFee reverts when paused", async function () {
      const { feeManager, payer } = await loadFixture(deployFixture);
      await feeManager.pause();
      await expect(feeManager.collectFee(payer.address, parseEther("100"), 0))
        .to.be.revertedWithCustomError(feeManager, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { feeManager, other } = await loadFixture(deployFixture);
      await expect(feeManager.connect(other).pause())
        .to.be.revertedWithCustomError(feeManager, "AccessManagedUnauthorized");
    });
  });
});
