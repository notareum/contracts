import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { ZeroAddress, ZeroHash, keccak256, parseEther, toUtf8Bytes } from "ethers";
import type { NotareumNotaRegistry } from "../typechain-types";
import {
  ALIAS_FEE,
  Control,
  Level,
  NOTA_TYPES,
  ROLE,
  ResourceType,
  Status,
  addressContent,
  deployRegistryFixture,
  fromEvent,
  jcs,
  mintNota,
  notaIdOf,
  resourceIdOf,
  signNota,
  toStruct,
  type NotaContent,
} from "./helpers/nota";
import { deployProxy } from "./helpers/deploy";

type Ctx = Awaited<ReturnType<typeof deployRegistryFixture>>;

describe("NotaRegistry", function () {
  /** A file by `issuer` about their own address. */
  async function mintOwn(ctx: Ctx, issuer = ctx.alice, change: (c: NotaContent) => void = () => {}) {
    const c = await addressContent(issuer.address);
    change(c);
    return { ...(await mintNota(ctx.registry, issuer, c)), content: c };
  }

  /** The next version of the issuer's file about their own address. */
  async function mintSuccessor(ctx: Ctx, head: string, issuer = ctx.alice, name = "Next version") {
    return mintOwn(ctx, issuer, (c) => {
      c.supersedes = head;
      c.resource.name = name;
    });
  }

  /** Takes a REGISTERED file through an approved request, as the engine does. */
  async function verify(registry: NotareumNotaRegistry, notaId: string, level: number = Level.BASIC) {
    await registry.setStatus(notaId, Status.PENDING);
    return registry.setVerified(notaId, level);
  }

  async function mintedFixture() {
    const ctx = await deployRegistryFixture();
    const minted = await mintOwn(ctx);
    const resourceId = resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address);
    return { ...ctx, notaId: minted.notaId, content: minted.content, resourceId };
  }

  async function verifiedFixture() {
    const ctx = await mintedFixture();
    await verify(ctx.registry, ctx.notaId, Level.ENHANCED);
    return ctx;
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------
  describe("Deployment", function () {
    it("starts with the v1.1 parameters", async function () {
      const { registry, gate, nota, feeCollector } = await loadFixture(deployRegistryFixture);
      expect(await registry.nota()).to.equal(await nota.getAddress());
      expect(await registry.mintFee()).to.equal(0);
      expect(await registry.MAX_MINT_FEE()).to.equal(parseEther("10"));
      expect(await registry.aliasFee()).to.equal(ALIAS_FEE);
      expect(await registry.feeCollector()).to.equal(feeCollector.address);
      expect(await registry.maxMetadataBytes()).to.equal(32_768);
      expect(await registry.FORMAT_MAX_METADATA_BYTES()).to.equal(32_768);
      expect(await registry.conformanceGate()).to.equal(await gate.getAddress());
      expect(await registry.ruleset()).to.equal(1);
    });

    it("registers the six well-known types under lowercase names", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      const names = ["address", "transaction", "contract", "ipfs", "nft", "metadata"];
      for (let typeId = 0; typeId < names.length; typeId++) {
        expect(await registry.validResourceTypes(typeId)).to.equal(true);
        expect(await registry.resourceTypeNames(typeId)).to.equal(names[typeId]);
        expect(await registry.resourceTypeIdByName(keccak256(toUtf8Bytes(names[typeId])))).to.equal(typeId + 1);
      }
      expect(await registry.resourceTypeCount()).to.equal(6);
      expect(await registry.resourceTypeIdByName(keccak256(toUtf8Bytes("ADDRESS")))).to.equal(0);
    });

    it("cannot mint until a Conformance Gate is set", async function () {
      const { accessManager, nota, alice, feeCollector } = await loadFixture(deployRegistryFixture);
      const bare = await deployProxy<NotareumNotaRegistry>("NotareumNotaRegistry", [
        await nota.getAddress(),
        ALIAS_FEE,
        feeCollector.address,
        await accessManager.getAddress(),
      ]);
      const c = await addressContent(alice.address);
      await expect(bare.connect(alice).mint(toStruct(c), "0x", "0x")).to.be.revertedWithCustomError(
        bare,
        "ConformanceGateNotSet",
      );
    });

    it("rejects zero addresses in the initializer", async function () {
      const { accessManager, nota, feeCollector } = await loadFixture(deployRegistryFixture);
      const factory = await ethers.getContractFactory("NotareumNotaRegistry");
      const authority = await accessManager.getAddress();
      const init = (...args: unknown[]) => deployProxy("NotareumNotaRegistry", args);
      await expect(init(ZeroAddress, ALIAS_FEE, feeCollector.address, authority)).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
      await expect(init(await nota.getAddress(), ALIAS_FEE, ZeroAddress, authority)).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
    });
  });

  // -------------------------------------------------------------------------
  // mint
  // -------------------------------------------------------------------------
  describe("mint", function () {
    it("writes the record with the signer as issuer, whoever submits", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      c.expiresAt = (await time.latest()) + 30 * 24 * 3600;
      const { notaId, receipt } = await mintNota(ctx.registry, ctx.alice, c, {
        metadata: { tags: ["a"] },
        sender: ctx.relayer,
      });
      const block = await ethers.provider.getBlock(receipt.blockNumber);

      const record = await ctx.registry.getNota(notaId);
      expect(record.resourceId).to.equal(resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address));
      expect(record.issuer).to.equal(ctx.alice.address);
      expect(record.metadataHash).to.equal(keccak256(toUtf8Bytes('{"tags":["a"]}')));
      expect(record.supersedes).to.equal(ZeroHash);
      expect(record.supersededBy).to.equal(ZeroHash);
      expect(record.status).to.equal(Status.REGISTERED);
      expect(record.level).to.equal(Level.BASIC);
      expect(record.controlProof).to.equal(Control.SELF);
      expect(record.ruleset).to.equal(1);
      expect(record.mintedAt).to.equal(block!.timestamp);
      expect(record.expiresAt).to.equal(c.expiresAt);
      expect(record.updatedAt).to.equal(block!.timestamp);
    });

    it("returns the notaId and agrees with hashNota", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, ctx.domain, c);
      const notaId = notaIdOf(ctx.domain, c);
      expect(await ctx.registry.hashNota(toStruct(c))).to.equal(notaId);
      expect(await ctx.registry.connect(ctx.alice).mint.staticCall(toStruct(c), "0x", signature)).to.equal(notaId);
    });

    it("records a resource the first time a file is minted for it, and only then", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const resourceId = resourceIdOf(ResourceType.ADDRESS, 137, ctx.alice.address);
      expect((await ctx.registry.getResource(resourceId)).identifier).to.equal("0x");

      await mintOwn(ctx, ctx.alice, (c) => void (c.chain.chainId = 137));
      const info = await ctx.registry.getResource(resourceId);
      expect(info.resourceType).to.equal(ResourceType.ADDRESS);
      expect(info.chainId).to.equal(137);
      expect(ethers.toUtf8String(info.identifier)).to.equal(ctx.alice.address);
      expect(info.canonical).to.equal(ZeroHash);
      expect(await ctx.registry.computeResourceId(info.resourceType, info.chainId, info.identifier)).to.equal(resourceId);
    });

    it("lets several issuers mint files about one resource, each with their own head", async function () {
      const ctx = await loadFixture(mintedFixture);
      // Bob's claim about alice's address does not block her and is not blocked by her.
      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      const bobs = await mintNota(ctx.registry, ctx.bob, c);

      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(ctx.notaId);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.bob.address)).to.equal(bobs.notaId);
      expect((await ctx.registry.getNota(ctx.notaId)).controlProof).to.equal(Control.SELF);
      expect((await ctx.registry.getNota(bobs.notaId)).controlProof).to.equal(Control.CLAIMED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
    });

    it("emits everything needed to reconstruct the file from its notaId", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      c.resource.name = "Alice";
      c.resource.description = "Receive address";
      const minted = await mintNota(ctx.registry, ctx.alice, c, { metadata: { tags: ["personal"] }, sender: ctx.relayer });

      const [log] = await ctx.registry.queryFilter(ctx.registry.filters.NotaMinted(minted.notaId));
      expect(log.args.resourceId).to.equal(resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address));
      expect(log.args.issuer).to.equal(ctx.alice.address);
      expect(log.args.ruleset).to.equal(1);
      expect(log.args.controlProof).to.equal(Control.SELF);
      expect(log.args.metadata).to.equal(minted.metadata);
      expect(log.args.signature).to.equal(minted.signature);

      // CONT, recomputed identity, and the signature check a reader performs.
      const content = fromEvent(log.args.nota);
      expect(jcs(content)).to.equal(jcs(c));
      expect(notaIdOf(ctx.domain, content)).to.equal(minted.notaId);
      expect(keccak256(log.args.metadata)).to.equal(content.metadataHash);
      expect(ethers.verifyTypedData(ctx.domain, NOTA_TYPES, content, log.args.signature)).to.equal(content.issuer.account);
    });

    it("charges nothing while mintFee is zero and no alias is registered", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      // `outsider` holds no NOTA and has approved nothing.
      const c = await addressContent(ctx.alice.address);
      await expect(mintNota(ctx.registry, ctx.alice, c, { sender: ctx.outsider })).to.not.be.reverted;
    });
  });

  // -------------------------------------------------------------------------
  // Succession
  // -------------------------------------------------------------------------
  describe("Succession", function () {
    it("supersedes a REGISTERED predecessor at once", async function () {
      const ctx = await loadFixture(mintedFixture);
      const next = await mintSuccessor(ctx, ctx.notaId);

      await expect(next.tx).to.emit(ctx.registry, "StatusChanged").withArgs(ctx.notaId, Status.REGISTERED, Status.SUPERSEDED);
      const predecessor = await ctx.registry.getNota(ctx.notaId);
      expect(predecessor.status).to.equal(Status.SUPERSEDED);
      expect(predecessor.supersededBy).to.equal(next.notaId);
      const successor = await ctx.registry.getNota(next.notaId);
      expect(successor.status).to.equal(Status.REGISTERED);
      expect(successor.supersedes).to.equal(ctx.notaId);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(next.notaId);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(false);
      expect(await ctx.registry.isLive(next.notaId)).to.equal(true);
    });

    it("keeps a VERIFIED predecessor verified and canonical until the successor is verified", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const next = await mintSuccessor(ctx, ctx.notaId);

      let predecessor = await ctx.registry.getNota(ctx.notaId);
      expect(predecessor.status).to.equal(Status.VERIFIED);
      expect(predecessor.supersededBy).to.equal(next.notaId);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(next.notaId);
      expect((await ctx.registry.getNota(next.notaId)).status).to.equal(Status.REGISTERED);

      // The successor is verified on its own, at its own level.
      await ctx.registry.setStatus(next.notaId, Status.PENDING);
      await expect(ctx.registry.setVerified(next.notaId, Level.INSTITUTIONAL))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.VERIFIED, Status.SUPERSEDED)
        .and.to.emit(ctx.registry, "CanonicalChanged")
        .withArgs(ctx.resourceId, next.notaId);

      predecessor = await ctx.registry.getNota(ctx.notaId);
      expect(predecessor.status).to.equal(Status.SUPERSEDED);
      expect(predecessor.level).to.equal(Level.ENHANCED);
      expect((await ctx.registry.getNota(next.notaId)).level).to.equal(Level.INSTITUTIONAL);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(next.notaId);
    });

    it("supersedes the verified file when a later successor in the chain is verified", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const second = await mintSuccessor(ctx, ctx.notaId, ctx.alice, "Second");
      const third = await mintSuccessor(ctx, second.notaId, ctx.alice, "Third");

      expect((await ctx.registry.getNota(second.notaId)).status).to.equal(Status.SUPERSEDED);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.VERIFIED);

      await verify(ctx.registry, third.notaId);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.SUPERSEDED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(third.notaId);
    });
  });

  // -------------------------------------------------------------------------
  // Aliases
  // -------------------------------------------------------------------------
  describe("Aliases", function () {
    async function aliasFixture() {
      const ctx = await deployRegistryFixture();
      const minted = await mintOwn(ctx, ctx.alice, (c) => void (c.resource.alias = "alice.nota"));
      return { ...ctx, notaId: minted.notaId, tx: minted.tx, resourceId: resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address) };
    }

    it("binds an alias to the file's resource and issuer for aliasFee", async function () {
      const ctx = await loadFixture(aliasFixture);
      await expect(ctx.tx).to.emit(ctx.registry, "AliasRegistered").withArgs(ctx.resourceId, ctx.alice.address, "alice.nota");
      await expect(ctx.tx).to.changeTokenBalances(ctx.nota, [ctx.alice, ctx.feeCollector], [-ALIAS_FEE, ALIAS_FEE]);

      const info = await ctx.registry.aliasInfo("alice.nota");
      expect(info.resourceId).to.equal(ctx.resourceId);
      expect(info.owner).to.equal(ctx.alice.address);
      expect(await ctx.registry.resolveAlias("alice.nota")).to.equal(ctx.notaId);
    });

    it("reports an unbound alias as zero", async function () {
      const ctx = await loadFixture(aliasFixture);
      expect(await ctx.registry.resolveAlias("nobody.nota")).to.equal(ZeroHash);
      const info = await ctx.registry.aliasInfo("nobody.nota");
      expect(info.resourceId).to.equal(ZeroHash);
      expect(info.owner).to.equal(ZeroAddress);
    });

    it("follows the head, and does not charge a successor again", async function () {
      const ctx = await loadFixture(aliasFixture);
      const same = await mintOwn(ctx, ctx.alice, (c) => {
        c.supersedes = ctx.notaId;
        c.resource.alias = "alice.nota";
        c.resource.name = "Second";
      });
      await expect(same.tx).to.changeTokenBalance(ctx.nota, ctx.alice, 0);
      await expect(same.tx).to.not.emit(ctx.registry, "AliasRegistered");
      expect(await ctx.registry.resolveAlias("alice.nota")).to.equal(same.notaId);

      // A successor that leaves the alias out keeps the binding too.
      const bare = await mintSuccessor(ctx, same.notaId, ctx.alice, "Third");
      expect(await ctx.registry.resolveAlias("alice.nota")).to.equal(bare.notaId);
    });

    it("lets an issuer add an alias to an existing file by minting a successor", async function () {
      const ctx = await loadFixture(mintedFixture);
      const next = await mintOwn(ctx, ctx.alice, (c) => {
        c.supersedes = ctx.notaId;
        c.resource.alias = "alice.nota";
      });
      await expect(next.tx).to.changeTokenBalance(ctx.nota, ctx.feeCollector, ALIAS_FEE);
      expect(await ctx.registry.resolveAlias("alice.nota")).to.equal(next.notaId);
    });

    it("resolves to zero once the claim has no live file", async function () {
      const ctx = await loadFixture(aliasFixture);
      await ctx.registry.connect(ctx.alice).revoke(ctx.notaId);
      expect(await ctx.registry.resolveAlias("alice.nota")).to.equal(ZeroHash);
      // The binding itself is permanent.
      expect((await ctx.registry.aliasInfo("alice.nota")).owner).to.equal(ctx.alice.address);
    });
  });

  // -------------------------------------------------------------------------
  // setStatus
  // -------------------------------------------------------------------------
  describe("setStatus", function () {
    it("is restricted to ROLE_OPERATOR", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expect(ctx.registry.connect(ctx.alice).setStatus(ctx.notaId, Status.PENDING)).to.be.revertedWithCustomError(
        ctx.registry,
        "AccessManagedUnauthorized",
      );
      await expect(ctx.registry.connect(ctx.arbitrator).setStatus(ctx.notaId, Status.DISPUTED)).to.be.revertedWithCustomError(
        ctx.registry,
        "AccessManagedUnauthorized",
      );
    });

    it("reverts for a notaId that was never minted", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expect(ctx.registry.setStatus(keccak256("0x01"), Status.PENDING)).to.be.revertedWithCustomError(
        ctx.registry,
        "NotaNotFound",
      );
    });

    it("moves a file through a rejected verification request", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expect(ctx.registry.setStatus(ctx.notaId, Status.PENDING))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.REGISTERED, Status.PENDING);
      await expect(ctx.registry.setStatus(ctx.notaId, Status.REGISTERED))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.PENDING, Status.REGISTERED);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REGISTERED);
    });

    it("moves a registered file through a rejected content report", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(true);
      // It returns to the status it was disputed from, and to no other.
      await expect(ctx.registry.setStatus(ctx.notaId, Status.VERIFIED))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.DISPUTED, Status.VERIFIED);
      await ctx.registry.setStatus(ctx.notaId, Status.REGISTERED);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REGISTERED);
    });

    it("moves a verified file through a rejected content report, keeping its level and slot", async function () {
      const ctx = await loadFixture(verifiedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);

      // Not canonical for readers while disputed, but the slot is not free for others.
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
      expect((await ctx.registry.getResource(ctx.resourceId)).canonical).to.equal(ZeroHash);
      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      const bobs = await mintNota(ctx.registry, ctx.bob, c);
      expect(await ctx.registry.isVerifiable(bobs.notaId)).to.equal(false);

      await expect(ctx.registry.setStatus(ctx.notaId, Status.REGISTERED))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.DISPUTED, Status.REGISTERED);
      await ctx.registry.setStatus(ctx.notaId, Status.VERIFIED);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.ENHANCED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);
    });

    it("revokes a file whose report is upheld, clearing its pointers", async function () {
      const ctx = await loadFixture(verifiedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
      await expect(ctx.registry.setStatus(ctx.notaId, Status.REVOKED))
        .to.emit(ctx.registry, "NotaRevoked")
        .withArgs(ctx.notaId, ctx.alice.address)
        .and.to.emit(ctx.registry, "CanonicalChanged")
        .withArgs(ctx.resourceId, ZeroHash);

      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REVOKED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(ZeroHash);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(false);
    });

    it("refuses transitions that are not in the lifecycle", async function () {
      const ctx = await loadFixture(mintedFixture);
      const refuse = async (from: number, to: number) =>
        expect(ctx.registry.setStatus(ctx.notaId, to))
          .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
          .withArgs(ctx.notaId, from, to);

      // REGISTERED
      await refuse(Status.REGISTERED, Status.REGISTERED);
      await refuse(Status.REGISTERED, Status.VERIFIED);
      await refuse(Status.REGISTERED, Status.REVOKED);
      await refuse(Status.REGISTERED, Status.SUPERSEDED);
      // PENDING: verification carries a level and goes through setVerified
      await ctx.registry.setStatus(ctx.notaId, Status.PENDING);
      await refuse(Status.PENDING, Status.VERIFIED);
      await refuse(Status.PENDING, Status.DISPUTED);
      await refuse(Status.PENDING, Status.REVOKED);
      // VERIFIED
      await ctx.registry.setVerified(ctx.notaId, Level.BASIC);
      await refuse(Status.VERIFIED, Status.REGISTERED);
      await refuse(Status.VERIFIED, Status.PENDING);
      await refuse(Status.VERIFIED, Status.REVOKED);
      // REVOKED is terminal
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
      await refuse(Status.DISPUTED, Status.PENDING);
      await refuse(Status.DISPUTED, Status.SUPERSEDED);
      await ctx.registry.setStatus(ctx.notaId, Status.REVOKED);
      for (const to of [Status.REGISTERED, Status.PENDING, Status.VERIFIED, Status.DISPUTED]) {
        await refuse(Status.REVOKED, to);
      }
    });

    it("treats SUPERSEDED as terminal", async function () {
      const ctx = await loadFixture(mintedFixture);
      await mintSuccessor(ctx, ctx.notaId);
      for (const to of [Status.REGISTERED, Status.PENDING, Status.DISPUTED, Status.REVOKED]) {
        await expect(ctx.registry.setStatus(ctx.notaId, to)).to.be.revertedWithCustomError(
          ctx.registry,
          "InvalidStatusTransition",
        );
      }
    });

    it("opens a request only for a file that meets the prerequisites", async function () {
      const ctx = await loadFixture(verifiedFixture);
      // Another issuer's file about the same resource: the canonical slot is taken.
      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      const bobs = await mintNota(ctx.registry, ctx.bob, c);
      expect(await ctx.registry.isVerifiable(bobs.notaId)).to.equal(false);
      await expect(ctx.registry.setStatus(bobs.notaId, Status.PENDING))
        .to.be.revertedWithCustomError(ctx.registry, "NotVerifiable")
        .withArgs(bobs.notaId);

      // The canonical issuer's own successor may be submitted.
      const next = await mintSuccessor(ctx, ctx.notaId);
      expect(await ctx.registry.isVerifiable(next.notaId)).to.equal(true);
      await ctx.registry.setStatus(next.notaId, Status.PENDING);
    });
  });

  // -------------------------------------------------------------------------
  // setVerified
  // -------------------------------------------------------------------------
  describe("setVerified", function () {
    it("is restricted to ROLE_OPERATOR", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.PENDING);
      await expect(ctx.registry.connect(ctx.alice).setVerified(ctx.notaId, Level.BASIC)).to.be.revertedWithCustomError(
        ctx.registry,
        "AccessManagedUnauthorized",
      );
    });

    it("records the level and makes the file canonical", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.PENDING);
      await expect(ctx.registry.setVerified(ctx.notaId, Level.INSTITUTIONAL))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.PENDING, Status.VERIFIED)
        .and.to.emit(ctx.registry, "CanonicalChanged")
        .withArgs(ctx.resourceId, ctx.notaId);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.VERIFIED);
      expect(record.level).to.equal(Level.INSTITUTIONAL);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);
      expect((await ctx.registry.getResource(ctx.resourceId)).canonical).to.equal(ctx.notaId);
    });

    it("requires a PENDING file", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expect(ctx.registry.setVerified(ctx.notaId, Level.BASIC))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.REGISTERED, Status.VERIFIED);
      await expect(ctx.registry.setVerified(keccak256("0x01"), Level.BASIC)).to.be.revertedWithCustomError(
        ctx.registry,
        "NotaNotFound",
      );
    });

    it("cannot give a resource a second verified issuer", async function () {
      const ctx = await loadFixture(mintedFixture);
      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      const bobs = await mintNota(ctx.registry, ctx.bob, c);

      // Both requests are opened while the slot is free; alice's is approved first.
      await ctx.registry.setStatus(ctx.notaId, Status.PENDING);
      await ctx.registry.setStatus(bobs.notaId, Status.PENDING);
      await ctx.registry.setVerified(ctx.notaId, Level.BASIC);

      expect(await ctx.registry.canonicalHeldByOther(bobs.notaId)).to.equal(true);
      await expect(ctx.registry.setVerified(bobs.notaId, Level.BASIC))
        .to.be.revertedWithCustomError(ctx.registry, "CanonicalSlotTaken")
        .withArgs(ctx.resourceId, ctx.notaId);
      await ctx.registry.setStatus(bobs.notaId, Status.REGISTERED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);
    });

    it("supersedes a disputed predecessor when its dispute ends, if the successor was verified meanwhile", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const next = await mintSuccessor(ctx, ctx.notaId);
      await ctx.registry.setStatus(next.notaId, Status.PENDING);
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
      await ctx.registry.setVerified(next.notaId, Level.BASIC);

      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(next.notaId);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.DISPUTED);

      // The report is rejected: the file would return to VERIFIED, but it has been replaced.
      await expect(ctx.registry.setStatus(ctx.notaId, Status.VERIFIED))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.DISPUTED, Status.SUPERSEDED);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(next.notaId);
    });
  });

  // -------------------------------------------------------------------------
  // revoke
  // -------------------------------------------------------------------------
  describe("revoke", function () {
    it("only the issuer may revoke", async function () {
      const ctx = await loadFixture(mintedFixture);
      for (const caller of [ctx.bob, ctx.deployer, ctx.relayer]) {
        await expect(ctx.registry.connect(caller).revoke(ctx.notaId))
          .to.be.revertedWithCustomError(ctx.registry, "NotIssuer")
          .withArgs(ctx.notaId, caller.address);
      }
      await expect(ctx.registry.connect(ctx.alice).revoke(keccak256("0x01"))).to.be.revertedWithCustomError(
        ctx.registry,
        "NotaNotFound",
      );
    });

    it("revokes a REGISTERED file and frees the issuer to mint afresh", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId))
        .to.emit(ctx.registry, "StatusChanged")
        .withArgs(ctx.notaId, Status.REGISTERED, Status.REVOKED)
        .and.to.emit(ctx.registry, "NotaRevoked")
        .withArgs(ctx.notaId, ctx.alice.address);

      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REVOKED);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(false);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(ZeroHash);

      // With no live file, the next one supersedes nothing.
      const fresh = await mintOwn(ctx, ctx.alice, (c) => void (c.resource.name = "Fresh"));
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(fresh.notaId);
      // The revoked record stays in the registry.
      expect((await ctx.registry.getNota(ctx.notaId)).mintedAt).to.not.equal(0);
    });

    it("clears the canonical pointer when a VERIFIED file is revoked", async function () {
      const ctx = await loadFixture(verifiedFixture);
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId))
        .to.emit(ctx.registry, "CanonicalChanged")
        .withArgs(ctx.resourceId, ZeroHash);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REVOKED);
    });

    it("cannot revoke while a request or a report is open, or twice", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.setStatus(ctx.notaId, Status.PENDING);
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.PENDING, Status.REVOKED);
      await ctx.registry.setStatus(ctx.notaId, Status.REGISTERED);
      await ctx.registry.setStatus(ctx.notaId, Status.DISPUTED);
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.DISPUTED, Status.REVOKED);
      await ctx.registry.setStatus(ctx.notaId, Status.REGISTERED);
      await ctx.registry.connect(ctx.alice).revoke(ctx.notaId);
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId))
        .to.be.revertedWithCustomError(ctx.registry, "InvalidStatusTransition")
        .withArgs(ctx.notaId, Status.REVOKED, Status.REVOKED);
    });

    it("makes the verified predecessor the head again when its pending successor is revoked", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const next = await mintSuccessor(ctx, ctx.notaId);
      await ctx.registry.connect(ctx.alice).revoke(next.notaId);

      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(ctx.notaId);
      const predecessor = await ctx.registry.getNota(ctx.notaId);
      expect(predecessor.status).to.equal(Status.VERIFIED);
      expect(predecessor.supersededBy).to.equal(ZeroHash);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);

      // The next version supersedes the verified file again.
      const again = await mintSuccessor(ctx, ctx.notaId, ctx.alice, "Third");
      expect((await ctx.registry.getNota(ctx.notaId)).supersededBy).to.equal(again.notaId);
    });

    it("leaves the successor as head when the verified predecessor is revoked", async function () {
      const ctx = await loadFixture(verifiedFixture);
      const next = await mintSuccessor(ctx, ctx.notaId);
      await ctx.registry.connect(ctx.alice).revoke(ctx.notaId);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(next.notaId);
      expect(await ctx.registry.isVerifiable(next.notaId)).to.equal(true);
    });

    it("lets a contract issuer revoke", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const wallet = await (await ethers.getContractFactory("MockERC1271Wallet")).deploy(ctx.alice.address);
      const walletAddress = await wallet.getAddress();
      const c = await addressContent(walletAddress);
      c.chain.chainId = (await ethers.provider.getNetwork()).chainId;
      const signature = await signNota(ctx.alice, ctx.domain, c);
      const notaId = notaIdOf(ctx.domain, c);
      await ctx.registry.connect(ctx.relayer).mint(toStruct(c), "0x", signature);
      expect((await ctx.registry.getNota(notaId)).issuer).to.equal(walletAddress);
      expect((await ctx.registry.getNota(notaId)).controlProof).to.equal(Control.SELF);

      // The key that signed is not the issuer; the contract is.
      await expect(ctx.registry.connect(ctx.alice).revoke(notaId)).to.be.revertedWithCustomError(ctx.registry, "NotIssuer");
      await wallet
        .connect(ctx.alice)
        .execute(await ctx.registry.getAddress(), ctx.registry.interface.encodeFunctionData("revoke", [notaId]));
      expect((await ctx.registry.getNota(notaId)).status).to.equal(Status.REVOKED);
    });
  });

  // -------------------------------------------------------------------------
  // Expiry
  // -------------------------------------------------------------------------
  describe("Expiry", function () {
    async function expiringFixture() {
      const ctx = await deployRegistryFixture();
      const expiresAt = (await time.latest()) + 7 * 24 * 3600;
      const minted = await mintOwn(ctx, ctx.alice, (c) => void (c.expiresAt = expiresAt));
      return { ...ctx, notaId: minted.notaId, expiresAt, resourceId: resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address) };
    }

    it("is not a status: an expired file is not live, but its record does not change", async function () {
      const ctx = await loadFixture(expiringFixture);
      await time.increaseTo(ctx.expiresAt);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(true);
      await time.increaseTo(ctx.expiresAt + 1);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(false);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REGISTERED);
    });

    it("cannot be submitted for verification once expired", async function () {
      const ctx = await loadFixture(expiringFixture);
      expect(await ctx.registry.isVerifiable(ctx.notaId)).to.equal(true);
      await time.increaseTo(ctx.expiresAt + 1);
      expect(await ctx.registry.isVerifiable(ctx.notaId)).to.equal(false);
      await expect(ctx.registry.setStatus(ctx.notaId, Status.PENDING)).to.be.revertedWithCustomError(
        ctx.registry,
        "NotVerifiable",
      );
    });

    it("cannot be canonical once expired, and frees the slot for another issuer", async function () {
      const ctx = await loadFixture(expiringFixture);
      await verify(ctx.registry, ctx.notaId);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ctx.notaId);

      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      const bobs = await mintNota(ctx.registry, ctx.bob, c);
      expect(await ctx.registry.isVerifiable(bobs.notaId)).to.equal(false);

      await time.increaseTo(ctx.expiresAt + 1);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(ZeroHash);
      expect(await ctx.registry.isVerifiable(bobs.notaId)).to.equal(true);

      await verify(ctx.registry, bobs.notaId);
      expect(await ctx.registry.canonicalOf(ctx.resourceId)).to.equal(bobs.notaId);
      // The expired file keeps its status; expiry is what readers warn on.
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.VERIFIED);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(false);
    });

    it("remains the head, so the issuer replaces it by superseding it", async function () {
      const ctx = await loadFixture(expiringFixture);
      await time.increaseTo(ctx.expiresAt + 1);
      expect(await ctx.registry.headOf(ctx.resourceId, ctx.alice.address)).to.equal(ctx.notaId);

      const fresh = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, ctx.domain, fresh);
      await expect(ctx.registry.connect(ctx.alice).mint(toStruct(fresh), "0x", signature))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(11);

      const next = await mintSuccessor(ctx, ctx.notaId);
      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.SUPERSEDED);
      expect(await ctx.registry.isLive(next.notaId)).to.equal(true);
    });
  });

  // -------------------------------------------------------------------------
  // Denylist
  // -------------------------------------------------------------------------
  describe("Denylist", function () {
    const RESOURCE = keccak256("0xaa");

    it("the protocol admin adds and removes entries", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expect(ctx.registry.setDenied(RESOURCE, true))
        .to.emit(ctx.registry, "ResourceDenylistUpdated")
        .withArgs(RESOURCE, true, ctx.deployer.address);
      expect(await ctx.registry.isDenied(RESOURCE)).to.equal(true);
      await expect(ctx.registry.setDenied(RESOURCE, false))
        .to.emit(ctx.registry, "ResourceDenylistUpdated")
        .withArgs(RESOURCE, false, ctx.deployer.address);
      expect(await ctx.registry.isDenied(RESOURCE)).to.equal(false);

      await expect(ctx.registry.setIssuerDenied(ctx.bob.address, true))
        .to.emit(ctx.registry, "IssuerDenylistUpdated")
        .withArgs(ctx.bob.address, true, ctx.deployer.address);
      expect(await ctx.registry.isIssuerDenied(ctx.bob.address)).to.equal(true);
      await ctx.registry.setIssuerDenied(ctx.bob.address, false);
      expect(await ctx.registry.isIssuerDenied(ctx.bob.address)).to.equal(false);
    });

    it("the slashing arbitrator adds entries but cannot remove them", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const asArbitrator = ctx.registry.connect(ctx.arbitrator);
      await expect(asArbitrator.denyResource(RESOURCE))
        .to.emit(ctx.registry, "ResourceDenylistUpdated")
        .withArgs(RESOURCE, true, ctx.arbitrator.address);
      await expect(asArbitrator.denyIssuer(ctx.bob.address))
        .to.emit(ctx.registry, "IssuerDenylistUpdated")
        .withArgs(ctx.bob.address, true, ctx.arbitrator.address);
      expect(await ctx.registry.isDenied(RESOURCE)).to.equal(true);
      expect(await ctx.registry.isIssuerDenied(ctx.bob.address)).to.equal(true);

      await expect(asArbitrator.setDenied(RESOURCE, false)).to.be.revertedWithCustomError(ctx.registry, "AccessManagedUnauthorized");
      await expect(asArbitrator.setIssuerDenied(ctx.bob.address, false)).to.be.revertedWithCustomError(
        ctx.registry,
        "AccessManagedUnauthorized",
      );
    });

    it("nobody else can change it", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const asOutsider = ctx.registry.connect(ctx.outsider);
      for (const call of [
        () => asOutsider.setDenied(RESOURCE, true),
        () => asOutsider.setIssuerDenied(ctx.bob.address, true),
        () => asOutsider.denyResource(RESOURCE),
        () => asOutsider.denyIssuer(ctx.bob.address),
        // The operator role (engine, slashing manager) does not carry denylist rights either.
        () => ctx.registry.denyResource(RESOURCE),
      ]) {
        await expect(call()).to.be.revertedWithCustomError(ctx.registry, "AccessManagedUnauthorized");
      }
    });

    it("blocks future mints without altering existing records", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.connect(ctx.arbitrator).denyResource(ctx.resourceId);
      await ctx.registry.connect(ctx.arbitrator).denyIssuer(ctx.alice.address);

      const record = await ctx.registry.getNota(ctx.notaId);
      expect(record.status).to.equal(Status.REGISTERED);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(true);

      const c = await addressContent(ctx.alice.address);
      c.supersedes = ctx.notaId;
      const signature = await signNota(ctx.alice, ctx.domain, c);
      await expect(ctx.registry.connect(ctx.alice).mint(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(12);
    });
  });

  // -------------------------------------------------------------------------
  // Parameters
  // -------------------------------------------------------------------------
  describe("Parameters", function () {
    it("setMintFee is capped by MAX_MINT_FEE", async function () {
      const { registry, alice } = await loadFixture(deployRegistryFixture);
      const max = await registry.MAX_MINT_FEE();
      await expect(registry.setMintFee(max)).to.emit(registry, "MintFeeUpdated").withArgs(max);
      expect(await registry.mintFee()).to.equal(max);
      await expect(registry.setMintFee(max + 1n))
        .to.be.revertedWithCustomError(registry, "MintFeeTooHigh")
        .withArgs(max + 1n, max);
      await expect(registry.connect(alice).setMintFee(0)).to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });

    it("setAliasFee updates fee", async function () {
      const { registry, alice } = await loadFixture(deployRegistryFixture);
      const newFee = parseEther("200");
      await expect(registry.setAliasFee(newFee)).to.emit(registry, "AliasFeeUpdated").withArgs(newFee);
      expect(await registry.aliasFee()).to.equal(newFee);
      await expect(registry.connect(alice).setAliasFee(0)).to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });

    it("setFeeCollector updates collector", async function () {
      const { registry, bob, alice } = await loadFixture(deployRegistryFixture);
      await expect(registry.setFeeCollector(bob.address)).to.emit(registry, "FeeCollectorUpdated").withArgs(bob.address);
      expect(await registry.feeCollector()).to.equal(bob.address);
      await expect(registry.setFeeCollector(ZeroAddress)).to.be.revertedWithCustomError(registry, "ZeroAddress");
      await expect(registry.connect(alice).setFeeCollector(alice.address)).to.be.revertedWithCustomError(
        registry,
        "AccessManagedUnauthorized",
      );
    });

    it("setMaxMetadataBytes cannot exceed the format limit", async function () {
      const { registry, alice } = await loadFixture(deployRegistryFixture);
      await expect(registry.setMaxMetadataBytes(4096)).to.emit(registry, "MaxMetadataBytesUpdated").withArgs(4096);
      expect(await registry.maxMetadataBytes()).to.equal(4096);
      await expect(registry.setMaxMetadataBytes(32_769))
        .to.be.revertedWithCustomError(registry, "MaxMetadataBytesTooHigh")
        .withArgs(32_769, 32_768);
      await expect(registry.connect(alice).setMaxMetadataBytes(1)).to.be.revertedWithCustomError(
        registry,
        "AccessManagedUnauthorized",
      );
    });

    describe("setConformanceGate", function () {
      it("is restricted to ROLE_PROTOCOL_ADMIN and takes a contract that reports a ruleset", async function () {
        const ctx = await loadFixture(deployRegistryFixture);
        const gateAddress = await ctx.gate.getAddress();
        await expect(ctx.registry.connect(ctx.alice).setConformanceGate(gateAddress)).to.be.revertedWithCustomError(
          ctx.registry,
          "AccessManagedUnauthorized",
        );
        await expect(ctx.registry.setConformanceGate(ZeroAddress)).to.be.revertedWithCustomError(ctx.registry, "ZeroAddress");
        await expect(ctx.registry.setConformanceGate(ctx.alice.address))
          .to.be.revertedWithCustomError(ctx.registry, "InvalidConformanceGate")
          .withArgs(ctx.alice.address);
        const zeroRuleset = await (
          await ethers.getContractFactory("MockConformanceGate")
        ).deploy(await ctx.registry.getAddress(), 0);
        await expect(ctx.registry.setConformanceGate(await zeroRuleset.getAddress())).to.be.revertedWithCustomError(
          ctx.registry,
          "InvalidConformanceGate",
        );
      });

      it("applies a new ruleset to later mints and never to existing records", async function () {
        const ctx = await loadFixture(mintedFixture);
        const next = await (await ethers.getContractFactory("MockConformanceGate")).deploy(await ctx.registry.getAddress(), 2);
        await expect(ctx.registry.setConformanceGate(await next.getAddress()))
          .to.emit(ctx.registry, "ConformanceGateUpdated")
          .withArgs(await next.getAddress(), 2);
        expect(await ctx.registry.ruleset()).to.equal(2);

        const later = await mintOwn(ctx, ctx.bob);
        expect((await ctx.registry.getNota(later.notaId)).ruleset).to.equal(2);
        await expect(later.tx)
          .to.emit(ctx.registry, "NotaMinted")
          .withArgs(later.notaId, anyValue, ctx.bob.address, 2, anyValue, anyValue, anyValue, anyValue);
        expect((await ctx.registry.getNota(ctx.notaId)).ruleset).to.equal(1);
      });
    });
  });

  // -------------------------------------------------------------------------
  // What the registry enforces itself, whatever gate is installed
  // -------------------------------------------------------------------------
  describe("With a gate that admits everything", function () {
    async function permissiveFixture() {
      const ctx = await deployRegistryFixture();
      const mock = await (await ethers.getContractFactory("MockConformanceGate")).deploy(await ctx.registry.getAddress(), 7);
      await ctx.registry.setConformanceGate(await mock.getAddress());
      return { ...ctx, mock };
    }

    const refused = (ctx: Ctx, c: NotaContent, rule: number) =>
      expect(ctx.registry.connect(ctx.relayer).mint(toStruct(c), "0x", "0x"))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(rule);

    it("refuses a notaId that is not its own derivation", async function () {
      const ctx = await loadFixture(permissiveFixture);
      await ctx.mock.setCorruptNotaId(true);
      const c = await addressContent(ctx.alice.address);
      await expect(ctx.registry.connect(ctx.relayer).mint(toStruct(c), "0x", "0x")).to.be.revertedWithCustomError(
        ctx.registry,
        "ConformanceGateMismatch",
      );
    });

    it("refuses a zero issuer", async function () {
      const ctx = await loadFixture(permissiveFixture);
      const c = await addressContent(ctx.alice.address);
      c.issuer.account = ZeroAddress;
      await expect(ctx.registry.connect(ctx.relayer).mint(toStruct(c), "0x", "0x")).to.be.revertedWithCustomError(
        ctx.registry,
        "ZeroAddress",
      );
    });

    it("still enforces uniqueness, succession, the denylist and alias ownership", async function () {
      const ctx = await loadFixture(permissiveFixture);
      const first = await addressContent(ctx.alice.address);
      first.resource.alias = "alice.nota";
      await ctx.registry.connect(ctx.relayer).mint(toStruct(first), "0x", "0x");
      const head = notaIdOf(ctx.domain, first);

      // G10
      await refused(ctx, first, 10);
      // G11
      const second = await addressContent(ctx.alice.address);
      second.resource.name = "Second";
      await refused(ctx, second, 11);
      second.supersedes = keccak256("0x01");
      await refused(ctx, second, 11);
      // G13: the alias belongs to alice's claim; her claim cannot take a second one
      const bobs = await addressContent(ctx.bob.address);
      bobs.resource.alias = "alice.nota";
      await refused(ctx, bobs, 13);
      second.supersedes = head;
      second.resource.alias = "other.nota";
      await refused(ctx, second, 13);
      // G12
      second.resource.alias = "";
      await ctx.registry.setIssuerDenied(ctx.alice.address, true);
      await refused(ctx, second, 12);
      await ctx.registry.setIssuerDenied(ctx.alice.address, false);
      await ctx.registry.setDenied(resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address), true);
      await refused(ctx, second, 12);
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      await expect(registry.pause()).to.emit(registry, "ContractPaused");
      await expect(registry.unpause()).to.emit(registry, "ContractUnpaused");
    });

    it("mint, revoke and status changes revert when paused; reads and configuration do not", async function () {
      const ctx = await loadFixture(mintedFixture);
      await ctx.registry.pause();

      const c = await addressContent(ctx.bob.address);
      const signature = await signNota(ctx.bob, ctx.domain, c);
      await expect(ctx.registry.connect(ctx.bob).mint(toStruct(c), "0x", signature)).to.be.revertedWithCustomError(
        ctx.registry,
        "EnforcedPause",
      );
      await expect(ctx.registry.connect(ctx.alice).revoke(ctx.notaId)).to.be.revertedWithCustomError(ctx.registry, "EnforcedPause");
      await expect(ctx.registry.setStatus(ctx.notaId, Status.PENDING)).to.be.revertedWithCustomError(ctx.registry, "EnforcedPause");
      await expect(ctx.registry.setVerified(ctx.notaId, Level.BASIC)).to.be.revertedWithCustomError(ctx.registry, "EnforcedPause");

      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REGISTERED);
      expect(await ctx.registry.isLive(ctx.notaId)).to.equal(true);
      // A defective gate is replaced while the registry is paused.
      await ctx.registry.setConformanceGate(await ctx.gate.getAddress());
      await ctx.registry.setDenied(ctx.resourceId, true);

      await ctx.registry.unpause();
      await expect(ctx.registry.connect(ctx.bob).mint(toStruct(c), "0x", signature)).to.emit(ctx.registry, "NotaMinted");
    });

    it("unauthorized cannot pause", async function () {
      const { registry, alice } = await loadFixture(deployRegistryFixture);
      await expect(registry.connect(alice).pause()).to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // Resource Type Registry (Governance)
  // -------------------------------------------------------------------------
  describe("Resource Type Registry", function () {
    const key = (name: string) => keccak256(toUtf8Bytes(name));

    it("addResourceType adds a new type and emits ResourceTypeAdded", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      await expect(registry.addResourceType(10, "domain")).to.emit(registry, "ResourceTypeAdded").withArgs(10, "domain");
      expect(await registry.validResourceTypes(10)).to.equal(true);
      expect(await registry.resourceTypeNames(10)).to.equal("domain");
      expect(await registry.resourceTypeIdByName(key("domain"))).to.equal(11);
      expect(await registry.resourceTypeCount()).to.equal(7);
    });

    it("can mint a file of a newly added type", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await ctx.registry.addResourceType(20, "ens-name");
      const c = await addressContent(ctx.alice.address);
      c.type = "ens-name";
      c.resource.identifier = "alice.eth";
      const { notaId } = await mintNota(ctx.registry, ctx.alice, c);

      const resourceId = resourceIdOf(20, 1, "alice.eth");
      expect((await ctx.registry.getNota(notaId)).resourceId).to.equal(resourceId);
      expect((await ctx.registry.getResource(resourceId)).resourceType).to.equal(20);
    });

    it("type names must match [a-z0-9-]{1,32}", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      for (const name of ["DOMAIN", "", "has space", "under_score", "a".repeat(33), "naïve"]) {
        await expect(registry.addResourceType(10, name)).to.be.revertedWithCustomError(registry, "InvalidResourceTypeName");
      }
      await expect(registry.addResourceType(10, "a".repeat(32))).to.not.be.reverted;
    });

    it("addResourceType reverts on a duplicate type id or name, and on id 255", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      await expect(registry.addResourceType(ResourceType.ADDRESS, "duplicate")).to.be.revertedWith("Type already exists");
      await expect(registry.addResourceType(10, "address"))
        .to.be.revertedWithCustomError(registry, "ResourceTypeNameTaken")
        .withArgs("address");
      // typeId + 1 is what the by-name index stores in a uint8.
      await expect(registry.addResourceType(255, "last")).to.be.revertedWithCustomError(registry, "InvalidResourceTypeId").withArgs(255);
      await expect(registry.addResourceType(254, "last")).to.not.be.reverted;
    });

    it("removeResourceType removes a type and its name, leaving existing records alone", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expect(ctx.registry.removeResourceType(ResourceType.ADDRESS))
        .to.emit(ctx.registry, "ResourceTypeRemoved")
        .withArgs(ResourceType.ADDRESS);

      expect(await ctx.registry.validResourceTypes(ResourceType.ADDRESS)).to.equal(false);
      expect(await ctx.registry.resourceTypeNames(ResourceType.ADDRESS)).to.equal("");
      expect(await ctx.registry.resourceTypeIdByName(key("address"))).to.equal(0);
      expect(await ctx.registry.resourceTypeCount()).to.equal(5);

      expect((await ctx.registry.getNota(ctx.notaId)).status).to.equal(Status.REGISTERED);
      const c = await addressContent(ctx.bob.address);
      const signature = await signNota(ctx.bob, ctx.domain, c);
      await expect(ctx.registry.connect(ctx.bob).mint(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(1);

      // The name is free to be registered again.
      await expect(ctx.registry.addResourceType(ResourceType.ADDRESS, "address")).to.not.be.reverted;
    });

    it("removeResourceType reverts on non-existent type", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      await expect(registry.removeResourceType(99)).to.be.revertedWith("Type does not exist");
    });

    it("unauthorized caller cannot add or remove types", async function () {
      const { registry, alice } = await loadFixture(deployRegistryFixture);
      await expect(registry.connect(alice).addResourceType(50, "unauthorized")).to.be.revertedWithCustomError(
        registry,
        "AccessManagedUnauthorized",
      );
      await expect(registry.connect(alice).removeResourceType(ResourceType.ADDRESS)).to.be.revertedWithCustomError(
        registry,
        "AccessManagedUnauthorized",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Access manager wiring
  // -------------------------------------------------------------------------
  describe("Access manager wiring", function () {
    it("maps every restricted registry function to the role the specification names", async function () {
      const { registry, accessManager } = await loadFixture(deployRegistryFixture);
      const expected: Record<string, number> = {
        setStatus: ROLE.OPERATOR,
        setVerified: ROLE.OPERATOR,
        setConformanceGate: ROLE.PROTOCOL_ADMIN,
        setMintFee: ROLE.PROTOCOL_ADMIN,
        setAliasFee: ROLE.PROTOCOL_ADMIN,
        setFeeCollector: ROLE.PROTOCOL_ADMIN,
        setMaxMetadataBytes: ROLE.PROTOCOL_ADMIN,
        addResourceType: ROLE.PROTOCOL_ADMIN,
        removeResourceType: ROLE.PROTOCOL_ADMIN,
        setDenied: ROLE.PROTOCOL_ADMIN,
        setIssuerDenied: ROLE.PROTOCOL_ADMIN,
        denyResource: ROLE.SLASHING_ARBITRATOR,
        denyIssuer: ROLE.SLASHING_ARBITRATOR,
        pause: ROLE.PAUSER,
        unpause: ROLE.PAUSER,
      };
      const target = await registry.getAddress();
      for (const [name, role] of Object.entries(expected)) {
        const selector = registry.interface.getFunction(name)!.selector;
        expect(await accessManager.getTargetFunctionRole(target, selector), name).to.equal(role);
      }
    });
  });
});

// Matches any single event argument.
function anyValue() {
  return true;
}
