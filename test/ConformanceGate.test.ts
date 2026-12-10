import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, reset, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { TypedDataEncoder, ZeroHash, concat, keccak256, parseEther, toUtf8Bytes } from "ethers";
import {
  ALIAS_FEE,
  Control,
  DAY,
  EXAMPLE,
  NOTA_TYPES,
  ResourceType,
  Status,
  addressContent,
  bindMetadata,
  deployRegistryFixture,
  encodeRawArgs,
  exampleContent,
  fromEvent,
  highS,
  jcs,
  metadataBytes,
  mintNota,
  notaIdOf,
  resourceIdOf,
  signNota,
  toStruct,
  type NotaContent,
} from "./helpers/nota";
import * as reference from "./helpers/reference";

type Ctx = Awaited<ReturnType<typeof deployRegistryFixture>>;
type Mutate = (c: NotaContent) => void | Promise<void>;

describe("ConformanceGate", function () {
  // A checksummed address that is nobody's account in these tests.
  const OTHER_ADDRESS = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const TX_HASH = "0x" + "ab".repeat(32);
  const CID_V0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
  const CID_V1 = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

  /** Builds alice's default file, applies `mutate`, and signs the result. */
  async function prepare(ctx: Ctx, mutate?: Mutate, metadata?: unknown) {
    const c = await addressContent(ctx.alice.address);
    const bytes = bindMetadata(c, metadata);
    if (mutate) await mutate(c);
    const signature = await signNota(ctx.alice, ctx.domain, c);
    return { c, bytes, signature };
  }

  /** The mutated file is correctly signed, so the only thing wrong with it is `rule`. */
  async function expectRule(ctx: Ctx, rule: number, mutate?: Mutate, metadata?: unknown) {
    const { c, bytes, signature } = await prepare(ctx, mutate, metadata);
    await expect(ctx.gate.check(toStruct(c), bytes, signature))
      .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
      .withArgs(rule);
  }

  async function expectPass(ctx: Ctx, mutate?: Mutate, metadata?: unknown) {
    const { c, bytes, signature } = await prepare(ctx, mutate, metadata);
    return ctx.gate.check(toStruct(c), bytes, signature);
  }

  /** Describes a resource that is not the issuer's own address. */
  const asType = (type: string, identifier: string, chainId = 1): Mutate => (c) => {
    c.type = type;
    c.chain.chainId = chainId;
    c.resource.identifier = identifier;
  };

  // -------------------------------------------------------------------------
  // Published test vectors and the passing mint
  // -------------------------------------------------------------------------
  describe("Example content (protocol/v1.1/examples/generate-example.mjs)", function () {
    // Start from the configured genesis date so the example can be minted at the block
    // time its receipt records, whatever ran before this block.
    before(async function () {
      await reset();
    });

    it("the Nota type hash is the published value", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      expect(await registry.NOTA_TYPEHASH()).to.equal(EXAMPLE.typeHash);
      expect(keccak256(toUtf8Bytes(TypedDataEncoder.from(NOTA_TYPES).encodeType("Nota")))).to.equal(
        EXAMPLE.typeHash,
      );
    });

    it("the domain separator is the EIP-712 domain of this registry", async function () {
      const { registry, domain } = await loadFixture(deployRegistryFixture);
      expect(await registry.domainSeparator()).to.equal(TypedDataEncoder.hashDomain(domain));
    });

    it("hashNota equals ethers TypedDataEncoder.hash for the example content", async function () {
      const { registry, domain } = await loadFixture(deployRegistryFixture);
      const content = exampleContent();
      expect(await registry.hashNota(toStruct(content))).to.equal(
        TypedDataEncoder.hash(domain, NOTA_TYPES, content),
      );
    });

    it("the on-chain struct hash reproduces the published notaId under the published domain", async function () {
      const { registry } = await loadFixture(deployRegistryFixture);
      const content = exampleContent();
      const structHash = await registry.hashNotaStruct(toStruct(content));
      expect(structHash).to.equal(TypedDataEncoder.hashStruct("Nota", NOTA_TYPES, content));
      expect(keccak256(concat(["0x1901", TypedDataEncoder.hashDomain(EXAMPLE.domain), structHash]))).to.equal(
        EXAMPLE.notaId,
      );
      expect(content.metadataHash).to.equal(EXAMPLE.metadataHash);
      expect(await registry.computeResourceId(ResourceType.ADDRESS, 1, toUtf8Bytes(EXAMPLE.issuer))).to.equal(
        EXAMPLE.resourceId,
      );
    });

    it("mints the example content", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const { registry, gate, nota, deployer, feeCollector, domain } = ctx;
      expect(deployer.address).to.equal(EXAMPLE.issuer);

      const content = exampleContent();
      const metadata = metadataBytes(EXAMPLE.metadata);
      const signature = await signNota(deployer, domain, content);
      const notaId = notaIdOf(domain, content);

      // Preflight, a few seconds before the mint, agrees with what the mint will record.
      await time.increaseTo(EXAMPLE.mintedAt - 5);
      const preflight = await gate.check(toStruct(content), metadata, signature);
      expect(preflight.notaId).to.equal(notaId);
      expect(preflight.resourceId).to.equal(EXAMPLE.resourceId);
      expect(preflight.controlProof).to.equal(Control.SELF);

      await time.setNextBlockTimestamp(EXAMPLE.mintedAt);
      const tx = await registry.mint(toStruct(content), metadata, signature);
      const receipt = (await tx.wait())!;

      await expect(tx)
        .to.emit(registry, "NotaMinted")
        .withArgs(
          notaId,
          EXAMPLE.resourceId,
          EXAMPLE.issuer,
          1,
          Control.SELF,
          (n: unknown) => jcs(fromEvent(n)) === jcs(content),
          ethers.hexlify(metadata),
          signature,
        );
      await expect(tx)
        .to.emit(registry, "AliasRegistered")
        .withArgs(EXAMPLE.resourceId, EXAMPLE.issuer, "example-treasury.nota");
      await expect(tx).to.changeTokenBalances(nota, [deployer, feeCollector], [-ALIAS_FEE, ALIAS_FEE]);

      const record = await registry.getNota(notaId);
      expect(record.resourceId).to.equal(EXAMPLE.resourceId);
      expect(record.issuer).to.equal(EXAMPLE.issuer);
      expect(record.metadataHash).to.equal(EXAMPLE.metadataHash);
      expect(record.supersedes).to.equal(ZeroHash);
      expect(record.supersededBy).to.equal(ZeroHash);
      expect(record.status).to.equal(Status.REGISTERED);
      expect(record.level).to.equal(0);
      expect(record.controlProof).to.equal(Control.SELF);
      expect(record.ruleset).to.equal(1);
      expect(record.mintedAt).to.equal(EXAMPLE.mintedAt);
      expect(record.expiresAt).to.equal(0);
      expect(record.updatedAt).to.equal(EXAMPLE.mintedAt);

      expect(await registry.headOf(EXAMPLE.resourceId, EXAMPLE.issuer)).to.equal(notaId);
      expect(await registry.resolveAlias("example-treasury.nota")).to.equal(notaId);
      expect(await registry.isLive(notaId)).to.equal(true);

      // First file for a new resource, with metadata, a new alias and an alias fee.
      expect(receipt.gasUsed).to.be.lessThan(480_000n);
    });
  });

  describe("Ruleset", function () {
    it("reports ruleset 1 and the draft time parameters", async function () {
      const { gate, registry } = await loadFixture(deployRegistryFixture);
      expect(await gate.RULESET()).to.equal(1);
      expect(await gate.MINT_WINDOW()).to.equal(DAY);
      expect(await gate.MAX_CLOCK_SKEW()).to.equal(15 * 60);
      expect(await gate.registry()).to.equal(await registry.getAddress());
    });

    it("accepts the minimal conforming file", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const { c, bytes, signature } = await prepare(ctx);
      const result = await ctx.gate.check(toStruct(c), bytes, signature);
      expect(result.notaId).to.equal(notaIdOf(ctx.domain, c));
      expect(result.resourceId).to.equal(resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address));
      expect(result.controlProof).to.equal(Control.SELF);
    });
  });

  // -------------------------------------------------------------------------
  // G1 -- Envelope
  // -------------------------------------------------------------------------
  describe("G1 envelope", function () {
    const failing: [string, Mutate][] = [
      ["version other than 1.1", (c) => void (c.version = "1.0")],
      ["empty version", (c) => void (c.version = "")],
      ["unregistered type", (c) => void (c.type = "wallet")],
      ["type name in the wrong case", (c) => void (c.type = "Address")],
      ["uppercase chain name", (c) => void (c.chain.name = "Ethereum")],
      ["empty chain name", (c) => void (c.chain.name = "")],
      ["chain name with an underscore", (c) => void (c.chain.name = "eth_main")],
      ["chain name of 33 characters", (c) => void (c.chain.name = "a".repeat(33))],
      ["unknown network", (c) => void (c.chain.network = "main")],
      ["unknown entity type", (c) => void (c.issuer.entityType = "dao")],
    ];
    for (const [name, mutate] of failing) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 1, mutate);
      });
    }

    it("accepts every network and entity type the format defines", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      for (const network of ["mainnet", "testnet", "devnet"]) {
        await expectPass(ctx, (c) => void (c.chain.network = network));
      }
      for (const entityType of ["", "individual", "organization"]) {
        await expectPass(ctx, (c) => void (c.issuer.entityType = entityType));
      }
      await expectPass(ctx, (c) => void (c.chain.name = "arbitrum-one-0123456789-abcdefgh"));
    });

    it("refuses a type that governance has removed", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await ctx.registry.removeResourceType(ResourceType.ADDRESS);
      await expectRule(ctx, 1);
    });
  });

  // -------------------------------------------------------------------------
  // G2 -- Field limits
  // -------------------------------------------------------------------------
  describe("G2 field limits", function () {
    const failing: [string, Mutate][] = [
      ["name over 64 bytes", (c) => void (c.resource.name = "a".repeat(65))],
      ["name over 64 bytes counted in UTF-8, not characters", (c) => void (c.resource.name = "中".repeat(22))],
      ["description over 512 bytes", (c) => void (c.resource.description = "a".repeat(513))],
      ["issuer name over 64 bytes", (c) => void (c.issuer.name = "a".repeat(65))],
      ["alias over 68 bytes", (c) => void (c.resource.alias = "a".repeat(64) + ".nota")],
      [
        "identifier over 256 bytes",
        (c) => {
          c.chain.chainId = 0;
          c.resource.identifier = "a".repeat(257);
        },
      ],
      ["chain ID above the JSON integer range", (c) => void (c.chain.chainId = 2n ** 53n)],
    ];
    for (const [name, mutate] of failing) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 2, mutate);
      });
    }

    it("accepts strings exactly at their limits", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectPass(ctx, (c) => {
        c.resource.name = "a".repeat(64);
        c.resource.description = "b".repeat(512);
        c.issuer.name = "中".repeat(21); // 63 bytes
        c.resource.alias = "a".repeat(63) + ".nota";
        c.chain.chainId = 2n ** 53n - 1n;
      });
    });

    it("refuses metadata over maxMetadataBytes and accepts it at the limit", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const metadata = metadataBytes(EXAMPLE.metadata); // 21 bytes
      await ctx.registry.setMaxMetadataBytes(metadata.length - 1);
      await expectRule(ctx, 2, undefined, metadata);
      await ctx.registry.setMaxMetadataBytes(metadata.length);
      await expectPass(ctx, undefined, metadata);
    });

    it("refuses metadata over the 32,768-byte format limit", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 2, undefined, toUtf8Bytes('{"a":"' + "x".repeat(32_768) + '"}'));
    });
  });

  // -------------------------------------------------------------------------
  // G3 -- Text safety (Content Safety Rules T1 to T6)
  // -------------------------------------------------------------------------
  describe("G3 text safety", function () {
    const failing: [string, Mutate][] = [
      ["T2: a control character in the name", (c) => void (c.resource.name = "bad\u0007name")],
      ["T2: a line break in the description", (c) => void (c.resource.description = "line one\nline two")],
      ["T2: U+007F", (c) => void (c.resource.name = "del\u007f")],
      ["T2: a C1 control (U+0085)", (c) => void (c.issuer.name = "next\u0085line")],
      ["T3: a right-to-left override", (c) => void (c.resource.name = "abc\u202edef")],
      ["T3: a directional isolate", (c) => void (c.resource.description = "abc\u2067def")],
      ["T4: a zero-width space", (c) => void (c.resource.name = "ab\u200bcd")],
      ["T4: a zero-width joiner", (c) => void (c.resource.name = "ab\u200dcd")],
      ["T4: a byte order mark", (c) => void (c.issuer.name = "\ufeffLabs")],
      ["T5: a no-break space", (c) => void (c.resource.name = "ab\u00a0cd")],
      ["T5: an ideographic space", (c) => void (c.resource.description = "ab\u3000cd")],
      ["T6: a private-use character", (c) => void (c.resource.name = "ab\ue000cd")],
      ["T6: a noncharacter", (c) => void (c.resource.name = "ab\ufdd0cd")],
      [
        "T3 in an identifier before the identifier grammar is consulted",
        (c) => {
          c.chain.name = "bitcoin";
          c.chain.chainId = 0;
          c.resource.identifier = "bc1q\u202eabc";
        },
      ],
    ];
    for (const [name, mutate] of failing) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 3, mutate);
      });
    }

    it("refuses T1: malformed UTF-8 in metadata", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      // An overlong encoding of '/' inside a metadata string.
      const metadata = concat([toUtf8Bytes('{"a":"'), "0xc0af", toUtf8Bytes('"}')]);
      await expectRule(ctx, 3, undefined, ethers.getBytes(metadata));
    });

    it("refuses T1: malformed UTF-8 in a string field", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const { c, signature } = await prepare(ctx);
      // ethers will not encode an ill-formed string, so the name is supplied as raw bytes.
      for (const rawName of ["0xc0af", "0xeda080", "0xf4908080", "0xe282", "0x80"]) {
        const data = concat([
          ctx.gate.interface.getFunction("check")!.selector,
          encodeRawArgs(c, { name: rawName }, "0x", signature),
        ]);
        let revertData: string | undefined;
        try {
          await ethers.provider.call({ to: await ctx.gate.getAddress(), data });
        } catch (e: any) {
          revertData = e.data ?? e.error?.data ?? e.info?.error?.data;
        }
        expect(revertData, `no revert for ${rawName}`).to.be.a("string");
        const parsed = ctx.gate.interface.parseError(revertData!)!;
        expect(parsed.name).to.equal("ConformanceFailed");
        expect(parsed.args[0]).to.equal(3n);
      }
    });

    it("refuses forbidden code points in metadata", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      for (const bad of ["\u202e", "\u200b", "\u00a0", "\ue000", "\u0001"]) {
        await expectRule(ctx, 3, undefined, toUtf8Bytes(`{"a":"x${bad}y"}`));
      }
    });

    it("accepts ordinary non-ASCII text", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectPass(
        ctx,
        (c) => {
          c.resource.name = "Café Zürich 中文 😀";
          c.resource.description = "Ελληνικά, العربية, עברית, हिन्दी, 日本語 and a description long enough to cross a word.";
          c.issuer.name = "Ångström Labs";
        },
        { note: "naïve café – 東京" },
      );
    });

    describe("textRule", function () {
      // [bytes, expected rule]
      const vectors: [string, string, number][] = [
        ["empty", "0x", 0],
        ["printable ASCII across two words", ethers.hexlify(toUtf8Bytes("The quick brown fox jumps over the lazy dog 0123456789 ~!@#")), 0],
        ["U+00E9", "0xc3a9", 0],
        ["U+4E2D", "0xe4b8ad", 0],
        ["U+1F600", "0xf09f9880", 0],
        ["U+FFFD", "0xefbfbd", 0],
        ["U+E01EF (last of plane 14 that is not a tag or a noncharacter)", "0xf3a087af", 0],
        ["U+2065 (not in the T4 list)", "0xe281a5", 0],
        // T1
        ["overlong two-byte form (C0 AF)", "0xc0af", 1],
        ["overlong two-byte form (C1 BF)", "0xc1bf", 1],
        ["overlong three-byte form (E0 80 AF)", "0xe080af", 1],
        ["overlong four-byte form (F0 80 80 AF)", "0xf08080af", 1],
        ["surrogate U+D800 (ED A0 80)", "0xeda080", 1],
        ["surrogate U+DFFF (ED BF BF)", "0xedbfbf", 1],
        ["above U+10FFFF (F4 90 80 80)", "0xf4908080", 1],
        ["lead byte F5", "0xf5808080", 1],
        ["lead byte FF", "0xff", 1],
        ["continuation byte with no lead", "0x80", 1],
        ["truncated two-byte sequence", "0xc3", 1],
        ["truncated three-byte sequence", "0xe282", 1],
        ["truncated four-byte sequence", "0xf09f98", 1],
        ["lead followed by a non-continuation", "0xc341", 1],
        // T2
        ["U+0000", "0x00", 2],
        ["U+0009 tab", "0x09", 2],
        ["U+000A line feed", "0x0a", 2],
        ["U+001F", "0x1f", 2],
        ["U+007F", "0x7f", 2],
        ["U+0080", "0xc280", 2],
        ["U+009F", "0xc29f", 2],
        ["a control character after a 32-byte clean run", ethers.hexlify(toUtf8Bytes("a".repeat(40) + "\u0007")), 2],
        ["U+007F inside a 32-byte word", ethers.hexlify(toUtf8Bytes("a".repeat(10) + "\u007f" + "a".repeat(30))), 2],
        // T3
        ["U+061C", "0xd89c", 3],
        ["U+200E", "0xe2808e", 3],
        ["U+200F", "0xe2808f", 3],
        ["U+202A", "0xe280aa", 3],
        ["U+202E", "0xe280ae", 3],
        ["U+2066", "0xe281a6", 3],
        ["U+2069", "0xe281a9", 3],
        // T4
        ["U+00AD", "0xc2ad", 4],
        ["U+034F", "0xcd8f", 4],
        ["U+180E", "0xe1a08e", 4],
        ["U+200B", "0xe2808b", 4],
        ["U+200C", "0xe2808c", 4],
        ["U+200D", "0xe2808d", 4],
        ["U+2028", "0xe280a8", 4],
        ["U+2029", "0xe280a9", 4],
        ["U+2060", "0xe281a0", 4],
        ["U+2064", "0xe281a4", 4],
        ["U+FEFF", "0xefbbbf", 4],
        ["U+FFF9", "0xefbfb9", 4],
        ["U+FFFB", "0xefbfbb", 4],
        ["U+E0000", "0xf3a08080", 4],
        ["U+E007F", "0xf3a081bf", 4],
        // T5
        ["U+00A0", "0xc2a0", 5],
        ["U+1680", "0xe19a80", 5],
        ["U+2000", "0xe28080", 5],
        ["U+200A", "0xe2808a", 5],
        ["U+202F", "0xe280af", 5],
        ["U+205F", "0xe2819f", 5],
        ["U+3000", "0xe38080", 5],
        // T6
        ["U+E000", "0xee8080", 6],
        ["U+F8FF", "0xefa3bf", 6],
        ["U+FDD0", "0xefb790", 6],
        ["U+FDEF", "0xefb7af", 6],
        ["U+FFFE", "0xefbfbe", 6],
        ["U+FFFF", "0xefbfbf", 6],
        ["U+1FFFE", "0xf09fbfbe", 6],
        ["U+EFFFF", "0xf3afbfbf", 6],
        ["U+F0000", "0xf3b08080", 6],
        ["U+10FFFD", "0xf48fbfbd", 6],
        ["U+10FFFF", "0xf48fbfbf", 6],
      ];

      it("classifies every listed code point range", async function () {
        const { gate } = await loadFixture(deployRegistryFixture);
        for (const [name, bytes, rule] of vectors) {
          expect(await gate.textRule(bytes), name).to.equal(rule);
        }
      });

      it("agrees with the code point lists of T2 to T6 over the whole Basic Multilingual Plane", async function () {
        const { gate } = await loadFixture(deployRegistryFixture);
        const inRanges = (cp: number, ranges: [number, number][]) => ranges.some(([a, b]) => cp >= a && cp <= b);
        const lists: [number, [number, number][]][] = [
          [2, [[0x00, 0x1f], [0x7f, 0x9f]]],
          [3, [[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]]],
          [4, [[0xad, 0xad], [0x034f, 0x034f], [0x180e, 0x180e], [0x200b, 0x200d], [0x2028, 0x2029], [0x2060, 0x2064], [0xfeff, 0xfeff], [0xfff9, 0xfffb]]],
          [5, [[0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]]],
          [6, [[0xe000, 0xf8ff], [0xfdd0, 0xfdef], [0xfffe, 0xffff]]],
        ];
        const expected = (cp: number) => lists.find(([, ranges]) => inRanges(cp, ranges))?.[0] ?? 0;

        // Every code point that some rule refuses, its neighbours, and a spread of others.
        const sample = new Set<number>();
        for (const [, ranges] of lists) {
          for (const [a, b] of ranges) {
            for (let cp = Math.max(a - 1, 0); cp <= Math.min(b + 1, 0xffff); cp++) {
              if (b - a < 64 || cp <= a + 2 || cp >= b - 2) sample.add(cp);
            }
          }
        }
        for (let cp = 0; cp <= 0xffff; cp += 97) sample.add(cp);

        const calls: Promise<void>[] = [];
        for (const cp of sample) {
          if (cp >= 0xd800 && cp <= 0xdfff) continue; // surrogates are not scalar values
          const bytes = toUtf8Bytes(String.fromCodePoint(cp));
          calls.push(
            gate.textRule(bytes).then((rule) => {
              expect(rule, `U+${cp.toString(16).toUpperCase().padStart(4, "0")}`).to.equal(expected(cp));
            }),
          );
        }
        await Promise.all(calls);
      });
    });
  });

  // -------------------------------------------------------------------------
  // The scanners against a byte-at-a-time reference
  // -------------------------------------------------------------------------
  describe("Scanners agree with the reference implementation", function () {
    const hex = (bytes: number[] | Uint8Array) => ethers.hexlify(Uint8Array.from(bytes));

    /** Runs `cases` through a contract call and the reference, and compares. */
    async function compare<T>(
      cases: Uint8Array[],
      onChain: (bytes: Uint8Array) => Promise<T>,
      expected: (bytes: Uint8Array) => T,
    ) {
      for (let i = 0; i < cases.length; i += 200) {
        await Promise.all(
          cases.slice(i, i + 200).map(async (bytes) => {
            expect(await onChain(bytes), hex(bytes)).to.equal(expected(bytes));
          }),
        );
      }
    }

    it("textRule: every refused code point and its neighbours, at every offset in a window", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const points = new Set<number>([0x7e, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xffff, 0x10000, 0x10ffff]);
      for (const [a, b] of reference.REFUSED_RANGES) {
        for (const cp of [a - 1, a, a + 1, b - 1, b, b + 1]) if (cp >= 0x20 && cp <= 0x10ffff) points.add(cp);
      }
      for (let plane = 0; plane <= 16; plane++) for (const low of [0xfffd, 0xfffe, 0xffff]) points.add(plane * 0x10000 + low);

      const cases: Uint8Array[] = [];
      const rng = reference.prng(1);
      for (const cp of points) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue;
        const encoded = reference.encodeCodePoint(cp);
        // alone, after a clean prefix that straddles the window boundary, and before a clean suffix
        for (const before of [0, 29 + rng.int(6), 64]) {
          cases.push(Uint8Array.from([...Array(before).fill(0x61), ...encoded, ...Array(rng.int(40)).fill(0x62)]));
        }
      }
      await compare(cases, (b) => gate.textRule(b).then(Number), reference.textRule);
    });

    it("textRule: the edges of the blocks that are accepted without classification", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const cases: Uint8Array[] = [];
      // First and last code point of every two- and three-byte lead, and their neighbours.
      for (let lead = 0xc2; lead <= 0xdf; lead++) {
        const first = (lead & 0x1f) << 6;
        for (const cp of [first - 1, first, first + 1, first + 0x3e, first + 0x3f, first + 0x40]) cases.push(Uint8Array.from(reference.encodeCodePoint(cp)));
      }
      for (let lead = 0xe0; lead <= 0xef; lead++) {
        const first = (lead & 0x0f) << 12;
        for (const cp of [first - 1, first, first + 1, first + 0xffe, first + 0xfff, first + 0x1000]) {
          if (cp >= 0x800) cases.push(Uint8Array.from(reference.encodeCodePoint(cp)));
        }
      }
      // Every lead byte with good, bad and missing continuation bytes, at the end of the
      // input and before more text.
      for (let lead = 0x80; lead <= 0xff; lead++) {
        for (const tail of [[], [0x80], [0xbf], [0x41], [0xc0], [0x80, 0x80], [0xbf, 0xbf], [0x80, 0x41], [0x41, 0x80], [0x80, 0xc0], [0x80, 0x80, 0x80], [0x90, 0x80, 0x80], [0x8f, 0xbf, 0xbf]]) {
          cases.push(Uint8Array.from([lead, ...tail]));
          cases.push(Uint8Array.from([0x61, lead, ...tail, 0x62, 0x63]));
        }
      }
      await compare(cases, (b) => gate.textRule(b).then(Number), reference.textRule);
    });

    it("never reads past the end of the string it was given", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const to = await gate.getAddress();
      const coder = ethers.AbiCoder.defaultAbiCoder();

      /** Calls `fn(bytes)` with `after` placed in calldata directly behind the string. */
      const call = async (fn: "textRule" | "isDisplayString" | "isStructuredObject", text: number[], after: number[]) => {
        const padding = Array((64 - ((text.length + after.length) % 32)) % 32).fill(0);
        const data = concat([
          gate.interface.getFunction(fn)!.selector,
          coder.encode(["uint256", "uint256"], [32, text.length]),
          Uint8Array.from([...text, ...after, ...padding]),
        ]);
        const [result] = gate.interface.decodeFunctionResult(fn, await ethers.provider.call({ to, data }));
        return result;
      };
      const ascii = (text: string) => [...toUtf8Bytes(text)];

      // A sequence cut off by the end of the string is malformed, even when the bytes
      // that would complete it happen to follow in calldata.
      const truncated: [number[], number[]][] = [
        [[0xc3], [0xa9]], // U+00E9, a block accepted without classification
        [[0xc2], [0xa9]], // U+00A9, classified
        [[0xe4], [0xb8, 0xad]], // U+4E2D
        [[0xe4, 0xb8], [0xad]],
        [[0xe2, 0x82], [0xac]], // U+20AC
        [[0xf0, 0x9f, 0x98], [0x80]], // U+1F600
        [[0xf0], [0x9f, 0x98, 0x80]],
      ];
      for (const [head, rest] of truncated) {
        for (const prefix of [0, 31, 32, 40]) {
          const text = [...Array(prefix).fill(0x61), ...head];
          expect(await call("textRule", text, rest), ethers.hexlify(Uint8Array.from(text))).to.equal(1n);
          // The complete sequence, inside the string, is fine.
          expect(await call("textRule", [...text, ...rest], [])).to.equal(0n);
        }
      }
      // What follows the string is not scanned.
      for (const length of [0, 1, 31, 32, 33, 64, 70]) {
        const text = Array(length).fill(0x61);
        expect(await call("textRule", text, [0x01, 0x7f, 0xff, 0xe2, 0x80, 0xae]), `length ${length}`).to.equal(0n);
      }

      // Display strings: a pattern completed only by bytes outside the string is not a match.
      for (const prefix of ["", "a".repeat(29), "a".repeat(31), "a".repeat(40)]) {
        expect(await call("isDisplayString", ascii(prefix + "a:"), ascii("//")), prefix).to.equal(true);
        expect(await call("isDisplayString", ascii(prefix + "a:/"), ascii("/"))).to.equal(true);
        expect(await call("isDisplayString", ascii(prefix + "0x1234567"), ascii("8"))).to.equal(true);
        expect(await call("isDisplayString", ascii(prefix + "0"), ascii("x12345678"))).to.equal(true);
        expect(await call("isDisplayString", ascii(prefix + "a"), ascii("  "))).to.equal(true);
        expect(await call("isDisplayString", ascii(prefix + "0x12345678"), [])).to.equal(false);
        expect(await call("isDisplayString", ascii(prefix + "a://"), [])).to.equal(false);
      }

      // Metadata: structural bytes outside the string do not change the verdict.
      for (const filler of [0, 20, 24, 25, 60]) {
        const good = ascii('{"a":"' + "x".repeat(filler) + '"}');
        for (const after of ['}', '"', '\\', '{{{{', ']']) {
          expect(await call("isStructuredObject", good, ascii(after)), `${filler} ${after}`).to.equal(true);
        }
        const open = ascii('{"a":"' + "x".repeat(filler) + '}');
        expect(await call("isStructuredObject", open, ascii('"}'))).to.equal(false);
      }
    });

    it("textRule: random byte strings", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const rng = reference.prng(2);
      const cases: Uint8Array[] = [];
      for (let n = 0; n < 3000; n++) {
        const out: number[] = [];
        const length = rng.int(90);
        const style = rng.int(4);
        while (out.length < length) {
          const roll = rng.next();
          if (style === 0 || roll < 0.6) out.push(0x20 + rng.int(0x5f)); // printable ASCII
          else if (roll < 0.8) out.push(...reference.encodeCodePoint(rng.pick([0xe9, 0x4e2d, 0x1f600, 0x3b1, 0x5d0, 0x436, 0x644, 0xac00, 0x915, 0x3042])));
          else if (roll < 0.9) {
            // a well-formed encoding of anything, refused or not, surrogates and overlong included
            const cp = rng.pick([rng.int(0x800), rng.int(0x10000), rng.int(0x200000), 0x2000 + rng.int(0x70)]);
            out.push(...reference.encodeCodePoint(cp));
          } else out.push(rng.int(256)); // any byte at all
        }
        cases.push(Uint8Array.from(out));
      }
      await compare(cases, (b) => gate.textRule(b).then(Number), reference.textRule);
    });

    it("isDisplayString: random strings over the characters the rules look for", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const rng = reference.prng(3);
      // 0xa0, 0xba, 0xb0, 0xf8 are non-ASCII bytes that reduce to a space, ':', '0' and 'x'.
      const alphabet = [0x20, 0x20, 0x3a, 0x2f, 0x2f, 0x30, 0x78, 0x58, 0x61, 0x46, 0x39, 0x67, 0x41, 0xa0, 0xba, 0xb0, 0xf8];
      const cases: Uint8Array[] = [];
      for (let n = 0; n < 4000; n++) {
        const length = rng.int(100);
        const dense = rng.next() < 0.5;
        const out: number[] = [];
        for (let i = 0; i < length; i++) out.push(dense || rng.next() < 0.15 ? rng.pick(alphabet) : 0x62);
        // plant a pattern at a random offset, so they also fall across window boundaries
        if (rng.next() < 0.5 && length > 12) {
          const pattern = rng.pick(["  ", "://", "0x12345678", "0XabcdefAB", "0x1234567g", ":/ /", "0x 1234567"]);
          const at = rng.int(length - pattern.length);
          for (let i = 0; i < pattern.length; i++) out[at + i] = pattern.charCodeAt(i);
        }
        cases.push(Uint8Array.from(out));
      }
      await compare(cases, (b) => gate.isDisplayString(b), reference.isDisplayString);
    });

    it("isStructuredObject: random nestings, strings and escapes", async function () {
      const { gate } = await loadFixture(deployRegistryFixture);
      const rng = reference.prng(4);
      // 0xa2, 0xdb, 0xdc, 0xfd are non-ASCII bytes that reduce to '"', '[', '\' and '}'.
      const filler = [0x61, 0x3a, 0x2c, 0x31, 0x20, 0xa2, 0xdb, 0xdc, 0xfd, 0xe4];
      const structural = [0x22, 0x22, 0x5c, 0x7b, 0x7d, 0x5b, 0x5d];
      const cases: Uint8Array[] = [];

      // Generated objects: mostly well formed, of every depth up to past the limit.
      const value = (depth: number, out: number[]) => {
        const roll = rng.next();
        if (depth > 0 && roll < 0.35) {
          out.push(0x7b);
          for (let i = rng.int(3); i >= 0; i--) {
            string(out);
            out.push(0x3a);
            value(depth - 1, out);
            if (i > 0) out.push(0x2c);
          }
          out.push(0x7d);
        } else if (depth > 0 && roll < 0.6) {
          out.push(0x5b);
          for (let i = rng.int(3); i >= 0; i--) {
            value(depth - 1, out);
            if (i > 0) out.push(0x2c);
          }
          out.push(0x5d);
        } else if (roll < 0.85) string(out);
        else out.push(0x31);
      };
      const string = (out: number[]) => {
        out.push(0x22);
        for (let i = rng.int(rng.pick([4, 12, 70])); i > 0; i--) {
          const roll = rng.next();
          if (roll < 0.08) out.push(0x5c, rng.pick([0x22, 0x5c]));
          else if (roll < 0.16) out.push(rng.pick([0x7b, 0x7d, 0x5b, 0x5d]));
          else out.push(rng.pick(filler));
        }
        out.push(0x22);
      };
      for (let n = 0; n < 2500; n++) {
        const out: number[] = [0x7b];
        for (let i = rng.int(3); i >= 0; i--) {
          string(out);
          out.push(0x3a);
          value(rng.int(10), out);
          if (i > 0) out.push(0x2c);
        }
        out.push(0x7d);
        // Half of them are then damaged in one place.
        if (rng.next() < 0.5) {
          const at = rng.int(out.length);
          const roll = rng.next();
          if (roll < 0.4) out[at] = rng.pick(structural);
          else if (roll < 0.7) out.splice(at, 1);
          else out.splice(at, 0, rng.pick(structural));
        }
        cases.push(Uint8Array.from(out));
      }

      // Unstructured noise over the same bytes.
      for (let n = 0; n < 2500; n++) {
        const length = rng.int(80);
        const out: number[] = [0x7b];
        for (let i = 0; i < length; i++) out.push(rng.next() < 0.3 ? rng.pick(structural) : rng.pick(filler));
        out.push(0x7d);
        cases.push(Uint8Array.from(out));
      }

      const accepted = cases.filter((c) => reference.isStructuredObject(c)).length;
      expect(accepted).to.be.greaterThan(500); // the comparison covers both verdicts
      await compare(cases, (b) => gate.isStructuredObject(b), reference.isStructuredObject);
    });

    it("EIP-55: agrees with ethers on random addresses and their near misses", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const rng = reference.prng(5);
      const base = await addressContent(ctx.alice.address);
      base.type = "contract";

      const identifiers: string[] = [];
      for (let n = 0; n < 150; n++) {
        const raw = "0x" + Array.from({ length: 40 }, () => "0123456789abcdef"[rng.int(16)]).join("");
        const good = ethers.getAddress(raw);
        identifiers.push(good);
        // flip the case of one letter, if it has any
        const letters = [...good.slice(2)].map((ch, i) => (/[a-fA-F]/.test(ch) ? i : -1)).filter((i) => i >= 0);
        if (letters.length > 0) {
          const i = 2 + rng.pick(letters);
          const ch = good[i];
          identifiers.push(good.slice(0, i) + (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()) + good.slice(i + 1));
        }
      }
      await Promise.all(
        identifiers.map(async (identifier) => {
          const c = { ...base, resource: { ...base.resource, identifier } };
          const valid = ethers.getAddress(identifier.toLowerCase()) === identifier;
          const call = ctx.gate.check(toStruct(c), "0x", await signNota(ctx.alice, ctx.domain, c));
          if (valid) await call;
          else await expect(call).to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed").withArgs(4);
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // G4 -- Identifier grammar
  // -------------------------------------------------------------------------
  describe("G4 identifier grammar", function () {
    const lower = OTHER_ADDRESS.toLowerCase();
    const failing: [string, Mutate][] = [
      ["an address without its checksum (all lowercase)", (c) => void (c.resource.identifier = c.resource.identifier.toLowerCase())],
      ["an address in all uppercase", (c) => void (c.resource.identifier = "0x" + c.resource.identifier.slice(2).toUpperCase())],
      ["an address with one letter in the wrong case", asType("contract", "0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")],
      ["an address with 39 hex digits", asType("contract", OTHER_ADDRESS.slice(0, -1))],
      ["an address with a trailing character", asType("contract", OTHER_ADDRESS + "0")],
      ["an address with a 0X prefix", asType("contract", "0X" + OTHER_ADDRESS.slice(2))],
      ["an address with a non-hex digit", asType("contract", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeg")],
      ["an empty identifier", asType("contract", "")],
      ["a transaction hash with uppercase hex", asType("transaction", "0x" + "AB".repeat(32))],
      ["a transaction hash with 63 hex digits", asType("transaction", TX_HASH.slice(0, -1))],
      ["a transaction hash without 0x", asType("transaction", "ab".repeat(33))],
      ["an NFT without a token ID", asType("nft", OTHER_ADDRESS)],
      ["an NFT with an empty token ID", asType("nft", OTHER_ADDRESS + "/")],
      ["an NFT token ID with a leading zero", asType("nft", OTHER_ADDRESS + "/0123")],
      ["an NFT token ID that is not decimal", asType("nft", OTHER_ADDRESS + "/12a")],
      ["an NFT token ID above uint256", asType("nft", OTHER_ADDRESS + "/" + (2n ** 256n).toString())],
      ["an NFT whose address has no checksum", asType("nft", lower + "/1")],
      ["an NFT with a separator other than a slash", asType("nft", OTHER_ADDRESS + ":1")],
      ["a CID with the ipfs:// prefix", asType("ipfs", "ipfs://" + CID_V0)],
      ["a CIDv0 of the wrong length", asType("ipfs", CID_V0.slice(0, -1))],
      ["a CIDv0 with a character outside base58btc", asType("ipfs", "Qm0" + CID_V0.slice(3))],
      ["a CIDv1 in uppercase base32", asType("ipfs", "b" + CID_V1.slice(1).toUpperCase())],
      ["a CIDv1 with a digit outside base32", asType("ipfs", CID_V1.slice(0, -1) + "8")],
      ["a CIDv1 prefix with nothing after it", asType("ipfs", "b")],
      ["a CID in another multibase", asType("ipfs", "z" + CID_V0)],
      ["a metadata identifier with no scheme", asType("metadata", "example.com/doc.json")],
      ["a metadata URI whose scheme starts with a digit", asType("metadata", "1http://example.com")],
      ["a metadata URI with an uppercase scheme", asType("metadata", "HTTPS://example.com")],
      ["a metadata URI with nothing after the colon", asType("metadata", "https:")],
      ["a metadata URI containing a space", asType("metadata", "https://example.com/a b")],
      ["a native identifier containing a space", asType("address", "bc1q abc", 0)],
      ["an empty native identifier", asType("address", "", 0)],
      ["a native identifier over 128 characters", asType("address", "a".repeat(129), 0)],
    ];
    for (const [name, mutate] of failing) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 4, mutate);
      });
    }

    const passing: [string, Mutate][] = [
      ["a checksummed contract address", asType("contract", OTHER_ADDRESS)],
      ["an address with digits only, which has one spelling", asType("contract", "0x" + "1234567890".repeat(4))],
      ["a lowercase transaction hash", asType("transaction", TX_HASH)],
      ["an NFT with token ID 0", asType("nft", OTHER_ADDRESS + "/0")],
      ["an NFT with a decimal token ID", asType("nft", OTHER_ADDRESS + "/1234")],
      ["an NFT with the largest uint256 token ID", asType("nft", OTHER_ADDRESS + "/" + (2n ** 256n - 1n).toString())],
      ["a CIDv0", asType("ipfs", CID_V0, 0)],
      ["a CIDv1 in lowercase base32", asType("ipfs", CID_V1)],
      ["an https URI", asType("metadata", "https://example.com/doc.json?v=1#top")],
      ["a URN", asType("metadata", "urn:uuid:6e8bc430-9c3a-11d9-9669-0800200c9a66", 0)],
      ["a Bitcoin address, checked for character set only", asType("address", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", 0)],
      ["a Solana transaction signature", asType("transaction", "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW", 0)],
    ];
    for (const [name, mutate] of passing) {
      it(`accepts ${name}`, async function () {
        const result = await expectPass(await loadFixture(deployRegistryFixture), mutate);
        expect(result.controlProof).to.equal(Control.CLAIMED);
      });
    }

    it("holds a governance-added type to printable ASCII", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await ctx.registry.addResourceType(10, "domain");
      const result = await expectPass(ctx, asType("domain", "example.com"));
      expect(result.resourceId).to.equal(resourceIdOf(10, 1, "example.com"));
      await expectRule(ctx, 4, asType("domain", "example .com"));
      await expectRule(ctx, 4, asType("domain", ""));
    });
  });

  // -------------------------------------------------------------------------
  // G5 -- Alias grammar
  // -------------------------------------------------------------------------
  describe("G5 alias grammar", function () {
    const failing: [string, string][] = [
      ["an uppercase letter", "Alice.nota"],
      ["no .nota suffix", "alice"],
      ["another suffix", "alice.eth"],
      ["an empty label", ".nota"],
      ["a leading hyphen", "-alice.nota"],
      ["a trailing hyphen", "alice-.nota"],
      ["an underscore", "al_ice.nota"],
      ["a dot inside the label", "al.ice.nota"],
      ["a suffix in the wrong case", "alice.NOTA"],
    ];
    for (const [name, alias] of failing) {
      it(`refuses an alias with ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 5, (c) => void (c.resource.alias = alias));
      });
    }

    it("accepts conforming aliases", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      for (const alias of ["a.nota", "alice.nota", "alice-01.nota", "0-0.nota", "a".repeat(63) + ".nota"]) {
        await expectPass(ctx, (c) => void (c.resource.alias = alias));
      }
    });
  });

  // -------------------------------------------------------------------------
  // G6 -- Display strings
  // -------------------------------------------------------------------------
  describe("G6 display strings", function () {
    const failing: [string, Mutate][] = [
      ["a leading space in the name", (c) => void (c.resource.name = " Treasury")],
      ["a trailing space in the name", (c) => void (c.resource.name = "Treasury ")],
      ["two consecutive spaces", (c) => void (c.resource.description = "two  spaces")],
      ["a link in the name", (c) => void (c.resource.name = "see https://example.com")],
      ["a link in the description", (c) => void (c.resource.description = "docs at ipfs://abc")],
      ["a link in the issuer name", (c) => void (c.issuer.name = "x://y")],
      ["an address in the name", (c) => void (c.resource.name = "pay " + OTHER_ADDRESS)],
      ["0x and eight hex digits in the description", (c) => void (c.resource.description = "ref 0x1234abcd.")],
      ["0X and eight hex digits", (c) => void (c.issuer.name = "0XDEADBEEF")],
      ["eight hex digits at the very end", (c) => void (c.resource.name = "id-0x00000000")],
    ];
    for (const [name, mutate] of failing) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 6, mutate);
      });
    }

    it("accepts text that only resembles the refused patterns", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectPass(ctx, (c) => {
        c.resource.name = "Ratio 10:1 a/b 0x1234567";
        c.resource.description = "0xZZ is not hex: // nor is this a link. 100x leverage, 0 x 12345678";
        c.issuer.name = "Example Labs";
      });
    });
  });

  // -------------------------------------------------------------------------
  // G7 -- Metadata binding and the structural scan
  // -------------------------------------------------------------------------
  describe("G7 metadata binding", function () {
    it("refuses metadata whose hash is not metadataHash", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 7, (c) => void (c.metadataHash = keccak256("0x1234")), EXAMPLE.metadata);
    });

    it("refuses metadata when metadataHash is zero", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 7, (c) => void (c.metadataHash = ZeroHash), EXAMPLE.metadata);
    });

    it("refuses a non-zero metadataHash without metadata", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 7, (c) => void (c.metadataHash = keccak256("0x1234")));
      // keccak256 of no bytes is not an alternative spelling of "no metadata".
      await expectRule(ctx, 7, (c) => void (c.metadataHash = keccak256("0x")));
    });

    const malformed: [string, string][] = [
      ["an array at the top level", '["a"]'],
      ["a bare string", '"a"'],
      ["an object that is never closed", '{"a":{"b":1}'],
      ["an unterminated string", '{"a":"x}'],
      ["a closing bracket of the wrong kind", '{"a":[1}'],
      ["a mismatched closing brace", '{"a":{"b":1]}'],
      ["a second top-level value", "{}{}"],
      ["a surplus closing brace", '{"a":1}}'],
      ["a \\u escape", '{"a":"\\u0041"}'],
      ["a \\n escape", '{"a":"line\\nbreak"}'],
      ["a \\/ escape", '{"a":"a\\/b"}'],
      ["a backslash outside a string", '{"a":\\"b"}'],
      ["nesting nine levels deep", "{" + '"a":{'.repeat(8) + "}".repeat(8) + "}"],
      ["arrays nested nine levels deep", '{"a":' + "[".repeat(8) + "]".repeat(8) + "}"],
    ];
    for (const [name, json] of malformed) {
      it(`refuses ${name}`, async function () {
        await expectRule(await loadFixture(deployRegistryFixture), 7, undefined, toUtf8Bytes(json));
      });
    }

    const wellFormed: [string, string][] = [
      ["an empty object", "{}"],
      ["the example metadata", jcs(EXAMPLE.metadata)],
      ["escaped quotes and backslashes", '{"a":"say \\"hi\\" c:\\\\dir\\\\"}'],
      ["brackets and braces inside strings", '{"a":"}{][","b":["]","{"]}'],
      ["nesting eight levels deep", "{" + '"a":{'.repeat(7) + "}".repeat(7) + "}"],
      ["mixed nesting eight levels deep", '{"a":[{"b":[{"c":[{"d":[1,2,3]}]}]}]}'],
    ];
    for (const [name, json] of wellFormed) {
      it(`accepts ${name}`, async function () {
        await expectPass(await loadFixture(deployRegistryFixture), undefined, toUtf8Bytes(json));
      });
    }
  });

  // -------------------------------------------------------------------------
  // G8 -- Time window
  // -------------------------------------------------------------------------
  describe("G8 time window", function () {
    /** Mints alice's default file in a block stamped `blockTime`. */
    async function mintAt(ctx: Ctx, blockTime: number, mutate: Mutate) {
      const c = await addressContent(ctx.alice.address);
      await mutate(c);
      const signature = await signNota(ctx.alice, ctx.domain, c);
      await time.setNextBlockTimestamp(blockTime);
      // An explicit gas limit skips estimation, so a refused mint is mined at `blockTime` too.
      return ctx.registry.connect(ctx.alice).mint(toStruct(c), "0x", signature, { gasLimit: 3_000_000 });
    }

    async function blockTime() {
      return (await time.latest()) + 1000;
    }

    it("accepts a request issued exactly MINT_WINDOW ago", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(mintAt(ctx, t, (c) => void (c.issuedAt = t - DAY))).to.emit(ctx.registry, "NotaMinted");
    });

    it("refuses a request issued more than MINT_WINDOW ago", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(mintAt(ctx, t, (c) => void (c.issuedAt = t - DAY - 1)))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(8);
    });

    it("accepts a request issued exactly MAX_CLOCK_SKEW ahead", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(mintAt(ctx, t, (c) => void (c.issuedAt = t + 900))).to.emit(ctx.registry, "NotaMinted");
    });

    it("refuses a request issued further ahead than MAX_CLOCK_SKEW", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(mintAt(ctx, t, (c) => void (c.issuedAt = t + 901)))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(8);
    });

    it("refuses a file that has already expired", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(
        mintAt(ctx, t, (c) => {
          c.issuedAt = t;
          c.expiresAt = t;
        }),
      )
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(8);
    });

    it("accepts a file that expires after the block", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const t = await blockTime();
      await expect(
        mintAt(ctx, t, (c) => {
          c.issuedAt = t;
          c.expiresAt = t + 1;
        }),
      ).to.emit(ctx.registry, "NotaMinted");
    });

    it("refuses an expiry above the JSON integer range", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 8, (c) => void (c.expiresAt = 2n ** 53n));
      await expectPass(ctx, (c) => void (c.expiresAt = 2n ** 53n - 1n));
    });
  });

  // -------------------------------------------------------------------------
  // G9 -- Signature
  // -------------------------------------------------------------------------
  describe("G9 signature", function () {
    async function expectSignatureRefused(ctx: Ctx, c: NotaContent, signature: string) {
      await expect(ctx.gate.check(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(9);
    }

    it("refuses a signature by an account other than the issuer", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      await expectSignatureRefused(ctx, c, await signNota(ctx.bob, ctx.domain, c));
    });

    it("refuses content changed after signing", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, ctx.domain, c);
      c.resource.name = "Changed";
      await expectSignatureRefused(ctx, c, signature);
    });

    it("refuses a signature made for another registry", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, { ...ctx.domain, verifyingContract: OTHER_ADDRESS }, c);
      await expectSignatureRefused(ctx, c, signature);
    });

    it("refuses the high-s form of a valid signature", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, ctx.domain, c);
      const malleated = highS(signature);
      // The ecrecover precompile recovers the issuer from both forms; only low-s is admitted.
      for (const form of [signature, malleated]) {
        const recovered = await ethers.provider.call({
          to: "0x0000000000000000000000000000000000000001",
          data: concat([
            notaIdOf(ctx.domain, c),
            ethers.zeroPadValue(ethers.dataSlice(form, 64, 65), 32),
            ethers.dataSlice(form, 0, 64),
          ]),
        });
        expect(ethers.getAddress(ethers.dataSlice(recovered, 12))).to.equal(ctx.alice.address);
      }
      await ctx.gate.check(toStruct(c), "0x", signature);
      await expectSignatureRefused(ctx, c, malleated);
    });

    it("refuses signatures that are not 65 bytes or whose v is not 27 or 28", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const signature = await signNota(ctx.alice, ctx.domain, c);
      await expectSignatureRefused(ctx, c, "0x");
      await expectSignatureRefused(ctx, c, ethers.Signature.from(signature).compactSerialized);
      await expectSignatureRefused(ctx, c, signature + "00");
      const v = Number(ethers.dataSlice(signature, 64, 65));
      await expectSignatureRefused(ctx, c, concat([ethers.dataSlice(signature, 0, 64), ethers.toBeHex(v - 27, 1)]));
    });

    describe("contract accounts (ERC-1271)", function () {
      async function walletFixture() {
        const ctx = await deployRegistryFixture();
        const wallet = await (await ethers.getContractFactory("MockERC1271Wallet")).deploy(ctx.alice.address);
        return { ...ctx, wallet, walletAddress: await wallet.getAddress() };
      }

      it("accepts a signature the issuer contract validates", async function () {
        const ctx = await loadFixture(walletFixture);
        const c = await addressContent(ctx.walletAddress);
        const signature = await signNota(ctx.alice, ctx.domain, c);
        const result = await ctx.gate.check(toStruct(c), "0x", signature);
        expect(result.notaId).to.equal(notaIdOf(ctx.domain, c));
      });

      it("refuses a signature the issuer contract rejects", async function () {
        const ctx = await loadFixture(walletFixture);
        const c = await addressContent(ctx.walletAddress);
        await expectSignatureRefused(ctx, c, await signNota(ctx.bob, ctx.domain, c));
        await expectSignatureRefused(ctx, c, "0x");
      });

      it("follows the contract when its signing key is rotated", async function () {
        const ctx = await loadFixture(walletFixture);
        const c = await addressContent(ctx.walletAddress);
        const byAlice = await signNota(ctx.alice, ctx.domain, c);
        await ctx.wallet.connect(ctx.alice).setOwner(ctx.bob.address);
        await expectSignatureRefused(ctx, c, byAlice);
        await ctx.gate.check(toStruct(c), "0x", await signNota(ctx.bob, ctx.domain, c));
      });

      it("refuses an issuer contract that does not implement ERC-1271", async function () {
        const ctx = await loadFixture(walletFixture);
        const c = await addressContent(await ctx.nota.getAddress());
        await expectSignatureRefused(ctx, c, await signNota(ctx.alice, ctx.domain, c));
      });
    });
  });

  // -------------------------------------------------------------------------
  // G10 to G13 -- Rules that depend on registry state
  // -------------------------------------------------------------------------
  describe("G10 uniqueness", function () {
    it("refuses a second mint of the same request", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      const { signature } = await mintNota(ctx.registry, ctx.alice, c);
      await expect(ctx.registry.connect(ctx.relayer).mint(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(10);
      await expect(ctx.gate.check(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(10);
    });
  });

  describe("G11 succession", function () {
    async function mintedFixture() {
      const ctx = await deployRegistryFixture();
      const first = await mintNota(ctx.registry, ctx.alice, await addressContent(ctx.alice.address));
      return { ...ctx, head: first.notaId };
    }

    it("refuses a second file for the same resource that does not name the head", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expectRule(ctx, 11, (c) => void (c.resource.name = "Second"));
    });

    it("refuses a successor that names a file other than the head", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expectRule(ctx, 11, (c) => {
        c.resource.name = "Second";
        c.supersedes = keccak256("0x01");
      });
    });

    it("refuses supersedes when the issuer has no live file for the resource", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await expectRule(ctx, 11, (c) => void (c.supersedes = keccak256("0x01")));
    });

    it("refuses naming another issuer's file for the same resource", async function () {
      const ctx = await loadFixture(mintedFixture);
      // Bob makes his own claim about alice's address; alice's head is not his to supersede.
      const c = await addressContent(ctx.bob.address);
      c.resource.identifier = ctx.alice.address;
      c.supersedes = ctx.head;
      const signature = await signNota(ctx.bob, ctx.domain, c);
      await expect(ctx.gate.check(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(11);
    });

    it("refuses superseding a head that is PENDING or DISPUTED", async function () {
      const ctx = await loadFixture(mintedFixture);
      const successor: Mutate = (c) => {
        c.resource.name = "Second";
        c.supersedes = ctx.head;
      };
      await ctx.registry.setStatus(ctx.head, Status.PENDING);
      await expectRule(ctx, 11, successor);
      await ctx.registry.setStatus(ctx.head, Status.REGISTERED);
      await ctx.registry.setStatus(ctx.head, Status.DISPUTED);
      await expectRule(ctx, 11, successor);
    });

    it("accepts a successor that names the head", async function () {
      const ctx = await loadFixture(mintedFixture);
      await expectPass(ctx, (c) => {
        c.resource.name = "Second";
        c.supersedes = ctx.head;
      });
    });
  });

  describe("G12 denylist", function () {
    it("refuses a denied resource", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await ctx.registry.setDenied(resourceIdOf(ResourceType.ADDRESS, 1, ctx.alice.address), true);
      await expectRule(ctx, 12);
      // The same address on another chain is a different resource.
      await expectPass(ctx, (c) => void (c.chain.chainId = 10));
    });

    it("refuses a denied issuer, whatever the resource", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      await ctx.registry.setIssuerDenied(ctx.alice.address, true);
      await expectRule(ctx, 12);
      await expectRule(ctx, 12, asType("contract", OTHER_ADDRESS));
      await ctx.registry.setIssuerDenied(ctx.alice.address, false);
      await expectPass(ctx);
    });
  });

  describe("G13 alias availability and fees", function () {
    async function aliasFixture() {
      const ctx = await deployRegistryFixture();
      const c = await addressContent(ctx.alice.address);
      c.resource.alias = "alice.nota";
      const first = await mintNota(ctx.registry, ctx.alice, c);
      return { ...ctx, head: first.notaId };
    }

    it("refuses an alias bound to another claim", async function () {
      const ctx = await loadFixture(aliasFixture);
      const c = await addressContent(ctx.bob.address);
      c.resource.alias = "alice.nota";
      const signature = await signNota(ctx.bob, ctx.domain, c);
      await expect(ctx.gate.check(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(13);
      await expect(ctx.registry.connect(ctx.bob).mint(toStruct(c), "0x", signature))
        .to.be.revertedWithCustomError(ctx.registry, "ConformanceFailed")
        .withArgs(13);
    });

    it("refuses a second alias for a claim that already has one", async function () {
      const ctx = await loadFixture(aliasFixture);
      await expectRule(ctx, 13, (c) => {
        c.supersedes = ctx.head;
        c.resource.alias = "alice-two.nota";
      });
    });

    it("lets a successor keep the claim's alias", async function () {
      const ctx = await loadFixture(aliasFixture);
      await expectPass(ctx, (c) => {
        c.supersedes = ctx.head;
        c.resource.alias = "alice.nota";
      });
    });

    it("collects aliasFee and mintFee from the submitter, not the issuer", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const mintFee = parseEther("2");
      await ctx.registry.setMintFee(mintFee);
      const c = await addressContent(ctx.bob.address);
      c.resource.alias = "bob.nota";
      const { tx, notaId } = await mintNota(ctx.registry, ctx.bob, c, { sender: ctx.relayer });
      await expect(tx).to.changeTokenBalances(
        ctx.nota,
        [ctx.relayer, ctx.bob, ctx.feeCollector],
        [-(mintFee + ALIAS_FEE), 0, mintFee + ALIAS_FEE],
      );
      await expect(tx)
        .to.emit(ctx.registry, "MintFeesCollected")
        .withArgs(notaId, ctx.relayer.address, mintFee, ALIAS_FEE);
    });

    it("reverts when the submitter cannot pay the fees", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      c.resource.alias = "alice.nota";
      const signature = await signNota(ctx.alice, ctx.domain, c);
      // `outsider` holds no NOTA and has given no allowance.
      await expect(ctx.registry.connect(ctx.outsider).mint(toStruct(c), "0x", signature)).to.be.revertedWithCustomError(
        ctx.nota,
        "ERC20InsufficientAllowance",
      );
    });
  });

  // -------------------------------------------------------------------------
  // Order of evaluation
  // -------------------------------------------------------------------------
  describe("Preflight", function () {
    it("reports rule 9 for conforming content that is not yet signed", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      await expect(ctx.gate.check(toStruct(c), "0x", "0x"))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(9);
    });

    it("reports content and state failures before the missing signature", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      c.resource.name = "see https://example.com";
      await expect(ctx.gate.check(toStruct(c), "0x", "0x"))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(6);

      c.resource.name = "";
      await ctx.registry.setIssuerDenied(ctx.alice.address, true);
      await expect(ctx.gate.check(toStruct(c), "0x", "0x"))
        .to.be.revertedWithCustomError(ctx.gate, "ConformanceFailed")
        .withArgs(12);
    });
  });

  // -------------------------------------------------------------------------
  // Control proof
  // -------------------------------------------------------------------------
  describe("Control proof", function () {
    it("is SELF for the issuer's own address on any EVM chain", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      for (const chainId of [1, 137, 31337]) {
        const result = await expectPass(ctx, (c) => void (c.chain.chainId = chainId));
        expect(result.controlProof).to.equal(Control.SELF);
      }
    });

    it("is CLAIMED for an address the issuer did not sign as", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const result = await expectPass(ctx, (c) => void (c.resource.identifier = ctx.bob.address));
      expect(result.controlProof).to.equal(Control.CLAIMED);
    });

    it("is CLAIMED for the issuer's own address under any other type", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const result = await expectPass(ctx, (c) => void (c.type = "contract"));
      expect(result.controlProof).to.equal(Control.CLAIMED);
    });

    it("is CLAIMED on a chain without an EIP-155 chain ID", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const result = await expectPass(ctx, (c) => void (c.chain.chainId = 0));
      expect(result.controlProof).to.equal(Control.CLAIMED);
    });

    it("is SELF for a contract account only on the registry chain", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const wallet = await (await ethers.getContractFactory("MockERC1271Wallet")).deploy(ctx.alice.address);
      const walletAddress = await wallet.getAddress();
      const registryChainId = (await ethers.provider.getNetwork()).chainId;

      for (const [chainId, expected] of [
        [registryChainId, Control.SELF],
        [1n, Control.CLAIMED],
      ] as const) {
        const c = await addressContent(walletAddress);
        c.chain.chainId = chainId;
        const result = await ctx.gate.check(toStruct(c), "0x", await signNota(ctx.alice, ctx.domain, c));
        expect(result.controlProof).to.equal(expected);
      }
    });

    it("is recorded by the mint and carried in the event", async function () {
      const ctx = await loadFixture(deployRegistryFixture);
      const c = await addressContent(ctx.alice.address);
      c.type = "contract";
      c.resource.identifier = OTHER_ADDRESS;
      const { tx, notaId } = await mintNota(ctx.registry, ctx.alice, c);
      await expect(tx)
        .to.emit(ctx.registry, "NotaMinted")
        .withArgs(
          notaId,
          resourceIdOf(ResourceType.CONTRACT, 1, OTHER_ADDRESS),
          ctx.alice.address,
          1,
          Control.CLAIMED,
          (n: unknown) => jcs(fromEvent(n)) === jcs(c),
          "0x",
          (s: string) => s.length === 132,
        );
      expect((await ctx.registry.getNota(notaId)).controlProof).to.equal(Control.CLAIMED);
    });
  });
});
