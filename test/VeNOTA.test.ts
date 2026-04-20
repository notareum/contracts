import type { NotareumVeNOTA, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("VeNOTA", function () {
  // Constants mirroring the contract
  const MIN_DURATION = 91 * 24 * 3600; // 91 days
  const MAX_DURATION = 1461 * 24 * 3600; // 1461 days
  const ONE_YEAR = 365 * 24 * 3600;
  const MAX_MULTIPLIER = 10n;

  async function deployFixture() {
    const [deployer, user1, user2] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(await accessManager.getAddress()) as unknown as NotareumNOTAToken;

    const VeNOTA = await ethers.getContractFactory("NotareumVeNOTA");
    const veNota = await VeNOTA.deploy(
      await nota.getAddress(),
      await accessManager.getAddress()
    ) as unknown as NotareumVeNOTA;

    // Fund users
    const amount = parseEther("100000");
    await nota.transfer(user1.address, amount);
    await nota.transfer(user2.address, amount);

    // Approvals
    await nota.connect(user1).approve(await veNota.getAddress(), ethers.MaxUint256);
    await nota.connect(user2).approve(await veNota.getAddress(), ethers.MaxUint256);

    return { veNota, nota, accessManager, deployer, user1, user2 };
  }

  // -------------------------------------------------------------------------
  // createLock
  // -------------------------------------------------------------------------
  describe("createLock", function () {
    it("locks NOTA and mints an NFT to caller", async function () {
      const { veNota, nota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("1000");
      const duration = ONE_YEAR;

      await expect(veNota.connect(user1).createLock(amount, duration))
        .to.emit(veNota, "LockCreated");

      expect(await veNota.balanceOf(user1.address)).to.equal(1);
      expect(await nota.balanceOf(await veNota.getAddress())).to.equal(amount);
    });

    it("mints NFT with tokenId starting at 0", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      const tx = await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      const receipt = await tx.wait();
      expect(await veNota.ownerOf(0)).to.equal(user1.address);
    });

    it("stores correct lock info", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("5000");
      const duration = ONE_YEAR;
      const before = await time.latest();

      await veNota.connect(user1).createLock(amount, duration);
      const [lockedAmount, lockStart, lockEnd] = await veNota.lockInfo(0);

      expect(lockedAmount).to.equal(amount);
      expect(lockStart).to.be.closeTo(BigInt(before), 5n);
      expect(lockEnd).to.be.closeTo(BigInt(before + duration), 5n);
    });

    it("reverts on zero amount", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).createLock(0, ONE_YEAR))
        .to.be.revertedWithCustomError(veNota, "ZeroAmount");
    });

    it("reverts when duration too short", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).createLock(parseEther("1000"), MIN_DURATION - 1))
        .to.be.revertedWithCustomError(veNota, "DurationTooShort");
    });

    it("reverts when duration too long", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).createLock(parseEther("1000"), MAX_DURATION + 1))
        .to.be.revertedWithCustomError(veNota, "DurationTooLong");
    });

    it("min duration (91 days) is accepted", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).createLock(parseEther("1000"), MIN_DURATION))
        .to.not.be.reverted;
    });

    it("max duration (1461 days) is accepted", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).createLock(parseEther("1000"), MAX_DURATION))
        .to.not.be.reverted;
    });

    it("emits LockCreated event with correct args", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("2000");
      const now = await time.latest();

      await expect(veNota.connect(user1).createLock(amount, ONE_YEAR))
        .to.emit(veNota, "LockCreated")
        .withArgs(0, user1.address, amount, (v: bigint) => v >= BigInt(now + ONE_YEAR - 5));
    });
  });

  // -------------------------------------------------------------------------
  // Voting Power
  // -------------------------------------------------------------------------
  describe("Voting Power", function () {
    it("voting power is proportional to duration", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      const amount = parseEther("1000");

      // user1: MIN_DURATION lock
      await veNota.connect(user1).createLock(amount, MIN_DURATION);
      // user2: MAX_DURATION lock
      await veNota.connect(user2).createLock(amount, MAX_DURATION);

      const power1 = await veNota.votingPower(0);
      const power2 = await veNota.votingPower(1);

      // Longer lock should have more power
      expect(power2).to.be.gt(power1);
    });

    it("4-year lock gives ~10x voting power", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("1000");
      await veNota.connect(user1).createLock(amount, MAX_DURATION);

      const power = await veNota.votingPower(0);
      // Formula: amount * timeRemaining * 10 / MAX_DURATION
      // At lock creation, timeRemaining ~= MAX_DURATION => power ~= amount * 10
      const expectedMax = amount * MAX_MULTIPLIER;
      expect(power).to.be.closeTo(expectedMax, parseEther("100")); // within 100 NOTA tolerance
    });

    it("voting power decays over time", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), MAX_DURATION);

      const powerNow = await veNota.votingPower(0);

      // Advance half the lock time
      await time.increase(MAX_DURATION / 2);

      const powerLater = await veNota.votingPower(0);
      expect(powerLater).to.be.lt(powerNow);
    });

    it("voting power is zero after expiry", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), MIN_DURATION);

      await time.increase(MIN_DURATION + 1);

      expect(await veNota.votingPower(0)).to.equal(0n);
    });

    it("totalVotingPower aggregates all locks", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await veNota.connect(user2).createLock(parseEther("2000"), ONE_YEAR);

      const p1 = await veNota.votingPower(0);
      const p2 = await veNota.votingPower(1);
      const total = await veNota.totalVotingPower();

      expect(total).to.equal(p1 + p2);
    });
  });

  // -------------------------------------------------------------------------
  // increaseLockAmount
  // -------------------------------------------------------------------------
  describe("increaseLockAmount", function () {
    it("adds to existing lock amount", async function () {
      const { veNota, nota, user1 } = await loadFixture(deployFixture);
      const initial = parseEther("1000");
      const extra = parseEther("500");

      await veNota.connect(user1).createLock(initial, ONE_YEAR);
      await veNota.connect(user1).increaseLockAmount(0, extra);

      const [amount] = await veNota.lockInfo(0);
      expect(amount).to.equal(initial + extra);
    });

    it("transfers additional tokens to contract", async function () {
      const { veNota, nota, user1 } = await loadFixture(deployFixture);
      const initial = parseEther("1000");
      const extra = parseEther("500");

      await veNota.connect(user1).createLock(initial, ONE_YEAR);
      await veNota.connect(user1).increaseLockAmount(0, extra);

      expect(await nota.balanceOf(await veNota.getAddress())).to.equal(initial + extra);
    });

    it("emits LockAmountIncreased", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      const initial = parseEther("1000");
      const extra = parseEther("200");

      await veNota.connect(user1).createLock(initial, ONE_YEAR);
      await expect(veNota.connect(user1).increaseLockAmount(0, extra))
        .to.emit(veNota, "LockAmountIncreased")
        .withArgs(0, extra, initial + extra);
    });

    it("reverts for non-owner", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await expect(veNota.connect(user2).increaseLockAmount(0, parseEther("100")))
        .to.be.revertedWithCustomError(veNota, "NotLockOwner");
    });

    it("reverts on zero amount", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await expect(veNota.connect(user1).increaseLockAmount(0, 0))
        .to.be.revertedWithCustomError(veNota, "ZeroAmount");
    });
  });

  // -------------------------------------------------------------------------
  // extendLock
  // -------------------------------------------------------------------------
  describe("extendLock", function () {
    it("extends lock end time", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      const [, , lockEndBefore] = await veNota.lockInfo(0);

      // Advance time by 30 days, then extend by MAX_DURATION
      await time.increase(30 * 24 * 3600);
      await veNota.connect(user1).extendLock(0, MAX_DURATION);

      const [, , lockEndAfter] = await veNota.lockInfo(0);
      expect(lockEndAfter).to.be.gt(lockEndBefore);
    });

    it("emits LockExtended", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);

      await time.increase(30 * 24 * 3600);
      await expect(veNota.connect(user1).extendLock(0, MAX_DURATION))
        .to.emit(veNota, "LockExtended");
    });

    it("reverts if new end not longer", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), MAX_DURATION);
      // Try to extend with same max duration immediately (new end <= current end)
      await expect(veNota.connect(user1).extendLock(0, ONE_YEAR))
        .to.be.revertedWithCustomError(veNota, "NewDurationNotLonger");
    });

    it("reverts for non-owner", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await expect(veNota.connect(user2).extendLock(0, MAX_DURATION))
        .to.be.revertedWithCustomError(veNota, "NotLockOwner");
    });

    it("reverts when new duration too short", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);

      // Advance past current lock so newEnd with MIN_DURATION is still after current
      await time.increase(2 * ONE_YEAR + 30 * 24 * 3600);
      // But duration itself is too short
      await expect(veNota.connect(user1).extendLock(0, MIN_DURATION - 1))
        .to.be.revertedWithCustomError(veNota, "DurationTooShort");
    });
  });

  // -------------------------------------------------------------------------
  // withdraw
  // -------------------------------------------------------------------------
  describe("withdraw", function () {
    it("withdraws NOTA after expiry and burns NFT", async function () {
      const { veNota, nota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("1000");
      await veNota.connect(user1).createLock(amount, MIN_DURATION);
      const balBefore = await nota.balanceOf(user1.address);

      await time.increase(MIN_DURATION + 1);
      await expect(veNota.connect(user1).withdraw(0))
        .to.emit(veNota, "Withdrawn")
        .withArgs(0, user1.address, amount);

      expect(await nota.balanceOf(user1.address)).to.equal(balBefore + amount);
      expect(await veNota.totalSupply()).to.equal(0n);
    });

    it("reverts before expiry", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await expect(veNota.connect(user1).withdraw(0))
        .to.be.revertedWithCustomError(veNota, "LockNotExpired");
    });

    it("reverts for non-owner", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), MIN_DURATION);
      await time.increase(MIN_DURATION + 1);
      await expect(veNota.connect(user2).withdraw(0))
        .to.be.revertedWithCustomError(veNota, "NotLockOwner");
    });
  });

  // -------------------------------------------------------------------------
  // NFT Ownership
  // -------------------------------------------------------------------------
  describe("NFT Ownership", function () {
    it("lock creator is NFT owner", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      expect(await veNota.ownerOf(0)).to.equal(user1.address);
    });

    it("NFT is transferable", async function () {
      const { veNota, user1, user2 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR);
      await veNota.connect(user1).transferFrom(user1.address, user2.address, 0);
      expect(await veNota.ownerOf(0)).to.equal(user2.address);
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { veNota } = await loadFixture(deployFixture);
      await expect(veNota.pause()).to.emit(veNota, "ContractPaused");
      expect(await veNota.paused()).to.be.true;

      await expect(veNota.unpause()).to.emit(veNota, "ContractUnpaused");
      expect(await veNota.paused()).to.be.false;
    });

    it("createLock reverts when paused", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.pause();
      await expect(veNota.connect(user1).createLock(parseEther("1000"), ONE_YEAR))
        .to.be.revertedWithCustomError(veNota, "EnforcedPause");
    });

    it("withdraw reverts when paused", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await veNota.connect(user1).createLock(parseEther("1000"), MIN_DURATION);
      await time.increase(MIN_DURATION + 1);
      await veNota.pause();
      await expect(veNota.connect(user1).withdraw(0))
        .to.be.revertedWithCustomError(veNota, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { veNota, user1 } = await loadFixture(deployFixture);
      await expect(veNota.connect(user1).pause())
        .to.be.revertedWithCustomError(veNota, "AccessManagedUnauthorized");
    });
  });
});
