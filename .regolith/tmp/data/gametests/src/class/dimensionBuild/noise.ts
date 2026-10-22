// ===========================================================================
// Noise — deterministic hashes and value noise for the generator.
//
//  • The hash functions are the SAME formulas the generator always used, so a world that was already generated keeps
//    matching the chunks that are generated later (no seams).
//  • `sampleGrid` evaluates a whole 2D patch of value noise in one go: every lattice node is hashed ONCE instead of
//    four times per block, which removes almost all Math.sin calls from the terrain height pass.
// ===========================================================================

const fade = (t: number): number => t * t * (3 - 2 * t);

export class Noise {
  seedFx = 0;

  private ixs = new Float64Array(64);
  private txs = new Float64Array(64);
  private izs = new Float64Array(64);
  private tzs = new Float64Array(64);
  private nodes = new Float64Array(256);

  setSeed(seed: number): void {
    this.seedFx = (((seed | 0) >>> 0) % 100003) * 0.7311;
  }

  hash2(x: number, z: number, seed = 0): number {
    const v = Math.sin(x * 127.1 + z * 311.7 + seed * 74.7 + this.seedFx) * 43758.5453123;
    return v - Math.floor(v);
  }

  hash3(x: number, y: number, z: number, seed = 0): number {
    const v = Math.sin(x * 157.3 + y * 269.5 + z * 331.9 + seed * 71.1 + this.seedFx) * 43758.5453123;
    return v - Math.floor(v);
  }

  valueNoise(x: number, z: number, seed = 0): number {
    const x0 = Math.floor(x), z0 = Math.floor(z);
    const tx = fade(x - x0), tz = fade(z - z0);
    const a = this.hash2(x0, z0, seed), b = this.hash2(x0 + 1, z0, seed);
    const c = this.hash2(x0, z0 + 1, seed), d = this.hash2(x0 + 1, z0 + 1, seed);
    const l0 = a + (b - a) * tx, l1 = c + (d - c) * tx;
    return l0 + (l1 - l0) * tz;
  }

  valueNoise3D(x: number, y: number, z: number, seed = 0): number {
    const x0 = Math.floor(x), y0 = Math.floor(y), z0 = Math.floor(z);
    const tx = fade(x - x0), ty = fade(y - y0), tz = fade(z - z0);
    const h000 = this.hash3(x0, y0, z0, seed), h100 = this.hash3(x0 + 1, y0, z0, seed);
    const h010 = this.hash3(x0, y0 + 1, z0, seed), h110 = this.hash3(x0 + 1, y0 + 1, z0, seed);
    const h001 = this.hash3(x0, y0, z0 + 1, seed), h101 = this.hash3(x0 + 1, y0, z0 + 1, seed);
    const h011 = this.hash3(x0, y0 + 1, z0 + 1, seed), h111 = this.hash3(x0 + 1, y0 + 1, z0 + 1, seed);
    const x00 = h000 + (h100 - h000) * tx, x10 = h010 + (h110 - h010) * tx;
    const x01 = h001 + (h101 - h001) * tx, x11 = h011 + (h111 - h011) * tx;
    const y0v = x00 + (x10 - x00) * ty, y1v = x01 + (x11 - x01) * ty;
    return y0v + (y1v - y0v) * tz;
  }

  /**
   * Value noise of a `nx` x `nz` patch: out[a * nz + b] = valueNoise(fxs[a], fzs[b], seed).
   * The sample positions are separable (one per column / one per row), which is the case for every terrain noise.
   */
  sampleGrid(out: Float64Array, fxs: ArrayLike<number>, fzs: ArrayLike<number>, nx: number, nz: number, seed: number): void {
    if (this.ixs.length < nx) { this.ixs = new Float64Array(nx); this.txs = new Float64Array(nx); }
    if (this.izs.length < nz) { this.izs = new Float64Array(nz); this.tzs = new Float64Array(nz); }
    const ixs = this.ixs, txs = this.txs, izs = this.izs, tzs = this.tzs;
    let i0 = Infinity, i1 = -Infinity, k0 = Infinity, k1 = -Infinity;
    for (let a = 0; a < nx; a++) {
      const f = Math.floor(fxs[a]);
      ixs[a] = f; txs[a] = fade(fxs[a] - f);
      if (f < i0) i0 = f;
      if (f > i1) i1 = f;
    }
    for (let b = 0; b < nz; b++) {
      const f = Math.floor(fzs[b]);
      izs[b] = f; tzs[b] = fade(fzs[b] - f);
      if (f < k0) k0 = f;
      if (f > k1) k1 = f;
    }
    const w = k1 - k0 + 2;
    const need = (i1 - i0 + 2) * w;
    if (this.nodes.length < need) this.nodes = new Float64Array(need);
    const nodes = this.nodes;
    for (let i = i0; i <= i1 + 1; i++) {
      for (let k = k0; k <= k1 + 1; k++) nodes[(i - i0) * w + (k - k0)] = this.hash2(i, k, seed);
    }
    for (let a = 0; a < nx; a++) {
      const tx = txs[a], rowBase = (ixs[a] - i0) * w;
      for (let b = 0; b < nz; b++) {
        const base = rowBase + (izs[b] - k0);
        const A = nodes[base], B = nodes[base + w], C = nodes[base + 1], D = nodes[base + w + 1];
        const l0 = A + (B - A) * tx, l1 = C + (D - C) * tx;
        out[a * nz + b] = l0 + (l1 - l0) * tzs[b];
      }
    }
  }
}
