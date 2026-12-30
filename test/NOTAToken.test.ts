import type { NotareumNOTAToken, NotareumAccessManager } from "../typechain-types";
import { ethers } from "hardhat";
import { expect } from "chai";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { parseEther } from "ethers";
import { deployProxy } from "./helpers/deploy";

describe("NOTAToken", function () {
  async function deployFixture() {
    const [deployer, user1, user2] = await ethers.getSigners();

    const AccessManager = await ethers.getContractFactory("NotareumAccessManager");
    const accessManager = await AccessManager.deploy(deployer.address) as unknown as NotareumAccessManager;

    const nota = await deployProxy<NotareumNOTAToken>("NotareumNOTAToken", [
      await accessManager.getAddress(),
      deployer.address,
    ]);

    return { nota, accessManager, deployer, user1, user2 };
  }

  // -------------------------------------------------------------------------
  // Deployment
  // -------------------------------------------------------------------------
  describe("Deployment", function () {
    it("has correct name", async function () {
      const { nota } = await loadFixture(deployFixture);
      expect(await nota.name()).to.equal("Notareum");
    });

    it("has correct symbol", async function () {
      const { nota } = await loadFixture(deployFixture);
      expect(await nota.symbol()).to.equal("NOTA");
    });

    it("has 18 decimals", async function () {
      const { nota } = await loadFixture(deployFixture);
      expect(await nota.decimals()).to.equal(18);
    });

    it("mints INITIAL_SUPPLY to deployer", async function () {
      const { nota, deployer } = await loadFixture(deployFixture);
      const supply = await nota.INITIAL_SUPPLY();
      expect(await nota.balanceOf(deployer.address)).to.equal(supply);
      expect(await nota.totalSupply()).to.equal(supply);
    });

    it("INITIAL_SUPPLY is 1,000,000,000 NOTA", async function () {
      const { nota } = await loadFixture(deployFixture);
      expect(await nota.INITIAL_SUPPLY()).to.equal(parseEther("1000000000"));
    });

    it("sets authority correctly", async function () {
      const { nota, accessManager } = await loadFixture(deployFixture);
      expect(await nota.authority()).to.equal(await accessManager.getAddress());
    });
  });

  // -------------------------------------------------------------------------
  // Minting
  // -------------------------------------------------------------------------
  describe("Minting", function () {
    it("admin can mint tokens", async function () {
      const { nota, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("1000");
      await expect(nota.mint(user1.address, amount))
        .to.emit(nota, "Minted")
        .withArgs(user1.address, amount);
      expect(await nota.balanceOf(user1.address)).to.equal(amount);
    });

    it("total supply increases after mint", async function () {
      const { nota, user1 } = await loadFixture(deployFixture);
      const before = await nota.totalSupply();
      const amount = parseEther("500");
      await nota.mint(user1.address, amount);
      expect(await nota.totalSupply()).to.equal(before + amount);
    });

    it("unauthorized cannot mint", async function () {
      const { nota, user1, user2 } = await loadFixture(deployFixture);
      await expect(nota.connect(user1).mint(user2.address, parseEther("1")))
        .to.be.revertedWithCustomError(nota, "AccessManagedUnauthorized");
    });

    it("mint to zero address reverts", async function () {
      const { nota } = await loadFixture(deployFixture);
      await expect(nota.mint(ethers.ZeroAddress, parseEther("1")))
        .to.be.revertedWithCustomError(nota, "ZeroAddress");
    });
  });

  // -------------------------------------------------------------------------
  // Burning
  // -------------------------------------------------------------------------
  describe("Burning", function () {
    it("admin can burn tokens from an account", async function () {
      const { nota, deployer } = await loadFixture(deployFixture);
      const amount = parseEther("1000");
      const balanceBefore = await nota.balanceOf(deployer.address);
      await expect(nota.getFunction("burn(address,uint256)")!(deployer.address, amount))
        .to.emit(nota, "Burned")
        .withArgs(deployer.address, amount);
      expect(await nota.balanceOf(deployer.address)).to.equal(balanceBefore - amount);
    });

    it("total supply decreases after burn", async function () {
      const { nota, deployer } = await loadFixture(deployFixture);
      const before = await nota.totalSupply();
      const amount = parseEther("100");
      await nota.getFunction("burn(address,uint256)")!(deployer.address, amount);
      expect(await nota.totalSupply()).to.equal(before - amount);
    });

    it("unauthorized cannot burn", async function () {
      const { nota, user1, deployer } = await loadFixture(deployFixture);
      await expect(nota.connect(user1).getFunction("burn(address,uint256)")!(deployer.address, parseEther("1")))
        .to.be.revertedWithCustomError(nota, "AccessManagedUnauthorized");
    });

    it("burn exceeding balance reverts with InsufficientBalance", async function () {
      const { nota, user1 } = await loadFixture(deployFixture);
      await expect(nota.getFunction("burn(address,uint256)")!(user1.address, 1n))
        .to.be.revertedWithCustomError(nota, "InsufficientBalance");
    });
  });

  // -------------------------------------------------------------------------
  // Transfers
  // -------------------------------------------------------------------------
  describe("Transfers", function () {
    it("standard ERC-20 transfer works", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("100");
      await nota.connect(deployer).transfer(user1.address, amount);
      expect(await nota.balanceOf(user1.address)).to.equal(amount);
    });

    it("transferFrom works with approval", async function () {
      const { nota, deployer, user1, user2 } = await loadFixture(deployFixture);
      const amount = parseEther("100");
      await nota.connect(deployer).approve(user1.address, amount);
      await nota.connect(user1).transferFrom(deployer.address, user2.address, amount);
      expect(await nota.balanceOf(user2.address)).to.equal(amount);
    });

    it("transfer without balance reverts", async function () {
      const { nota, user1, user2 } = await loadFixture(deployFixture);
      await expect(nota.connect(user1).transfer(user2.address, 1n))
        .to.be.reverted;
    });
  });

  // -------------------------------------------------------------------------
  // Permit (EIP-2612)
  // -------------------------------------------------------------------------
  describe("Permit (EIP-2612)", function () {
    it("permit allows gasless approval", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      const amount = parseEther("500");
      const deadline = Math.floor(Date.now() / 1000) + 3600;
      const nonce = await nota.nonces(deployer.address);

      const domain = {
        name: "Notareum",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await nota.getAddress(),
      };

      const types = {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      };

      const values = {
        owner: deployer.address,
        spender: user1.address,
        value: amount,
        nonce: nonce,
        deadline: BigInt(deadline),
      };

      const sig = await deployer.signTypedData(domain, types, values);
      const { v, r, s } = ethers.Signature.from(sig);

      await nota.permit(deployer.address, user1.address, amount, deadline, v, r, s);
      expect(await nota.allowance(deployer.address, user1.address)).to.equal(amount);
    });

    it("permit nonce increments after use", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      const nonceBefore = await nota.nonces(deployer.address);
      const amount = parseEther("1");
      const deadline = Math.floor(Date.now() / 1000) + 3600;
      const nonce = await nota.nonces(deployer.address);

      const domain = {
        name: "Notareum",
        version: "1",
        chainId: (await ethers.provider.getNetwork()).chainId,
        verifyingContract: await nota.getAddress(),
      };
      const types = {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      };
      const values = {
        owner: deployer.address,
        spender: user1.address,
        value: amount,
        nonce: nonce,
        deadline: BigInt(deadline),
      };

      const sig = await deployer.signTypedData(domain, types, values);
      const { v, r, s } = ethers.Signature.from(sig);
      await nota.permit(deployer.address, user1.address, amount, deadline, v, r, s);

      expect(await nota.nonces(deployer.address)).to.equal(nonceBefore + 1n);
    });
  });

  // -------------------------------------------------------------------------
  // Votes (ERC20Votes)
  // -------------------------------------------------------------------------
  describe("Votes", function () {
    it("undelegated address has zero voting power", async function () {
      const { nota, deployer } = await loadFixture(deployFixture);
      expect(await nota.getVotes(deployer.address)).to.equal(0n);
    });

    it("self-delegation grants voting power", async function () {
      const { nota, deployer } = await loadFixture(deployFixture);
      await nota.connect(deployer).delegate(deployer.address);
      expect(await nota.getVotes(deployer.address)).to.equal(await nota.totalSupply());
    });

    it("delegation to another address works", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      await nota.connect(deployer).delegate(user1.address);
      expect(await nota.delegates(deployer.address)).to.equal(user1.address);
      const supply = await nota.totalSupply();
      expect(await nota.getVotes(user1.address)).to.equal(supply);
    });

    it("delegatee loses power after re-delegation", async function () {
      const { nota, deployer, user1, user2 } = await loadFixture(deployFixture);
      await nota.connect(deployer).delegate(user1.address);
      await nota.connect(deployer).delegate(user2.address);
      expect(await nota.getVotes(user1.address)).to.equal(0n);
      expect(await nota.getVotes(user2.address)).to.equal(await nota.totalSupply());
    });
  });

  // -------------------------------------------------------------------------
  // Pausable
  // -------------------------------------------------------------------------
  describe("Pausable", function () {
    it("admin can pause", async function () {
      const { nota } = await loadFixture(deployFixture);
      await expect(nota.pause())
        .to.emit(nota, "ContractPaused");
      expect(await nota.paused()).to.be.true;
    });

    it("pause blocks transfers", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      await nota.pause();
      await expect(nota.connect(deployer).transfer(user1.address, parseEther("1")))
        .to.be.revertedWithCustomError(nota, "EnforcedPause");
    });

    it("unpause resumes transfers", async function () {
      const { nota, deployer, user1 } = await loadFixture(deployFixture);
      await nota.pause();
      await expect(nota.unpause()).to.emit(nota, "ContractUnpaused");
      await expect(nota.connect(deployer).transfer(user1.address, parseEther("1")))
        .to.not.be.reverted;
    });

    it("unauthorized cannot pause", async function () {
      const { nota, user1 } = await loadFixture(deployFixture);
      await expect(nota.connect(user1).pause())
        .to.be.revertedWithCustomError(nota, "AccessManagedUnauthorized");
    });

    it("unauthorized cannot unpause", async function () {
      const { nota, user1 } = await loadFixture(deployFixture);
      await nota.pause();
      await expect(nota.connect(user1).unpause())
        .to.be.revertedWithCustomError(nota, "AccessManagedUnauthorized");
    });

    it("double-pause reverts", async function () {
      const { nota } = await loadFixture(deployFixture);
      await nota.pause();
      await expect(nota.pause()).to.be.revertedWithCustomError(nota, "EnforcedPause");
    });
  });
});
