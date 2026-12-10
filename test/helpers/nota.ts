/**
 * Shared helpers for the v1.1 mint tests: the EIP-712 `Nota` type, content builders,
 * signing, canonical JSON, and a fixture that deploys the registry behind its gate.
 */
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import {
  AbiCoder,
  Signature,
  TypedDataEncoder,
  ZeroHash,
  concat,
  getBytes,
  hexlify,
  keccak256,
  parseEther,
  solidityPacked,
  toUtf8Bytes,
  type BytesLike,
  type Signer,
  type TypedDataDomain,
} from "ethers";
import type {
  NotareumAccessManager,
  NotareumConformanceGate,
  NotareumNOTAToken,
  NotareumNotaRegistry,
} from "../../typechain-types";

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------
export const ROLE = {
  PROTOCOL_ADMIN: 1,
  FEE_MANAGER: 2,
  SLASHING_ARBITRATOR: 3,
  TREASURY: 4,
  PAUSER: 5,
  OPERATOR: 6,
} as const;

export const Status = {
  REGISTERED: 0,
  PENDING: 1,
  VERIFIED: 2,
  DISPUTED: 3,
  REVOKED: 4,
  SUPERSEDED: 5,
} as const;

export const Level = { BASIC: 0, ENHANCED: 1, INSTITUTIONAL: 2 } as const;
export const Control = { CLAIMED: 0, SELF: 1 } as const;
export const ResourceType = { ADDRESS: 0, TRANSACTION: 1, CONTRACT: 2, IPFS: 3, NFT: 4, METADATA: 5 } as const;

export const ALIAS_FEE = parseEther("100");
export const DAY = 24 * 60 * 60;

/** EIP-712 types of the content layer (protocol/v1.1/01-nota-format). */
export const NOTA_TYPES = {
  Nota: [
    { name: "version", type: "string" },
    { name: "type", type: "string" },
    { name: "chain", type: "Chain" },
    { name: "resource", type: "Resource" },
    { name: "issuer", type: "Issuer" },
    { name: "metadataHash", type: "bytes32" },
    { name: "supersedes", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
  ],
  Chain: [
    { name: "name", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "network", type: "string" },
  ],
  Resource: [
    { name: "identifier", type: "string" },
    { name: "name", type: "string" },
    { name: "alias", type: "string" },
    { name: "description", type: "string" },
  ],
  Issuer: [
    { name: "account", type: "address" },
    { name: "name", type: "string" },
    { name: "entityType", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// Content layer
// ---------------------------------------------------------------------------
/** The content layer with its JSON member names. This object is the EIP-712 message. */
export interface NotaContent {
  version: string;
  type: string;
  chain: { name: string; chainId: number | bigint; network: string };
  resource: { identifier: string; name: string; alias: string; description: string };
  issuer: { account: string; name: string; entityType: string };
  metadataHash: string;
  supersedes: string;
  issuedAt: number | bigint;
  expiresAt: number | bigint;
}

/** Maps the JSON member names onto the Solidity struct (`type_`, `alias_`). */
export function toStruct(c: NotaContent) {
  return {
    version: c.version,
    type_: c.type,
    chain: { name: c.chain.name, chainId: c.chain.chainId, network: c.chain.network },
    resource: {
      identifier: c.resource.identifier,
      name: c.resource.name,
      alias_: c.resource.alias,
      description: c.resource.description,
    },
    issuer: { account: c.issuer.account, name: c.issuer.name, entityType: c.issuer.entityType },
    metadataHash: c.metadataHash,
    supersedes: c.supersedes,
    issuedAt: c.issuedAt,
    expiresAt: c.expiresAt,
  };
}

/** Rebuilds the content layer from the `nota` argument of a `NotaMinted` log. */
export function fromEvent(n: any): NotaContent {
  return {
    version: n.version,
    type: n.type_,
    chain: { name: n.chain.name, chainId: Number(n.chain.chainId), network: n.chain.network },
    resource: {
      identifier: n.resource.identifier,
      name: n.resource.name,
      alias: n.resource.alias_,
      description: n.resource.description,
    },
    issuer: { account: n.issuer.account, name: n.issuer.name, entityType: n.issuer.entityType },
    metadataHash: n.metadataHash,
    supersedes: n.supersedes,
    issuedAt: Number(n.issuedAt),
    expiresAt: Number(n.expiresAt),
  };
}

/**
 * A minimal conforming file: an `address` on Ethereum mainnet whose identifier is the
 * issuer's own account, issued at the latest block time.
 */
export async function addressContent(issuer: string, overrides: Partial<NotaContent> = {}): Promise<NotaContent> {
  return {
    version: "1.1",
    type: "address",
    chain: { name: "ethereum", chainId: 1, network: "mainnet" },
    resource: { identifier: ethers.getAddress(issuer), name: "", alias: "", description: "" },
    issuer: { account: ethers.getAddress(issuer), name: "", entityType: "" },
    metadataHash: ZeroHash,
    supersedes: ZeroHash,
    issuedAt: await time.latest(),
    expiresAt: 0,
    ...overrides,
  };
}

/**
 * The content of protocol/v1.1/examples/generate-example.mjs. The example is signed by
 * Hardhat's well-known account #0, which is also the first signer in these tests.
 */
export const EXAMPLE = {
  issuer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  metadata: { tags: ["treasury"] },
  mintedAt: 1795564812,
  // The placeholder registry deployment the published vectors were computed under.
  domain: {
    name: "Notareum",
    version: "1.1",
    chainId: 11155111,
    verifyingContract: "0x0000000000000000000000000000000000001101",
  },
  // Vectors published in protocol/v1.1/01-nota-format.md, "Worked Example".
  typeHash: "0x101cebe40001c1f920d6879c790953bf9ee100de676d84700a6991c9fe9263e0",
  metadataHash: "0xfec7845fe0e94f248568afe4d26e53b1c6cfbd643d12afdad01a8f6481a68604",
  notaId: "0x74820ee3bb5ccaf696c2792f648c4e4c931ea37415a3956c381592e00e42da95",
  resourceId: "0x5e7876f6a775c7aa6499eeea02810c9278554263c4596e5d980d3ea9ce6739f1",
};

export function exampleContent(): NotaContent {
  return {
    version: "1.1",
    type: "address",
    chain: { name: "ethereum", chainId: 1, network: "mainnet" },
    resource: {
      identifier: EXAMPLE.issuer,
      name: "Example Treasury",
      alias: "example-treasury.nota",
      description: "Example receive address for the v1.1 container test vector",
    },
    issuer: { account: EXAMPLE.issuer, name: "Example Labs", entityType: "organization" },
    metadataHash: keccak256(metadataBytes(EXAMPLE.metadata)),
    supersedes: ZeroHash,
    issuedAt: 1795564800,
    expiresAt: 0,
  };
}

// ---------------------------------------------------------------------------
// Hashing, signing, canonical JSON
// ---------------------------------------------------------------------------
/** RFC 8785 (JCS) for objects, arrays, strings, safe integers and booleans. */
export function jcs(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(jcs).join(",") + "]";
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return "{" + Object.keys(o).sort().map((k) => JSON.stringify(k) + ":" + jcs(o[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

export function metadataBytes(metadata: unknown): Uint8Array {
  return toUtf8Bytes(jcs(metadata));
}

export function resourceIdOf(resourceType: number, chainId: number | bigint, identifier: string): string {
  return keccak256(solidityPacked(["uint8", "uint256", "bytes"], [resourceType, chainId, toUtf8Bytes(identifier)]));
}

export async function domainOf(registry: { getAddress(): Promise<string> }): Promise<TypedDataDomain> {
  return {
    name: "Notareum",
    version: "1.1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await registry.getAddress(),
  };
}

export function notaIdOf(domain: TypedDataDomain, content: NotaContent): string {
  return TypedDataEncoder.hash(domain, NOTA_TYPES, content);
}

export function signNota(signer: Signer, domain: TypedDataDomain, content: NotaContent): Promise<string> {
  return signer.signTypedData(domain, NOTA_TYPES, content);
}

/** The other valid ECDSA signature for the same message: `s` moved to the upper half. */
export function highS(signature: string): string {
  const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const sig = Signature.from(signature);
  const s = ethers.toBeHex(N - BigInt(sig.s), 32);
  return concat([sig.r, s, sig.v === 27 ? "0x1c" : "0x1b"]);
}

/**
 * ABI-encodes the arguments of `mint` / `check` with every string field given as raw
 * bytes. `string` and `bytes` share one ABI encoding, so this is how a caller delivers a
 * string that is not valid UTF-8, which ethers refuses to encode.
 */
export function encodeRawArgs(
  c: NotaContent,
  raw: Partial<Record<"identifier" | "name" | "alias" | "description" | "issuerName", BytesLike>>,
  metadata: BytesLike,
  signature: BytesLike,
): string {
  const b = (s: string) => toUtf8Bytes(s);
  return AbiCoder.defaultAbiCoder().encode(
    [
      "tuple(bytes,bytes,tuple(bytes,uint256,bytes),tuple(bytes,bytes,bytes,bytes),tuple(address,bytes,bytes),bytes32,bytes32,uint64,uint64)",
      "bytes",
      "bytes",
    ],
    [
      [
        b(c.version),
        b(c.type),
        [b(c.chain.name), c.chain.chainId, b(c.chain.network)],
        [
          raw.identifier ?? b(c.resource.identifier),
          raw.name ?? b(c.resource.name),
          raw.alias ?? b(c.resource.alias),
          raw.description ?? b(c.resource.description),
        ],
        [c.issuer.account, raw.issuerName ?? b(c.issuer.name), b(c.issuer.entityType)],
        c.metadataHash,
        c.supersedes,
        c.issuedAt,
        c.expiresAt,
      ],
      metadata,
      signature,
    ],
  );
}

// ---------------------------------------------------------------------------
// Minting
// ---------------------------------------------------------------------------
export interface MintOptions {
  /** Metadata object (serialized as canonical JSON) or raw bytes. Sets `metadataHash`. */
  metadata?: unknown;
  /** Account that submits and pays. Defaults to the issuer. */
  sender?: Signer;
}

/** Fills `metadataHash` from `metadata` and returns the bytes to submit. */
export function bindMetadata(content: NotaContent, metadata: unknown): Uint8Array {
  if (metadata === undefined) return new Uint8Array();
  const bytes =
    metadata instanceof Uint8Array ? metadata : typeof metadata === "string" && metadata.startsWith("0x")
      ? getBytes(metadata)
      : metadataBytes(metadata);
  content.metadataHash = keccak256(bytes);
  return bytes;
}

/** Signs `content` as `issuer` and mints it. */
export async function mintNota(
  registry: NotareumNotaRegistry,
  issuer: Signer,
  content: NotaContent,
  options: MintOptions = {},
) {
  const metadata = bindMetadata(content, options.metadata);
  const domain = await domainOf(registry);
  const signature = await signNota(issuer, domain, content);
  const notaId = notaIdOf(domain, content);
  const tx = await registry.connect(options.sender ?? issuer).mint(toStruct(content), metadata, signature);
  const receipt = await tx.wait();
  return { notaId, tx, receipt: receipt!, signature, metadata: hexlify(metadata) };
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------
/**
 * Deploys the access manager, the NOTA token, the registry and its Conformance Gate,
 * points the registry at the gate, and applies the access manager's own registry wiring.
 * The deployer is given the operator, protocol admin and pauser roles; `arbitrator`
 * is given the slashing arbitrator role.
 */
export async function deployRegistryFixture() {
  const [deployer, alice, bob, relayer, arbitrator, feeCollector, outsider] = await ethers.getSigners();

  const accessManager = (await (
    await ethers.getContractFactory("NotareumAccessManager")
  ).deploy(deployer.address)) as unknown as NotareumAccessManager;
  const authority = await accessManager.getAddress();

  const nota = (await (
    await ethers.getContractFactory("NotareumNOTAToken")
  ).deploy(authority)) as unknown as NotareumNOTAToken;

  const registry = (await (
    await ethers.getContractFactory("NotareumNotaRegistry")
  ).deploy(await nota.getAddress(), ALIAS_FEE, feeCollector.address, authority)) as unknown as NotareumNotaRegistry;
  const registryAddress = await registry.getAddress();

  const gate = (await (
    await ethers.getContractFactory("NotareumConformanceGate")
  ).deploy(registryAddress)) as unknown as NotareumConformanceGate;

  // As in scripts/deploy-all.ts: the admin sets the first gate, then roles are wired.
  await registry.setConformanceGate(await gate.getAddress());
  await accessManager.configureNotaRegistryPermissions(registryAddress);

  await accessManager.grantRole(ROLE.OPERATOR, deployer.address, 0);
  await accessManager.grantRole(ROLE.PROTOCOL_ADMIN, deployer.address, 0);
  await accessManager.grantRole(ROLE.PAUSER, deployer.address, 0);
  await accessManager.grantRole(ROLE.SLASHING_ARBITRATOR, arbitrator.address, 0);

  for (const account of [deployer, alice, bob, relayer]) {
    if (account !== deployer) await nota.transfer(account.address, parseEther("10000"));
    await nota.connect(account).approve(registryAddress, ethers.MaxUint256);
  }

  const domain = await domainOf(registry);

  return {
    accessManager,
    nota,
    registry,
    gate,
    domain,
    deployer,
    alice,
    bob,
    relayer,
    arbitrator,
    feeCollector,
    outsider,
  };
}
