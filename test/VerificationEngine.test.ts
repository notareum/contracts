import type {
  NotareumVerificationEngine,
  NotareumFeeManager,
  NotareumNotaRegistry,
  NotareumValidatorStaking,
  NotareumNOTAToken,
  NotareumAccessManager,
  NotareumConformanceGate,
} from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { Wallet, ZeroHash, keccak256, parseEther, toUtf8Bytes } from "ethers";
import {
  Level,
  ROLE,
  ResourceType,
  Status,
  addressContent,
  mintNota,
  resourceIdOf,
  type NotaContent,
} from "./helpers/nota";

describe("VerificationEngine", function () {
  const BASIC_MIN = parseEther("10000");
  const FEE_BASIC = parseEther("100");
  const FEE_ENHANCED = parseEther("500");
  const FEE_INSTITUTIONAL = parseEther("2000");
  const QUORUM_BASIC = 3;
  const BURN_ADDRESS = "0x000000000000000000000000000000000000dEaD";

  // A contract address that two issuers make competing claims about.
  const CONTESTED = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const CONTESTED_ID = resourceIdOf(ResourceType.CONTRACT, 1, CONTESTED);

  async function deployFixture() {
    const signers = await ethers.getSigners();
    const [deployer, requester, treasury, ...validators] = signers;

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

    const ConformanceGate = await ethers.getContractFactory("NotareumConformanceGate");
    const gate = await ConformanceGate.deploy(registryAddr) as unknown as NotareumConformanceGate;
    await registry.setConformanceGate(await gate.getAddress());

    // The real fee manager, not a stand-in address: the engine pays the unrefunded
    // part of a rejected fee in through its collectFee.
    const FeeManager = await ethers.getContractFactory("NotareumFeeManager");
    const feeManager = await FeeManager.deploy(
      notaAddr,
      BURN_ADDRESS,
      treasury.address,
      amAddr
    ) as unknown as NotareumFeeManager;
    const feeManagerAddr = await feeManager.getAddress();

    const VerificationEngine = await ethers.getContractFactory("NotareumVerificationEngine");
    const engine = await VerificationEngine.deploy(
      notaAddr,
      registryAddr,
      stakingAddr,
      feeManagerAddr,
      amAddr
    ) as unknown as NotareumVerificationEngine;
    const engineAddr = await engine.getAddress();

    // Function roles as the access manager itself assigns them
    await accessManager.configureValidatorStakingPermissions(stakingAddr);
    await accessManager.configureNotaRegistryPermissions(registryAddr);
    await accessManager.configureVerificationEnginePermissions(engineAddr);
    await accessManager.configureFeeManagerPermissions(feeManagerAddr);

    // The engine is an operator: it moves files through the registry lifecycle,
    // records validators' daily verification counts, and pays fees into the fee manager.
    await accessManager.grantRole(ROLE.OPERATOR, engineAddr, 0);
    await accessManager.grantRole(ROLE.OPERATOR, deployer.address, 0);
    await accessManager.grantRole(ROLE.PAUSER, deployer.address, 0);
    await accessManager.grantRole(ROLE.PROTOCOL_ADMIN, deployer.address, 0);

    // Fund all validators and requester
    const amount = parseEther("2000000");
    for (const v of validators.slice(0, 20)) {
      await nota.transfer(v.address, amount);
      await nota.connect(v).approve(stakingAddr, ethers.MaxUint256);
      await staking.connect(v).stake(BASIC_MIN);
    }

    await nota.transfer(requester.address, parseEther("10000"));
    await nota.connect(requester).approve(engineAddr, ethers.MaxUint256);

    // Issuers only sign. The requester relays their mints and pays for their requests.
    const issuerA = new Wallet(keccak256(toUtf8Bytes("notareum test issuer a")));
    const issuerB = new Wallet(keccak256(toUtf8Bytes("notareum test issuer b")));

    /** Mints `issuer`'s claim about the contested contract. */
    const mintClaim = async (issuer: Wallet, change: (c: NotaContent) => void = () => {}) => {
      const c = await addressContent(issuer.address);
      c.type = "contract";
      c.resource.identifier = CONTESTED;
      change(c);
      return (await mintNota(registry, issuer, c, { sender: requester })).notaId;
    };

    // A file to verify
    const notaId = await mintClaim(issuerA);

    return {
      engine,
      registry,
      staking,
      nota,
      accessManager,
      deployer,
      requester,
      treasury,
      feeManager,
      validators: validators.slice(0, 20),
      issuerA,
      issuerB,
      mintClaim,
      notaId,
    };
  }

  type Ctx = Awaited<ReturnType<typeof deployFixture>>;

  /** `approvals` validators approve, then `rejections` more reject. */
  async function vote(ctx: Ctx, notaId: string, approvals: number, rejections = 0, firstValidator = 0) {
    for (let i = 0; i < approvals + rejections; i++) {
      await ctx.engine.connect(ctx.validators[firstValidator + i]).submitAttestation(notaId, i < approvals);
    }
  }

  // -------------------------------------------------------------------------
  // requestVerification
  // -------------------------------------------------------------------------
  describe("requestVerification", function () {
    it("pays fee and sets status to PENDING", async function () {
      const { engine, registry, nota, requester, notaId } = await loadFixture(deployFixture);
      const balBefore = await nota.balanceOf(requester.address);

      await expect(engine.connect(requester).requestVerification(notaId, Level.BASIC))
        .to.emit(engine, "VerificationRequested")
        .withArgs(1, notaId, Level.BASIC, requester.address, FEE_BASIC);

      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_BASIC);
      expect((await registry.getNota(notaId)).status).to.equal(Status.PENDING);

      const request = await engine.getRequest(1);
      expect(request.notaId).to.equal(notaId);
      expect(request.level).to.equal(Level.BASIC);
      expect(request.requester).to.equal(requester.address);
      expect(request.feeDeposited).to.equal(FEE_BASIC);
      expect(request.resolved).to.equal(false);
    });

    it("can be submitted and paid for by an account that is not the issuer", async function () {
      const { engine, registry, requester, issuerA, notaId } = await loadFixture(deployFixture);
      expect((await registry.getNota(notaId)).issuer).to.equal(issuerA.address);
      expect(requester.address).to.not.equal(issuerA.address);
      await expect(engine.connect(requester).requestVerification(notaId, Level.BASIC)).to.not.be.reverted;
    });

    it("reverts on a notaId that was never minted", async function () {
      const { engine, requester } = await loadFixture(deployFixture);
      const unknown = ethers.hexlify(ethers.randomBytes(32));
      await expect(engine.connect(requester).requestVerification(unknown, Level.BASIC))
        .to.be.revertedWithCustomError(engine, "NotVerifiable")
        .withArgs(unknown);
    });

    it("reverts if already pending", async function () {
      const { engine, requester, notaId } = await loadFixture(deployFixture);
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await expect(engine.connect(requester).requestVerification(notaId, Level.BASIC))
        .to.be.revertedWithCustomError(engine, "AlreadyPendingVerification")
        .withArgs(notaId);
    });

    it("charges correct fee per level", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, nota, requester } = ctx;

      const enhanced = await ctx.mintClaim(ctx.issuerB);
      let balBefore = await nota.balanceOf(requester.address);
      await engine.connect(requester).requestVerification(enhanced, Level.ENHANCED);
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_ENHANCED);

      balBefore = await nota.balanceOf(requester.address);
      await engine.connect(requester).requestVerification(ctx.notaId, Level.INSTITUTIONAL);
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_INSTITUTIONAL);
    });

    it("takes no fee when the request is refused", async function () {
      const { engine, nota, requester } = await loadFixture(deployFixture);
      const balBefore = await nota.balanceOf(requester.address);
      await expect(engine.connect(requester).requestVerification(ZeroHash, Level.BASIC)).to.be.revertedWithCustomError(
        engine,
        "NotVerifiable",
      );
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore);
    });

    describe("prerequisites", function () {
      const refused = (ctx: Ctx, notaId: string) =>
        expect(ctx.engine.connect(ctx.requester).requestVerification(notaId, Level.BASIC))
          .to.be.revertedWithCustomError(ctx.engine, "NotVerifiable")
          .withArgs(notaId);

      it("refuses a file that has expired", async function () {
        const ctx = await loadFixture(deployFixture);
        const expiresAt = (await time.latest()) + 3600;
        const expiring = await ctx.mintClaim(ctx.issuerB, (c) => void (c.expiresAt = expiresAt));
        await time.increaseTo(expiresAt + 1);
        await refused(ctx, expiring);
      });

      it("refuses a file that has been superseded", async function () {
        const ctx = await loadFixture(deployFixture);
        const successor = await ctx.mintClaim(ctx.issuerA, (c) => {
          c.supersedes = ctx.notaId;
          c.resource.name = "Second";
        });
        await refused(ctx, ctx.notaId);
        await expect(ctx.engine.connect(ctx.requester).requestVerification(successor, Level.BASIC)).to.not.be.reverted;
      });

      it("refuses a file that is disputed or revoked", async function () {
        const ctx = await loadFixture(deployFixture);
        await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
        await refused(ctx, ctx.notaId);
        await ctx.registry.setStatus(ctx.notaId, Status.REVOKED);
        await refused(ctx, ctx.notaId);
      });

      it("refuses a file that is already verified", async function () {
        const ctx = await loadFixture(deployFixture);
        await ctx.engine.connect(ctx.requester).requestVerification(ctx.notaId, Level.BASIC);
        await vote(ctx, ctx.notaId, QUORUM_BASIC);
        await refused(ctx, ctx.notaId);
      });

      it("refuses a file whose resource has a canonical file from another issuer", async function () {
        const ctx = await loadFixture(deployFixture);
        await ctx.engine.connect(ctx.requester).requestVerification(ctx.notaId, Level.BASIC);
        await vote(ctx, ctx.notaId, QUORUM_BASIC);
        expect(await ctx.registry.canonicalOf(CONTESTED_ID)).to.equal(ctx.notaId);

        const competing = await ctx.mintClaim(ctx.issuerB);
        await refused(ctx, competing);
      });

      it("accepts the canonical issuer's own successor", async function () {
        const ctx = await loadFixture(deployFixture);
        await ctx.engine.connect(ctx.requester).requestVerification(ctx.notaId, Level.BASIC);
        await vote(ctx, ctx.notaId, QUORUM_BASIC);

        const successor = await ctx.mintClaim(ctx.issuerA, (c) => {
          c.supersedes = ctx.notaId;
          c.resource.name = "Corrected";
        });
        await expect(ctx.engine.connect(ctx.requester).requestVerification(successor, Level.ENHANCED)).to.not.be.reverted;
      });
    });
  });

  // -------------------------------------------------------------------------
  // submitAttestation
  // -------------------------------------------------------------------------
  describe("submitAttestation", function () {
    async function withPendingRequest() {
      const base = await deployFixture();
      const { engine, requester, notaId } = base;
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      return base;
    }

    it("only staked validators can attest", async function () {
      const { engine, deployer, notaId } = await loadFixture(withPendingRequest);
      // deployer is not a validator
      await expect(engine.connect(deployer).submitAttestation(notaId, true))
        .to.be.revertedWithCustomError(engine, "NotAValidator");
    });

    it("prevents double voting", async function () {
      const { engine, validators, notaId } = await loadFixture(withPendingRequest);
      await engine.connect(validators[0]).submitAttestation(notaId, true);
      await expect(engine.connect(validators[0]).submitAttestation(notaId, true))
        .to.be.revertedWithCustomError(engine, "AlreadyVoted");
    });

    it("emits AttestationSubmitted", async function () {
      const { engine, validators, notaId } = await loadFixture(withPendingRequest);
      await expect(engine.connect(validators[0]).submitAttestation(notaId, true))
        .to.emit(engine, "AttestationSubmitted")
        .withArgs((v: bigint) => v > 0n, validators[0].address, true);
    });

    it("reverts when the file has no open request", async function () {
      const { engine, validators } = await loadFixture(withPendingRequest);
      await expect(engine.connect(validators[0]).submitAttestation(ZeroHash, true)).to.be.revertedWithCustomError(
        engine,
        "RequestNotFound",
      );
    });

    it("reports the running tally", async function () {
      const ctx = await loadFixture(withPendingRequest);
      await vote(ctx, ctx.notaId, 1, 1);
      const tally = await ctx.engine.getAttestations(ctx.notaId);
      expect(tally.requestId).to.equal(1);
      expect(tally.approvals).to.equal(1);
      expect(tally.rejections).to.equal(1);
      expect(tally.resolved).to.equal(false);
    });
  });

  // -------------------------------------------------------------------------
  // Quorum and consensus
  // -------------------------------------------------------------------------
  describe("Quorum -- BASIC (3 approvals, 67%)", function () {
    it("resolves VERIFIED when quorum reached with all approvals", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, notaId } = ctx;

      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, QUORUM_BASIC - 1);
      await expect(engine.connect(ctx.validators[QUORUM_BASIC - 1]).submitAttestation(notaId, true))
        .to.emit(engine, "VerificationResolved")
        .withArgs(1, notaId, true, 3, 0);

      const record = await registry.getNota(notaId);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.BASIC);
      expect((await engine.getRequest(1)).resolved).to.equal(true);
    });

    it("makes the verified file canonical for its resource", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, notaId } = ctx;
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(ZeroHash);

      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, QUORUM_BASIC - 1);
      await expect(engine.connect(ctx.validators[QUORUM_BASIC - 1]).submitAttestation(notaId, true))
        .to.emit(registry, "CanonicalChanged")
        .withArgs(CONTESTED_ID, notaId);

      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(notaId);
      expect((await registry.getResource(CONTESTED_ID)).canonical).to.equal(notaId);
    });

    it("splits the fee among the approving validators", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, nota, requester, validators, notaId } = ctx;
      const before = await Promise.all(validators.slice(0, 3).map((v) => nota.balanceOf(v.address)));

      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, QUORUM_BASIC);

      for (let i = 0; i < 3; i++) {
        expect(await nota.balanceOf(validators[i].address)).to.equal(before[i] + FEE_BASIC / 3n);
      }
    });

    it("returns the file to REGISTERED when the quorum rejects (2 reject, 1 approve)", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, notaId } = ctx;

      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      // 1 approve, 2 reject = 33% approval < 67%
      await vote(ctx, notaId, 1, 1);
      await expect(engine.connect(ctx.validators[2]).submitAttestation(notaId, false))
        .to.emit(engine, "VerificationResolved")
        .withArgs(1, notaId, false, 1, 2);

      expect((await registry.getNota(notaId)).status).to.equal(Status.REGISTERED);
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(ZeroHash);
    });

    it("partial refund to requester on rejection, remainder to the fee manager", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, nota, requester, feeManager, notaId } = ctx;
      const feeManagerAddr = await feeManager.getAddress();
      const engineAddr = await engine.getAddress();
      const balBefore = await nota.balanceOf(requester.address);
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, 1, 2);

      // 50% refund of FEE_BASIC
      const refund = FEE_BASIC / 2n;
      const remainder = FEE_BASIC - refund;
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore - FEE_BASIC + refund);
      expect(await nota.balanceOf(feeManagerAddr)).to.equal(remainder);
      // The engine keeps nothing, and leaves the fee manager no allowance to draw on.
      expect(await nota.balanceOf(engineAddr)).to.equal(0n);
      expect(await nota.allowance(engineAddr, feeManagerAddr)).to.equal(0n);
    });

    it("the remainder of a rejected fee is counted by the fee manager and can be distributed", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, nota, requester, feeManager, treasury, validators, notaId } = ctx;
      const engineAddr = await engine.getAddress();
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);

      const remainder = FEE_BASIC / 2n;
      await vote(ctx, notaId, 1, 1);
      await expect(engine.connect(validators[2]).submitAttestation(notaId, false))
        .to.emit(feeManager, "FeeCollected")
        .withArgs(engineAddr, remainder, 0); // FeeType.VERIFICATION

      // A plain transfer would have left pendingFees at zero and the NOTA stranded.
      expect(await feeManager.pendingFees()).to.equal(remainder);
      expect(await feeManager.feesCollectedByType(0)).to.equal(remainder);

      // 50 NOTA: 5 burned, 10 to treasury, 35 between the validators named.
      const treasuryBefore = await nota.balanceOf(treasury.address);
      await feeManager.distributeFees([validators[0].address, validators[1].address]);
      expect(await nota.balanceOf(BURN_ADDRESS)).to.equal(parseEther("5"));
      expect(await nota.balanceOf(treasury.address)).to.equal(treasuryBefore + parseEther("10"));
      expect(await feeManager.pendingReward(validators[0].address)).to.equal(parseEther("17.5"));
      expect(await feeManager.pendingReward(validators[1].address)).to.equal(parseEther("17.5"));
      expect(await feeManager.pendingFees()).to.equal(0n);
    });

    it("a rejection waits while the fee manager is paused, and resolves once it is not", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, feeManager, validators, notaId } = ctx;
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, 1, 1);

      // The deciding vote would resolve the request as rejected and pay the fee
      // manager. Paused, the fee manager refuses, and the whole vote reverts.
      await feeManager.pause();
      await expect(engine.connect(validators[2]).submitAttestation(notaId, false))
        .to.be.revertedWithCustomError(feeManager, "EnforcedPause");
      expect((await registry.getNota(notaId)).status).to.equal(Status.PENDING);

      await feeManager.unpause();
      await expect(engine.connect(validators[2]).submitAttestation(notaId, false))
        .to.emit(engine, "VerificationResolved")
        .withArgs(1, notaId, false, 1, 2);
      expect((await registry.getNota(notaId)).status).to.equal(Status.REGISTERED);
    });

    it("an approval does not depend on the fee manager", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, feeManager, notaId } = ctx;
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await feeManager.pause();
      await vote(ctx, notaId, QUORUM_BASIC);
      expect((await registry.getNota(notaId)).status).to.equal(Status.VERIFIED);
      expect(await feeManager.pendingFees()).to.equal(0n);
    });

    it("a rejected file can be submitted again", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, requester, notaId } = ctx;
      await engine.connect(requester).requestVerification(notaId, Level.BASIC);
      await vote(ctx, notaId, 0, 3);
      expect((await registry.getNota(notaId)).status).to.equal(Status.REGISTERED);

      await expect(engine.connect(requester).requestVerification(notaId, Level.BASIC))
        .to.emit(engine, "VerificationRequested")
        .withArgs(2, notaId, Level.BASIC, requester.address, FEE_BASIC);
      // Validators vote once per request, so they may vote again on the new one.
      await vote(ctx, notaId, 3);
      expect((await registry.getNota(notaId)).status).to.equal(Status.VERIFIED);
    });
  });

  describe("Quorum -- ENHANCED (7 attestations, 75%)", function () {
    async function withEnhancedRequest() {
      const base = await deployFixture();
      await base.engine.connect(base.requester).requestVerification(base.notaId, Level.ENHANCED);
      return base;
    }

    it("resolves VERIFIED with 6 approvals out of 7 (>75%)", async function () {
      const ctx = await loadFixture(withEnhancedRequest);
      // 6 approve, 1 reject = 85.7%
      await vote(ctx, ctx.notaId, 6, 1);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.ENHANCED);
    });

    it("returns to REGISTERED when approval < 75%", async function () {
      const ctx = await loadFixture(withEnhancedRequest);
      // 5 approve, 2 reject = 71.4%
      await vote(ctx, ctx.notaId, 5, 2);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.REGISTERED);
      expect(record.level).to.equal(Level.BASIC);
    });
  });

  describe("Quorum -- INSTITUTIONAL (15 attestations, 75%)", function () {
    async function withInstitutionalRequest() {
      const base = await deployFixture();
      await base.engine.connect(base.requester).requestVerification(base.notaId, Level.INSTITUTIONAL);
      return base;
    }

    it("resolves VERIFIED with 12 approvals out of 15 (80%)", async function () {
      const ctx = await loadFixture(withInstitutionalRequest);
      await vote(ctx, ctx.notaId, 12, 3);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.INSTITUTIONAL);
    });

    it("does not resolve before quorum of 15", async function () {
      const ctx = await loadFixture(withInstitutionalRequest);
      await vote(ctx, ctx.notaId, 14);

      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.PENDING);
      expect(await ctx.registry.canonicalOf(CONTESTED_ID)).to.equal(ZeroHash);
    });
  });

  // -------------------------------------------------------------------------
  // Succession and the canonical file
  // -------------------------------------------------------------------------
  describe("Canonical file", function () {
    async function verifiedFixture() {
      const base = await deployFixture();
      await base.engine.connect(base.requester).requestVerification(base.notaId, Level.BASIC);
      await vote(base, base.notaId, QUORUM_BASIC);
      return base;
    }

    it("raising the level: the successor replaces the verified file only once it is verified itself", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const { engine, registry, requester } = ctx;
      const successor = await ctx.mintClaim(ctx.issuerA, (c) => {
        c.supersedes = ctx.notaId;
        c.resource.name = "Same contract, higher level";
      });

      await engine.connect(requester).requestVerification(successor, Level.ENHANCED);
      await vote(ctx, successor, 6);
      // Still in progress: the resource keeps its verified file.
      expect((await registry.getNota(ctx.notaId)).status).to.equal(Status.VERIFIED);
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(ctx.notaId);

      await vote(ctx, successor, 1, 0, 6);
      expect((await registry.getNota(ctx.notaId)).status).to.equal(Status.SUPERSEDED);
      const record = await registry.getNota(successor);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.ENHANCED);
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(successor);
    });

    it("a rejected successor leaves the verified file in place", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const successor = await ctx.mintClaim(ctx.issuerA, (c) => {
        c.supersedes = ctx.notaId;
        c.resource.name = "Rejected change";
      });
      await ctx.engine.connect(ctx.requester).requestVerification(successor, Level.BASIC);
      await vote(ctx, successor, 0, 3);

      expect((await ctx.registry.getNota(successor)).status).to.equal(Status.REGISTERED);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.VERIFIED);
      expect(await ctx.registry.canonicalOf(CONTESTED_ID)).to.equal(ctx.notaId);
    });

    it("when two issuers' requests are open at once, the first approval takes the slot", async function () {
      const ctx = await loadFixture(deployFixture);
      const { engine, registry, nota, requester } = ctx;
      const competing = await ctx.mintClaim(ctx.issuerB);

      // Both requests pass the prerequisites: the resource has no canonical file yet.
      await engine.connect(requester).requestVerification(ctx.notaId, Level.BASIC);
      await engine.connect(requester).requestVerification(competing, Level.BASIC);

      await vote(ctx, ctx.notaId, QUORUM_BASIC);
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(ctx.notaId);

      // The second quorum also approves, but a resource has one verified issuer at a time.
      const balBefore = await nota.balanceOf(requester.address);
      const heldBefore = await nota.balanceOf(await engine.getAddress());
      await vote(ctx, competing, QUORUM_BASIC - 1, 0, 3);
      await expect(engine.connect(ctx.validators[5]).submitAttestation(competing, true))
        .to.emit(engine, "VerificationResolved")
        .withArgs(2, competing, false, 3, 0);

      expect((await registry.getNota(competing)).status).to.equal(Status.REGISTERED);
      expect(await registry.canonicalOf(CONTESTED_ID)).to.equal(ctx.notaId);
      // Settled as a rejection: half the fee back to the requester, none of it left behind.
      expect(await nota.balanceOf(requester.address)).to.equal(balBefore + FEE_BASIC / 2n);
      expect(await nota.balanceOf(await engine.getAddress())).to.equal(heldBefore - FEE_BASIC);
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
      const { engine, requester, notaId } = await loadFixture(deployFixture);
      await engine.pause();
      await expect(engine.connect(requester).requestVerification(notaId, Level.BASIC))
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
