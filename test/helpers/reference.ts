/**
 * Plain, byte-at-a-time reference implementations of the gate's scanners, written from
 * the rule tables in protocol/v1.1/10-conformance-gate.md. The contract's versions work a
 * 32-byte window at a time; the tests run both over the same inputs and compare.
 */

type Range = [number, number];

const T_RULES: [number, Range[]][] = [
  [2, [[0x0000, 0x001f], [0x007f, 0x009f]]],
  [3, [[0x061c, 0x061c], [0x200e, 0x200f], [0x202a, 0x202e], [0x2066, 0x2069]]],
  [
    4,
    [
      [0x00ad, 0x00ad],
      [0x034f, 0x034f],
      [0x180e, 0x180e],
      [0x200b, 0x200d],
      [0x2028, 0x2029],
      [0x2060, 0x2064],
      [0xfeff, 0xfeff],
      [0xfff9, 0xfffb],
      [0xe0000, 0xe007f],
    ],
  ],
  [5, [[0x00a0, 0x00a0], [0x1680, 0x1680], [0x2000, 0x200a], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000]]],
  [6, [[0xe000, 0xf8ff], [0xfdd0, 0xfdef], [0xfffe, 0xffff], [0xf0000, 0x10ffff]]],
];

/** The Content Safety Rule (2 to 6) that refuses a code point, or 0. */
export function codePointRule(cp: number): number {
  for (const [rule, ranges] of T_RULES) {
    if (ranges.some(([a, b]) => cp >= a && cp <= b)) return rule;
  }
  // T6 also refuses the last two code points of every plane.
  if ((cp & 0xfffe) === 0xfffe) return 6;
  return 0;
}

/** Every code point range named by T2 to T6, for building test inputs. */
export const REFUSED_RANGES: Range[] = T_RULES.flatMap(([, ranges]) => ranges);

/** 0 if `bytes` is well-formed UTF-8 free of refused code points, else the rule (1 to 6). */
export function textRule(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i];
    let size: number;
    let cp: number;
    if (lead < 0x80) {
      size = 1;
      cp = lead;
    } else if (lead >= 0xc2 && lead <= 0xdf) {
      size = 2;
      cp = lead & 0x1f;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      size = 3;
      cp = lead & 0x0f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      size = 4;
      cp = lead & 0x07;
    } else {
      return 1;
    }
    if (i + size > bytes.length) return 1;
    for (let k = 1; k < size; k++) {
      const c = bytes[i + k];
      if ((c & 0xc0) !== 0x80) return 1;
      cp = cp * 64 + (c & 0x3f);
    }
    if (size === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) return 1;
    if (size === 4 && (cp < 0x10000 || cp > 0x10ffff)) return 1;
    const rule = codePointRule(cp);
    if (rule !== 0) return rule;
    i += size;
  }
  return 0;
}

const isHex = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

/** Display String Rules (G6). */
export function isDisplayString(s: Uint8Array): boolean {
  const n = s.length;
  if (n === 0) return true;
  if (s[0] === 0x20 || s[n - 1] === 0x20) return false;
  for (let i = 0; i < n; i++) {
    if (s[i] === 0x20 && i + 1 < n && s[i + 1] === 0x20) return false;
    if (s[i] === 0x3a && i + 2 < n && s[i + 1] === 0x2f && s[i + 2] === 0x2f) return false;
    if (s[i] === 0x30 && i + 9 < n && (s[i + 1] === 0x78 || s[i + 1] === 0x58)) {
      let digits = 0;
      while (digits < 8 && isHex(s[i + 2 + digits])) digits++;
      if (digits === 8) return false;
    }
  }
  return true;
}

/** Metadata structural scan (G7). */
export function isStructuredObject(m: Uint8Array, maxDepth = 8): boolean {
  const n = m.length;
  if (n < 2 || m[0] !== 0x7b || m[n - 1] !== 0x7d) return false;
  const open: number[] = [];
  let inString = false;
  for (let i = 0; i < n; i++) {
    const c = m[i];
    if (inString) {
      if (c === 0x22) inString = false;
      else if (c === 0x5c) {
        i++;
        if (i >= n || (m[i] !== 0x22 && m[i] !== 0x5c)) return false;
      }
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (open.length === maxDepth) return false;
      open.push(c);
    } else if (c === 0x7d || c === 0x5d) {
      if (open.pop() !== (c === 0x7d ? 0x7b : 0x5b)) return false;
      if (open.length === 0 && i !== n - 1) return false;
    } else if (c === 0x5c) return false;
  }
  return !inString && open.length === 0;
}

/** Small deterministic generator, so a failing case can be reproduced. */
export function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
  };
}

/** UTF-8 encoding of any value up to 0x1FFFFF, including surrogates and out-of-range values. */
export function encodeCodePoint(cp: number): number[] {
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
}
