// NEON NONOGRAM SOLVER — solver.js
// Arsitektur (dipelajari dari referensi, ditulis sendiri):
//  - Propagasi constraint baris/kolom dengan propagator baris eksak (line.js)
//  - Cache hasil line solving (gaya pbnsolve v1.07: pola baris yang sama muncul
//    berulang di cabang search)
//  - Fully Probing (gaya LalaFrogKK / Wu et al. 2013): coba tiap sel belum
//    diketahui dengan kedua nilai + propagasi; kontradiksi -> nilai lawan terpaksa
//  - Backtracking pada baris paling terkekang (penempatan paling sedikit);
//    cabang = penempatan baris itu, diurutkan by progres propagasi
//  - Fallback bila waktu habis: isi sisa sel by majority-vote (blackFrac)
//
// Sel: 0 = belum diketahui, 1 = hitam, 2 = putih. Grid datar Uint8Array(H*W).

import { analyzeLine, enumerateLine, samplePlacement } from './line.js';

const COUNT_CAP = 1e12;

export class NonogramSolver {
  constructor(rowRuns, colRuns, opts = {}) {
    this.H = rowRuns.length;
    this.W = colRuns.length;
    this.rowRuns = rowRuns;
    this.colRuns = colRuns;
    this.grid = new Uint8Array(this.H * this.W);
    // Cache line solving per garis (runs tetap per garis — tidak perlu masuk kunci).
    // Kunci = pola known sebagai string latin1 (6x lebih cepat dari toString()).
    this.rowCache = Array.from({ length: this.H }, () => new Map());
    this.colCache = Array.from({ length: this.W }, () => new Map());
    this.cacheSize = 0;
    this.deadline = opts.deadline || 0; // timestamp ms; 0 = tanpa batas (hanya untuk uji lokal)
    // Anggaran KERJA (deterministik, untuk entry kit): 1 unit = 1 lineSolve
    // (cache miss) + 1 probe. Bila workBudget diset, SEMUA keputusan cut-off
    // memakai workUsed, BUKAN jam dinding (dua eksekusi harus byte-identik).
    this.workBudget = opts.workBudget || 0; // 0 = tanpa batas kerja
    this.maxProbe = opts.maxProbe ?? 60; // kandidat FP per ronde
    this.maxBranchPlacements = opts.maxBranchPlacements ?? 512;
    this.nodeCap = opts.nodeCap ?? 3000; // node search sebelum restart
    this.branchMode = opts.branchMode ?? 'probe'; // 'probe' | 'place' | 'auto'
    this.placeThreshold = opts.placeThreshold ?? 32; // 'auto': pakai penempatan bila placements <= ini
    this.sampleTries = opts.sampleTries ?? 96; // percobaan sampling penempatan
    this.sampleKeep = opts.sampleKeep ?? 24; // penempatan sampel yang disimpan
    this.restartSeed = 0; // 0 = deterministik; >0 = acak urutan penempatan
    this._randState = 123456789;
    this.stats = {
      lineSolves: 0, cacheHits: 0, probes: 0, probeForced: 0,
      nodes: 0, propagations: 0,
    };
    this._colBuf = new Uint8Array(this.H);
    this.timedOut = false;
  }

  // RNG kecil (mulberry32) untuk pengacakan restart.
  _rand() {
    let a = this._randState |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    this._randState = a;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  timeLeft() {
    if (!this.deadline) return Infinity;
    return this.deadline - Date.now();
  }
  // Kerja terpakai: lineSolves (cache miss) + probes. Satu-satunya ukuran
  // yang dipakai untuk cut-off bila workBudget diset (deterministik).
  workUsed() {
    return this.stats.lineSolves + this.stats.probes;
  }
  outOfTime() {
    if (this.workBudget && this.workUsed() >= this.workBudget) { this.timedOut = true; return true; }
    if (this.deadline && Date.now() >= this.deadline) { this.timedOut = true; return true; }
    return false;
  }

  // --- cache line solving (pbnsolve-style) ---
  // Per garis: Map pola-known -> hasil. Kunci latin1 dari known (nilai 0/1/2
  // jadi 1 char; jauh lebih cepat daripada runs.join + toString()).
  _analyzeCached(isRow, idx, known) {
    const map = isRow ? this.rowCache[idx] : this.colCache[idx];
    const key = Buffer.from(known).toString('latin1');
    const hit = map.get(key);
    if (hit) { this.stats.cacheHits++; return hit; }
    this.stats.lineSolves++;
    const runs = isRow ? this.rowRuns[idx] : this.colRuns[idx];
    const res = analyzeLine(known, runs);
    // simpan salinan forced (pemanggil tidak boleh mengubah cache)
    const stored = { contradiction: res.contradiction, placements: res.placements, forced: res.forced.slice(), blackFrac: res.blackFrac };
    if (this.cacheSize < 200000) { map.set(key, stored); this.cacheSize++; }
    return stored;
  }

  // --- propagasi pada grid yang diberikan (mutasi grid) ---
  // Mengembalikan { status: 'ok'|'contradiction'|'timeout', changed, solved }
  // seedRows/seedCols: baris/kolom awal yang antre. Bila tidak diberikan,
  // SEMUA baris+kolom (propagasi awal). Bila grid sudah di fixpoint dan hanya
  // satu sel berubah, cukup seed baris+kolom sel itu — fixpoint akhirnya SAMA
  // (propagasi konfluen) tapi jauh lebih murah, terutama di grid besar
  // (gaya LiorSinai solve_fast_ dengan rows_to_edit/columns_to_edit).
  propagateInto(grid, seedRows = null, seedCols = null, maxSweeps = Infinity) {
    this.stats.propagations++;
    const { H, W } = this;
    let changedTotal = 0;
    const rowsQ = new Set(seedRows ?? [...Array(H).keys()]);
    const colsQ = new Set(seedCols ?? [...Array(W).keys()]);
    // Proses bergantian: semua kolom antre -> semua baris antre -> dst.
    // maxSweeps membatasi iterasi (untuk probing pemeringkatan: cukup beberapa
    // sweep untuk memperkirakan progres; tetap SOUND — kontradiksi/selesai yang
    // ditemukan adalah benar, hanya mungkin melewatkan sebagian sel terpaksa).
    let guard = 0;
    while (rowsQ.size > 0 || colsQ.size > 0) {
      if (++guard > maxSweeps) return { status: 'partial', changed: changedTotal, solved: false };
      if (guard > 10000) return { status: 'timeout', changed: changedTotal, solved: false };
      if (this.outOfTime()) return { status: 'timeout', changed: changedTotal, solved: false };
      // kolom dulu
      for (const j of colsQ) {
        for (let i = 0; i < H; i++) this._colBuf[i] = grid[i * W + j];
        const res = this._analyzeCached(false, j, this._colBuf);
        if (res.contradiction) return { status: 'contradiction', changed: changedTotal, solved: false };
        for (let i = 0; i < H; i++) {
          const f = res.forced[i];
          if (f !== 0 && grid[i * W + j] !== f) {
            grid[i * W + j] = f;
            changedTotal++;
            rowsQ.add(i);
          }
        }
      }
      colsQ.clear();
      for (const i of rowsQ) {
        const row = grid.subarray(i * W, (i + 1) * W);
        const res = this._analyzeCached(true, i, row);
        if (res.contradiction) return { status: 'contradiction', changed: changedTotal, solved: false };
        for (let j = 0; j < W; j++) {
          const f = res.forced[j];
          if (f !== 0 && grid[i * W + j] !== f) {
            grid[i * W + j] = f;
            changedTotal++;
            colsQ.add(j);
          }
        }
      }
      rowsQ.clear();
    }
    let solved = true;
    for (let k = 0; k < H * W; k++) { if (grid[k] === 0) { solved = false; break; } }
    return { status: 'ok', changed: changedTotal, solved };
  }

  _unknownCount(grid) {
    let n = 0;
    for (let k = 0; k < grid.length; k++) if (grid[k] === 0) n++;
    return n;
  }

  // --- Fully Probing (LalaFrogKK) ---
  // Mengembalikan 'solved' | 'progress' (ada sel terpaksa baru) | 'stalled'.
  // Juga mengisi this.bestGuess = { i, j, value, progress } untuk backtracking.
  fullyProbe() {
    const { H, W } = this;
    this.bestGuess = null;
    // Kumpulkan sel belum diketahui, diperingkat: sel dengan tetangga yang sudah
    // terpecahkan lebih dulu (gaya LiorSinai rank_solved_neighbours), lalu sel
    // di baris dengan penempatan paling sedikit.
    const cands = [];
    for (let i = 0; i < H; i++) {
      for (let j = 0; j < W; j++) {
        if (this.grid[i * W + j] !== 0) continue;
        let nb = 0;
        if (i > 0 && this.grid[(i - 1) * W + j] !== 0) nb++;
        if (i + 1 < H && this.grid[(i + 1) * W + j] !== 0) nb++;
        if (j > 0 && this.grid[i * W + j - 1] !== 0) nb++;
        if (j + 1 < W && this.grid[i * W + j + 1] !== 0) nb++;
        cands.push({ i, j, nb });
      }
    }
    cands.sort((a, b) => b.nb - a.nb);
    // Batas probing per ronde = jumlah kandidat (maxProbe), BUKAN jam dinding
    // (deterministik: cut-off hanya dari workUsed / jumlah kandidat).
    let bestProgress = -1;
    const limit = Math.min(cands.length, this.maxProbe);
    for (let c = 0; c < limit; c++) {
      if (this.outOfTime()) break;
      const { i, j } = cands[c];
      if (this.grid[i * W + j] !== 0) continue; // sudah terisi oleh progres sebelumnya
      this.stats.probes++;
      for (const v of [1, 2]) {
        const trial = this.grid.slice();
        trial[i * W + j] = v;
        const r = this.propagateInto(trial, [i], [j]);
        if (r.status === 'contradiction') {
          // nilai v mustahil -> nilai lawan TERPAKSA
          const forcedVal = v === 1 ? 2 : 1;
          this.grid[i * W + j] = forcedVal;
          this.stats.probeForced++;
          const r2 = this.propagateInto(this.grid);
          if (r2.status === 'contradiction') return 'contradiction';
          if (r2.solved) return 'solved';
          return 'progress';
        }
        if (r.status === 'ok' && r.solved) {
          this.grid.set(trial);
          return 'solved';
        }
        if (r.status === 'ok') {
          const prog = this.H * this.W - this._unknownCount(trial);
          if (prog > bestProgress) {
            bestProgress = prog;
            this.bestGuess = { i, j, value: v, progress: prog };
          }
        }
      }
    }
    return 'stalled';
  }

  // --- Backtracking: pilih baris paling terkekang, cabang pada penempatannya ---
  // Strategi: rekursi LANGSUNG per penempatan (tanpa pra-propagasi semua anak),
  // penempatan diurutkan by kesepakatan dengan blackFrac garis bersilangan.
  _pickBranchLine(grid) {
    const { H, W } = this;
    let best = null; // { isRow, idx, placements, blackFrac }
    for (let i = 0; i < H; i++) {
      const row = grid.subarray(i * W, (i + 1) * W);
      let unk = 0;
      for (let j = 0; j < W; j++) if (row[j] === 0) unk++;
      if (unk === 0) continue;
      const res = this._analyzeCached(true, i, row);
      if (res.contradiction) return { contradiction: true };
      if (!best || res.placements < best.placements) {
        best = { isRow: true, idx: i, placements: res.placements, blackFrac: res.blackFrac };
        if (res.placements <= 2) return best; // tidak bisa lebih baik; hemat scan kolom
      }
    }
    for (let j = 0; j < W; j++) {
      for (let i = 0; i < H; i++) this._colBuf[i] = grid[i * W + j];
      let unk = 0;
      for (let i = 0; i < H; i++) if (this._colBuf[i] === 0) unk++;
      if (unk === 0) continue;
      const res = this._analyzeCached(false, j, this._colBuf);
      if (res.contradiction) return { contradiction: true };
      if (!best || res.placements < best.placements) {
        best = { isRow: false, idx: j, placements: res.placements, blackFrac: res.blackFrac };
        if (res.placements <= 2) break;
      }
    }
    return best;
  }

  // blackFrac garis bersilangan untuk satu cabang, dihitung SEKALI per node:
  // crossFrac[k] = fraksi hitam sel (branch, k) menurut garis bersilangannya.
  _crossFrac(grid, branch) {
    const { H, W } = this;
    if (branch.isRow) {
      const i = branch.idx;
      const out = new Float64Array(W);
      for (let j = 0; j < W; j++) {
        for (let r = 0; r < H; r++) this._colBuf[r] = grid[r * W + j];
        out[j] = this._analyzeCached(false, j, this._colBuf).blackFrac[i];
      }
      return out;
    }
    const j = branch.idx;
    const out = new Float64Array(H);
    for (let i = 0; i < H; i++) {
      const row = grid.subarray(i * W, (i + 1) * W);
      out[i] = this._analyzeCached(true, i, row).blackFrac[j];
    }
    return out;
  }

  // Skor penempatan: kesepakatan dengan blackFrac garis bersilangan.
  // Penempatan yang sel hitamnya cocok dengan garis bersilangan yang "ingin"
  // hitam (blackFrac tinggi) didahulukan.
  _scorePlacement(grid, branch, placement, crossFrac) {
    const { H, W } = this;
    let score = 0;
    if (branch.isRow) {
      const i = branch.idx;
      for (let j = 0; j < W; j++) {
        if (grid[i * W + j] !== 0) continue; // sel sudah tetap, bukan pilihan
        const f = crossFrac[j];
        score += placement[j] === 1 ? f : (1 - f);
      }
    } else {
      const j = branch.idx;
      for (let i = 0; i < H; i++) {
        if (grid[i * W + j] !== 0) continue;
        const f = crossFrac[i];
        score += placement[i] === 1 ? f : (1 - f);
      }
    }
    return score;
  }

  // Probe-guided branching (gaya LiorSinai probe()): coba kandidat sel dengan
  // kedua nilai + propagasi. Satu nilai kontradiksi -> nilai lawan TERPAKSA.
  // Bila tidak ada yang terpaksa, kembalikan tebakan terbaik (progres terbesar)
  // untuk dicabangkan. Tidak memutasi grid yang diberikan.
  probeBranch(grid, maxCands = 40) {
    const { H, W } = this;
    const cands = [];
    for (let i = 0; i < H; i++) {
      for (let j = 0; j < W; j++) {
        if (grid[i * W + j] !== 0) continue;
        // Peringkat gaya LiorSinai rank_solved_neighbours: tetangga yang sudah
        // terpecahkan + bonus tepi (tepi dihitung sebagai "terpecahkan").
        // Frontier tumbuh dari sudut/tepi ke dalam — tebakan di dekat sel yang
        // sudah terpecahkan jauh lebih informatif daripada sel acak.
        let nb = 0;
        if (i > 0 && grid[(i - 1) * W + j] !== 0) nb++;
        if (i + 1 < H && grid[(i + 1) * W + j] !== 0) nb++;
        if (j > 0 && grid[i * W + j - 1] !== 0) nb++;
        if (j + 1 < W && grid[i * W + j + 1] !== 0) nb++;
        if (i === 0 || i === H - 1) nb++;
        if (j === 0 || j === W - 1) nb++;
        cands.push({ i, j, nb });
      }
    }
    if (cands.length === 0) return {};
    // Hanya sel rank>=2 (berbatasan dengan daerah terpecahkan/tepi); bila tidak
    // ada, ambil peringkat tertinggi apa adanya.
    let pool = cands.filter((c) => c.nb >= 2);
    if (pool.length === 0) pool = cands;
    pool.sort((a, b) => b.nb - a.nb);
    const candsSorted = pool;
    const scored = [];
    const total = H * W;
    const limit = Math.min(candsSorted.length, maxCands);
    for (let c = 0; c < limit; c++) {
      if (this.outOfTime()) break;
      const { i, j } = candsSorted[c];
      if (grid[i * W + j] !== 0) continue;
      // Two-value probing (gaya LiorSinai): coba kedua nilai; satu nilai
      // kontradiksi -> lawan TERPAKSA; progres terbaik dari kedua nilai.
      for (const v of [1, 2]) {
        this.stats.probes++;
        const trial = grid.slice();
        trial[i * W + j] = v;
        // Propagasi penuh (peringkat akurat penting; probing terbatas terbukti
        // memperburuk puzzle besar).
        const r = this.propagateInto(trial, [i], [j]);
        if (r.status === 'contradiction') {
          return { forced: { i, j, value: v === 1 ? 2 : 1 } };
        }
        if (r.solved) return { solvedGrid: trial };
        if (r.status === 'ok' || r.status === 'partial') {
          scored.push({ i, j, value: v, progress: total - this._unknownCount(trial) });
        }
      }
    }
    scored.sort((a, b) => b.progress - a.progress);
    return scored.length ? { guesses: scored.slice(0, 3) } : {};
  }

  search(grid, depth = 0) {
    this.stats.nodes++;
    if (depth > (this.stats.maxDepth || 0)) this.stats.maxDepth = depth;
    if (this.stats.nodes > this.nodeCap) return { status: 'restart' };
    if (this.outOfTime()) return { status: 'timeout' };
    if (this._unknownCount(grid) === 0) return { status: 'solved', grid };
    const branch = this._pickBranchLine(grid);
    if (!branch) return { status: 'solved', grid }; // tidak ada sel unknown
    if (branch.contradiction) return { status: 'dead' };
    const { H, W } = this;
    // 1) Cabang probe-guided (utama): sel terbaik menurut probing.
    // 40 kandidat (kualitas tebakan lebih penting daripada biaya per node;
    // pengurangan ke 12 pada grid besar terbukti memperburuk).
    // 'place': lewati probing — langsung cabang penempatan (murah per node).
    // 'auto': cabang penempatan bila garis paling terkekang punya sedikit
    // penempatan (satu penempatan menetapkan ~satu garis penuh, jauh lebih
    // murah daripada 80 propagasi probing per node); probing hanya bila
    // semua garis punya BANYAK penempatan.
    const useProbe = this.branchMode === 'probe' ||
      (this.branchMode === 'auto' && branch.placements > this.placeThreshold);
    if (useProbe) {
    const pb = this.probeBranch(grid, 40);
    if (pb.solvedGrid) return { status: 'solved', grid: pb.solvedGrid };
    if (pb.forced) {
      const child = grid.slice();
      child[pb.forced.i * W + pb.forced.j] = pb.forced.value;
      const r = this.propagateInto(child, [pb.forced.i], [pb.forced.j]);
      if (r.status === 'contradiction') return { status: 'dead' };
      if (r.solved) return { status: 'solved', grid: child };
      return this.search(child, depth + 1);
    }
    if (pb.guesses && pb.guesses.length) {
      // Normal: tebakan terbaik. Restart: acak di antara 3 teratas supaya
      // restart menjelajah jalur berbeda (probing deterministik bila tidak).
      const g = this.restartSeed
        ? pb.guesses[Math.floor(this._rand() * pb.guesses.length)]
        : pb.guesses[0];
      const { i, j, value } = g;
      for (const v of [value, 3 - value]) {
        if (this.outOfTime()) return { status: 'timeout' };
        if (this.stats.nodes > this.nodeCap) return { status: 'restart' };
        const child = grid.slice();
        child[i * W + j] = v;
        const r = this.propagateInto(child, [i], [j]);
        if (r.status === 'contradiction') continue;
        if (r.solved) return { status: 'solved', grid: child };
        const res = this.search(child, depth + 1);
        if (res.status === 'solved') return res;
        if (res.status === 'timeout' || res.status === 'restart') return res;
      }
      return { status: 'dead' };
    }
    } // end if (useProbe)
    // 2) Fallback: cabang penempatan baris (bila probing tidak memberi info).
    const known = branch.isRow
      ? grid.subarray(branch.idx * W, (branch.idx + 1) * W)
      : (() => { for (let i = 0; i < H; i++) this._colBuf[i] = grid[i * W + branch.idx]; return this._colBuf.slice(); })();
    const runs = branch.isRow ? this.rowRuns[branch.idx] : this.colRuns[branch.idx];
    const crossFrac = this._crossFrac(grid, branch);
    // Daftar penempatan cabang: enumerasi eksak bila sedikit, sampling
    // berkualitas (dipandu blackFrac silang, selalu valid via DP) bila
    // terlalu banyak (puzzle acak: penempatan ~1e10 per baris).
    let placements;
    if (branch.placements <= this.maxBranchPlacements) {
      placements = enumerateLine(known, runs, this.maxBranchPlacements);
    } else {
      const seen = new Set();
      placements = [];
      for (let t = 0; t < this.sampleTries && placements.length < this.sampleKeep; t++) {
        const p = samplePlacement(known, runs, crossFrac, () => this._rand(), 0.08);
        if (!p) break;
        const key = p.join(',');
        if (seen.has(key)) continue;
        seen.add(key);
        placements.push(p);
      }
      if (placements.length === 0) return { status: 'dead' };
    }
    // Urutkan penempatan by kesepakatan dengan garis bersilangan; bila restart,
    // acak sedikit urutannya supaya restart menjelajah jalur berbeda.
    const scored = placements.map((p) => ({ p, s: this._scorePlacement(grid, branch, p, crossFrac) }));
    scored.sort((a, b) => b.s - a.s);
    if (this.restartSeed) {
      const top = scored.slice(0, 8);
      for (let k = top.length - 1; k > 0; k--) {
        const m = Math.floor(this._rand() * (k + 1));
        [top[k], top[m]] = [top[m], top[k]];
      }
      placements = top.map((x) => x.p).concat(scored.slice(8).map((x) => x.p));
    } else {
      placements = scored.map((x) => x.p);
    }
    // Coba satu per satu dengan propagasi + rekursi langsung.
    for (const p of placements) {
      if (this.outOfTime()) return { status: 'timeout' };
      if (this.stats.nodes > this.nodeCap) return { status: 'restart' };
      const child = grid.slice();
      // Seed inkremental: hanya garis bersilangan yang selnya berubah oleh
      // penempatan ini (baris/kolom yang ditempatkan sudah konsisten sendiri).
      let seedR = [], seedC = [];
      if (branch.isRow) {
        for (let j = 0; j < W; j++) {
          if (grid[branch.idx * W + j] === 0 && p[j] !== 0) seedC.push(j);
          child[branch.idx * W + j] = p[j];
        }
      } else {
        for (let i = 0; i < H; i++) {
          if (grid[i * W + branch.idx] === 0 && p[i] !== 0) seedR.push(i);
          child[i * W + branch.idx] = p[i];
        }
      }
      const r = this.propagateInto(child, seedR, seedC);
      if (r.status === 'contradiction') continue;
      if (r.solved) return { status: 'solved', grid: child };
      const res = this.search(child, depth + 1);
      if (res.status === 'solved') return res;
      if (res.status === 'timeout' || res.status === 'restart') return res;
    }
    return { status: 'dead' };
  }

  // Isi sel yang tersisa by majority-vote dari blackFrac barisnya.
  bestEffortFill(grid) {
    const { H, W } = this;
    const out = grid.slice();
    for (let i = 0; i < H; i++) {
      const row = out.subarray(i * W, (i + 1) * W);
      let hasUnk = false;
      for (let j = 0; j < W; j++) if (row[j] === 0) { hasUnk = true; break; }
      if (!hasUnk) continue;
      const res = this._analyzeCached(true, i, row);
      for (let j = 0; j < W; j++) {
        if (out[i * W + j] === 0) out[i * W + j] = res.blackFrac[j] >= 0.5 ? 1 : 2;
      }
    }
    return out;
  }

  // Alur penuh satu puzzle. Mengembalikan { grid, solved, timedOut, stats }.
  solve() {
    const t0 = Date.now();
    let r = this.propagateInto(this.grid);
    if (r.status === 'contradiction') return { grid: this.grid, solved: false, timedOut: false, ms: Date.now() - t0, stats: this.stats, error: 'contradiction at start' };
    if (r.solved) return { grid: this.grid, solved: true, timedOut: false, ms: Date.now() - t0, stats: this.stats };
    // Fully Probing sampai mentok
    for (;;) {
      if (this.outOfTime()) break;
      const fp = this.fullyProbe();
      if (fp === 'solved') return { grid: this.grid, solved: true, timedOut: false, ms: Date.now() - t0, stats: this.stats };
      if (fp === 'contradiction') return { grid: this.grid, solved: false, timedOut: false, ms: Date.now() - t0, stats: this.stats, error: 'contradiction in probing' };
      if (fp === 'stalled') break;
      // 'progress': propagasi sudah jalan di dalam fullyProbe; lanjut FP lagi
    }
    // Backtracking dengan restart: bila node melebihi cap tanpa solusi,
    // ulangi search dari grid hasil propagasi + FP dengan urutan penempatan
    // yang diacak (puzzle acak punya BANYAK solusi; restart menjelajah jalur baru).
    let restarts = 0;
    for (;;) {
      this.stats.nodes = 0;
      this.restartSeed = restarts;
      this._randState = 987654321 + restarts * 1000003;
      const res = this.search(this.grid, 0);
      if (res.status === 'solved') return { grid: res.grid, solved: true, timedOut: false, ms: Date.now() - t0, stats: this.stats, restarts };
      if (res.status === 'timeout') break;
      if (res.status === 'restart') {
        restarts++;
        if (this.outOfTime()) break;
        // grid hasil propagasi + FP tetap dipakai sebagai titik awal
        continue;
      }
      break; // 'dead' = tidak ada solusi di bawah grid ini (seharusnya tak terjadi)
    }
    // Timeout / gagal: isi sisa dengan best-effort
    const filled = this.bestEffortFill(this.grid);
    return { grid: filled, solved: false, timedOut: this.timedOut, ms: Date.now() - t0, stats: this.stats, restarts };
  }
}
