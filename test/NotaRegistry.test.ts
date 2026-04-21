import type { NotareumNotaRegistry, NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";

describe("NotaRegistry", function () {
  // Resource type constants matching the contract's uint8 constants
  const ResourceType = {
    ADDRESS: 0,
    TRANSACTION: 1,
    CONTRACT: 2,
    IPFS: 3,
    NFT: 4,
    METADATA: 5,
  };

  const ALIAS_FEE = parseEther("100");

  async function deployFixture() {
    const [deployer, user1, user2, operator] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;

    const NOTAToken = await ethers.getContractFactory("NotareumNOTAToken");
    const nota = await NOTAToken.deploy(await accessManager.getAddress()) as unknown as NotareumNOTAToken;

    const NotaRegistry = await ethers.getContractFactory("NotareumNotaRegistry");
    const registry = await NotaRegistry.deploy(
      await nota.getAddress(),
      ALIAS_FEE,
      deployer.address, // feeCollector = deployer for simplicity
      await accessManager.getAddress()
    ) as unknown as NotareumNotaRegistry;

    // Grant deployer ROLE_OPERATOR (6) for setVerificationStatus
    await accessManager.grantRole(6, deployer.address, 0);
    await accessManager.grantRole(1, deployer.address, 0); // PROTOCOL_ADMIN
    await accessManager.grantRole(5, deployer.address, 0); // PAUSER

    const registryAddr = await registry.getAddress();
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("setVerificationStatus")!.selector],
      6
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("setAliasFee")!.selector],
      1
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("setFeeCollector")!.selector],
      1
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("addResourceType")!.selector],
      1
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("removeResourceType")!.selector],
      1
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("pause")!.selector],
      5
    );
    await accessManager.setTargetFunctionRole(
      registryAddr,
      [registry.interface.getFunction("unpause")!.selector],
      5
    );

    // Transfer NOTA to users
    await nota.transfer(user1.address, parseEther("10000"));
    await nota.transfer(user2.address, parseEther("10000"));

    await nota.connect(user1).approve(registryAddr, ethers.MaxUint256);
    await nota.connect(user2).approve(registryAddr, ethers.MaxUint256);

    return { registry, nota, accessManager, deployer, user1, user2, operator };
  }

  // Helper to compute resource ID off-chain
  function computeResourceId(resourceType: number, chainId: bigint, identifier: string): string {
    return ethers.keccak256(
      ethers.solidityPacked(["uint8", "uint256", "bytes"], [resourceType, chainId, ethers.toUtf8Bytes(identifier)])
    );
  }

  // -------------------------------------------------------------------------
  // register
  // -------------------------------------------------------------------------
  describe("register", function () {
    it("registers a resource and emits ResourceRegistered", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      const identifier = ethers.toUtf8Bytes("0xdeadbeef");
      const proofHash = ethers.randomBytes(32);
      const chainId = 1n;

      await expect(
        registry.connect(user1).register(
          ResourceType.ADDRESS,
          chainId,
          identifier,
          proofHash,
          ""
        )
      ).to.emit(registry, "ResourceRegistered");
    });

    it("stores correct resource data", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      const identifier = ethers.toUtf8Bytes("test-id");
      const proofHash = ethers.hexlify(ethers.randomBytes(32));
      const chainId = 1n;

      const resourceId = await registry.computeResourceId(
        ResourceType.CONTRACT,
        chainId,
        identifier
      );

      await registry.connect(user1).register(
        ResourceType.CONTRACT,
        chainId,
        identifier,
        proofHash,
        ""
      );

      const resource = await registry.getResource(resourceId);
      expect(resource.owner).to.equal(user1.address);
      expect(resource.resourceType).to.equal(ResourceType.CONTRACT);
      expect(resource.chainId).to.equal(chainId);
      expect(resource.proofHash).to.equal(proofHash);
      expect(resource.verificationStatus).to.equal(0); // UNVERIFIED
    });

    it("duplicate resourceId reverts with ResourceAlreadyExists", async function () {
      const { registry, user1, user2 } = await loadFixture(deployFixture);
      const identifier = ethers.toUtf8Bytes("duplicate-id");
      const chainId = 1n;
      const proof = ethers.hexlify(ethers.randomBytes(32));

      await registry.connect(user1).register(ResourceType.ADDRESS, chainId, identifier, proof, "");
      await expect(
        registry.connect(user2).register(ResourceType.ADDRESS, chainId, identifier, proof, "")
      ).to.be.revertedWithCustomError(registry, "ResourceAlreadyExists");
    });

    it("empty identifier reverts with EmptyIdentifier", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await expect(
        registry.connect(user1).register(ResourceType.ADDRESS, 1n, "0x", ethers.hexlify(ethers.randomBytes(32)), "")
      ).to.be.revertedWithCustomError(registry, "EmptyIdentifier");
    });

    it("registers with alias in single call", async function () {
      const { registry, nota, user1 } = await loadFixture(deployFixture);
      const identifier = ethers.toUtf8Bytes("addr123");
      await expect(
        registry.connect(user1).register(ResourceType.ADDRESS, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "alice.nota")
      )
        .to.emit(registry, "AliasRegistered")
        .withArgs((v: string) => true, "alice.nota");
    });

    it("registers all 6 resource types", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      const types = [
        ResourceType.ADDRESS,
        ResourceType.TRANSACTION,
        ResourceType.CONTRACT,
        ResourceType.IPFS,
        ResourceType.NFT,
        ResourceType.METADATA,
      ];

      for (const t of types) {
        const identifier = ethers.toUtf8Bytes(`identifier-type-${t}`);
        await expect(
          registry.connect(user1).register(t, BigInt(t + 1), identifier, ethers.hexlify(ethers.randomBytes(32)), "")
        ).to.not.be.reverted;
      }
    });
  });

  // -------------------------------------------------------------------------
  // updateResource
  // -------------------------------------------------------------------------
  describe("updateResource", function () {
    async function registeredFixture() {
      const base = await deployFixture();
      const { registry, user1 } = base;
      const identifier = ethers.toUtf8Bytes("my-resource");
      const proof = ethers.hexlify(ethers.randomBytes(32));
      await registry.connect(user1).register(ResourceType.ADDRESS, 1n, identifier, proof, "");
      const resourceId = await registry.computeResourceId(ResourceType.ADDRESS, 1n, identifier);
      return { ...base, resourceId };
    }

    it("owner can update proofHash", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      const newProof = ethers.hexlify(ethers.randomBytes(32));
      await expect(registry.connect(user1).updateResource(resourceId, newProof))
        .to.emit(registry, "ResourceUpdated")
        .withArgs(resourceId, newProof);

      const resource = await registry.getResource(resourceId);
      expect(resource.proofHash).to.equal(newProof);
    });

    it("non-owner reverts with NotResourceOwner", async function () {
      const { registry, user2, resourceId } = await loadFixture(registeredFixture);
      await expect(
        registry.connect(user2).updateResource(resourceId, ethers.hexlify(ethers.randomBytes(32)))
      ).to.be.revertedWithCustomError(registry, "NotResourceOwner");
    });

    it("reverts on unknown resource", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await expect(
        registry.connect(user1).updateResource(ethers.hexlify(ethers.randomBytes(32)), ethers.hexlify(ethers.randomBytes(32)))
      ).to.be.revertedWithCustomError(registry, "ResourceNotFound");
    });
  });

  // -------------------------------------------------------------------------
  // revokeResource
  // -------------------------------------------------------------------------
  describe("revokeResource", function () {
    async function registeredFixture() {
      const base = await deployFixture();
      const { registry, user1 } = base;
      const identifier = ethers.toUtf8Bytes("my-resource-revoke");
      const proof = ethers.hexlify(ethers.randomBytes(32));
      await registry.connect(user1).register(ResourceType.TRANSACTION, 1n, identifier, proof, "");
      const resourceId = await registry.computeResourceId(ResourceType.TRANSACTION, 1n, identifier);
      return { ...base, resourceId };
    }

    it("owner can revoke a resource", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      await expect(registry.connect(user1).revokeResource(resourceId))
        .to.emit(registry, "ResourceRevoked")
        .withArgs(resourceId, user1.address);

      const resource = await registry.getResource(resourceId);
      expect(resource.verificationStatus).to.equal(4); // REVOKED = 4
    });

    it("emits VerificationStatusChanged with REVOKED", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      await expect(registry.connect(user1).revokeResource(resourceId))
        .to.emit(registry, "VerificationStatusChanged")
        .withArgs(resourceId, 0, 4); // UNVERIFIED -> REVOKED
    });

    it("non-owner reverts with NotResourceOwner", async function () {
      const { registry, user2, resourceId } = await loadFixture(registeredFixture);
      await expect(registry.connect(user2).revokeResource(resourceId))
        .to.be.revertedWithCustomError(registry, "NotResourceOwner");
    });
  });

  // -------------------------------------------------------------------------
  // setVerificationStatus
  // -------------------------------------------------------------------------
  describe("setVerificationStatus", function () {
    async function registeredFixture() {
      const base = await deployFixture();
      const { registry, user1 } = base;
      const identifier = ethers.toUtf8Bytes("verif-resource");
      await registry.connect(user1).register(ResourceType.IPFS, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId = await registry.computeResourceId(ResourceType.IPFS, 1n, identifier);
      return { ...base, resourceId };
    }

    it("authorized operator can change status to VERIFIED", async function () {
      const { registry, deployer, resourceId } = await loadFixture(registeredFixture);
      await expect(registry.setVerificationStatus(resourceId, 2)) // VERIFIED = 2
        .to.emit(registry, "VerificationStatusChanged")
        .withArgs(resourceId, 0, 2);
    });

    it("unauthorized cannot change status", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      await expect(registry.connect(user1).setVerificationStatus(resourceId, 2))
        .to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // Alias Registration
  // -------------------------------------------------------------------------
  describe("Alias", function () {
    async function registeredFixture() {
      const base = await deployFixture();
      const { registry, user1 } = base;
      const identifier = ethers.toUtf8Bytes("alias-resource");
      await registry.connect(user1).register(ResourceType.NFT, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId = await registry.computeResourceId(ResourceType.NFT, 1n, identifier);
      return { ...base, resourceId };
    }

    it("registerAlias transfers NOTA fee and registers alias", async function () {
      const { registry, nota, user1, deployer, resourceId } = await loadFixture(registeredFixture);
      const balBefore = await nota.balanceOf(deployer.address); // feeCollector = deployer

      await expect(registry.connect(user1).registerAlias(resourceId, "user1.nota"))
        .to.emit(registry, "AliasRegistered")
        .withArgs(resourceId, "user1.nota");

      expect(await nota.balanceOf(deployer.address)).to.equal(balBefore + ALIAS_FEE);
    });

    it("resolveAlias returns correct resourceId", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      await registry.connect(user1).registerAlias(resourceId, "resolve.nota");
      expect(await registry.resolveAlias("resolve.nota")).to.equal(resourceId);
    });

    it("duplicate alias reverts with AliasAlreadyTaken", async function () {
      const { registry, user1, user2, nota, resourceId } = await loadFixture(registeredFixture);
      // Create a second resource for user2
      const id2 = ethers.toUtf8Bytes("second-resource");
      await registry.connect(user2).register(ResourceType.NFT, 2n, id2, ethers.hexlify(ethers.randomBytes(32)), "");
      const resourceId2 = await registry.computeResourceId(ResourceType.NFT, 2n, id2);
      await nota.connect(user2).approve(await registry.getAddress(), ethers.MaxUint256);

      await registry.connect(user1).registerAlias(resourceId, "taken.nota");
      await expect(registry.connect(user2).registerAlias(resourceId2, "taken.nota"))
        .to.be.revertedWithCustomError(registry, "AliasAlreadyTaken");
    });

    it("registering alias for same resource twice reverts", async function () {
      const { registry, user1, resourceId } = await loadFixture(registeredFixture);
      await registry.connect(user1).registerAlias(resourceId, "first.nota");
      await expect(registry.connect(user1).registerAlias(resourceId, "second.nota"))
        .to.be.revertedWithCustomError(registry, "AliasAlreadySetForResource");
    });

    it("setAliasFee updates fee", async function () {
      const { registry } = await loadFixture(deployFixture);
      const newFee = parseEther("200");
      await expect(registry.setAliasFee(newFee))
        .to.emit(registry, "AliasFeeUpdated")
        .withArgs(newFee);
      expect(await registry.aliasFee()).to.equal(newFee);
    });

    it("setFeeCollector updates collector", async function () {
      const { registry, user2 } = await loadFixture(deployFixture);
      await expect(registry.setFeeCollector(user2.address))
        .to.emit(registry, "FeeCollectorUpdated")
        .withArgs(user2.address);
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause and unpause", async function () {
      const { registry } = await loadFixture(deployFixture);
      await expect(registry.pause()).to.emit(registry, "ContractPaused");
      await expect(registry.unpause()).to.emit(registry, "ContractUnpaused");
    });

    it("register reverts when paused", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await registry.pause();
      await expect(
        registry.connect(user1).register(ResourceType.ADDRESS, 1n, ethers.toUtf8Bytes("x"), ethers.hexlify(ethers.randomBytes(32)), "")
      ).to.be.revertedWithCustomError(registry, "EnforcedPause");
    });

    it("unauthorized cannot pause", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await expect(registry.connect(user1).pause())
        .to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });
  });

  // -------------------------------------------------------------------------
  // Resource Type Registry (Governance)
  // -------------------------------------------------------------------------
  describe("Resource Type Registry", function () {
    it("initial 6 resource types are registered in constructor", async function () {
      const { registry } = await loadFixture(deployFixture);
      expect(await registry.validResourceTypes(0)).to.equal(true);
      expect(await registry.validResourceTypes(1)).to.equal(true);
      expect(await registry.validResourceTypes(2)).to.equal(true);
      expect(await registry.validResourceTypes(3)).to.equal(true);
      expect(await registry.validResourceTypes(4)).to.equal(true);
      expect(await registry.validResourceTypes(5)).to.equal(true);
      expect(await registry.resourceTypeCount()).to.equal(6);
    });

    it("addResourceType adds a new type and emits ResourceTypeAdded", async function () {
      const { registry } = await loadFixture(deployFixture);
      const newTypeId = 10;
      const newTypeName = "DOMAIN";

      await expect(registry.addResourceType(newTypeId, newTypeName))
        .to.emit(registry, "ResourceTypeAdded")
        .withArgs(newTypeId, newTypeName);

      expect(await registry.validResourceTypes(newTypeId)).to.equal(true);
      expect(await registry.resourceTypeNames(newTypeId)).to.equal(newTypeName);
      expect(await registry.resourceTypeCount()).to.equal(7);
    });

    it("can register a resource with a newly added type", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      const newTypeId = 20;
      await registry.addResourceType(newTypeId, "CUSTOM");

      const identifier = ethers.toUtf8Bytes("custom-resource-123");
      await expect(
        registry.connect(user1).register(newTypeId, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "")
      ).to.not.be.reverted;

      const resourceId = await registry.computeResourceId(newTypeId, 1n, identifier);
      const resource = await registry.getResource(resourceId);
      expect(resource.resourceType).to.equal(newTypeId);
    });

    it("removeResourceType removes a type and emits ResourceTypeRemoved", async function () {
      const { registry } = await loadFixture(deployFixture);

      await expect(registry.removeResourceType(ResourceType.METADATA))
        .to.emit(registry, "ResourceTypeRemoved")
        .withArgs(ResourceType.METADATA);

      expect(await registry.validResourceTypes(ResourceType.METADATA)).to.equal(false);
      expect(await registry.resourceTypeCount()).to.equal(5);
    });

    it("addResourceType reverts on duplicate type id", async function () {
      const { registry } = await loadFixture(deployFixture);
      await expect(registry.addResourceType(ResourceType.ADDRESS, "DUPLICATE"))
        .to.be.revertedWith("Type already exists");
    });

    it("register reverts with invalid (unregistered) resource type", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      const invalidTypeId = 99;
      const identifier = ethers.toUtf8Bytes("invalid-type-resource");

      await expect(
        registry.connect(user1).register(invalidTypeId, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "")
      ).to.be.revertedWith("Invalid resource type");
    });

    it("register reverts with removed resource type", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await registry.removeResourceType(ResourceType.NFT);

      const identifier = ethers.toUtf8Bytes("nft-resource");
      await expect(
        registry.connect(user1).register(ResourceType.NFT, 1n, identifier, ethers.hexlify(ethers.randomBytes(32)), "")
      ).to.be.revertedWith("Invalid resource type");
    });

    it("removeResourceType reverts on non-existent type", async function () {
      const { registry } = await loadFixture(deployFixture);
      await expect(registry.removeResourceType(99))
        .to.be.revertedWith("Type does not exist");
    });

    it("unauthorized caller cannot addResourceType", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await expect(registry.connect(user1).addResourceType(50, "UNAUTHORIZED"))
        .to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });

    it("unauthorized caller cannot removeResourceType", async function () {
      const { registry, user1 } = await loadFixture(deployFixture);
      await expect(registry.connect(user1).removeResourceType(ResourceType.ADDRESS))
        .to.be.revertedWithCustomError(registry, "AccessManagedUnauthorized");
    });
  });
});
