// NEON NONOGRAM SOLVER — line.js
// Propagator baris EKSAK via DP state-DAG (forward/backward reachability).
// Metode dipelajari dari: LalaFrogKK / Wu et al. 2013 (fast DP line solving),
// Batenburg & Kosters (line solving DP kuadratik), LiorSinai NonogramSolver
// (overlap kiri-kanan + NFA). Implementasi ini ditulis sendiri dari nol:
// automaton deterministik GAP/RUN/SEP, tanpa enumerasi penempatan.
//
// Sel: 0 = belum diketahui, 1 = hitam, 2 = putih.
// Baris: known (Uint8Array panjang n), runs (array bilangan bulat positif).
// Hasil: sel yang TERPAKSA (nilainya sama di SEMUA penempatan valid), jumlah
// penempatan (dibatasi), dan fraksi penempatan di mana tiap sel hitam
// (untuk majority-vote saat fallback).

const COUNT_CAP = 1e12; // batas hitungan penempatan (hindari overflow float)

// --- ID state ---
// GAP(j): di antara run, run berikutnya j. j = 0..k  (GAP(k) = semua run sudah ditempatkan)
// RUN(j, rem): di dalam run j, sisa rem sel hitam (rem = 1..r[j])
// SEP(j): run j-1 baru selesai, sel berikutnya WAJIB putih (atau akhir baris). j = 0..k
// jOf/remOf: pemetaan state -> (j, rem) yang dihitung sekali (trans() jadi O(1),
// tanpa linear scan runOff di tiap transisi RUN).
function buildStateMap(runs) {
  const k = runs.length;
  let sumR = 0;
  const runOff = new Array(k);
  for (let j = 0; j < k; j++) { runOff[j] = sumR; sumR += runs[j]; }
  const S = (k + 1) + sumR + (k + 1);
  const gapId = (j) => j;
  const runId = (j, rem) => (k + 1) + runOff[j] + (rem - 1);
  const sepId = (j) => (k + 1) + sumR + j;
  const jOf = new Int16Array(S);
  const remOf = new Int16Array(S);
  for (let s = 0; s < S; s++) {
    if (s <= k) { jOf[s] = s; remOf[s] = 0; }
    else if (s < (k + 1) + sumR) {
      const base = s - (k + 1);
      let j = 0;
      while (j + 1 < k && runOff[j + 1] <= base) j++;
      jOf[s] = j;
      remOf[s] = base - runOff[j] + 1;
    } else { jOf[s] = s - (k + 1) - sumR; remOf[s] = 0; }
  }
  return { k, sumR, S, gapId, runId, sepId, runOff, jOf, remOf };
}

// --- Optimasi hot path (profil 2026-12-02: lineDP 40%, _lineKey 24%) ---
// - State map di-memoize per array runs (identitas objek; runs tidak berubah).
// - Buffer DP fwdC/bwdC dipakai ulang (single-threaded, tanpa reentransi:
//   pemanggil memakai hasil sebelum ada panggilan lineDP bersarang).
// - trans() menghitung ID state secara inline (tanpa closure gapId/runId/sepId).
let _fwd = new Float64Array(0);
let _bwd = new Float64Array(0);
const _stCache = new WeakMap();
function getStateMap(runs) {
  let st = _stCache.get(runs);
  if (!st) { st = buildStateMap(runs); _stCache.set(runs, st); }
  return st;
}

// Transisi deterministik: state s + nilai v (1 hitam / 2 putih) -> state berikut atau -1.
// ID state: GAP(j) = j (0..k); RUN(j,rem) = (k+1)+runOff[j]+(rem-1); SEP(j) = (k+1)+sumR+j.
function trans(st, s, v, runs) {
  const { k, sumR, runOff } = st;
  const runBase = k + 1, sepBase = k + 1 + sumR;
  if (s <= k) { // GAP(j), j = s
    const j = s;
    if (v === 2) return j;
    if (v === 1 && j < k) {
      return runs[j] === 1 ? sepBase + j + 1 : runBase + runOff[j] + (runs[j] - 2);
    }
    return -1;
  }
  if (s < runBase + sumR) { // RUN(j, rem)
    if (v !== 1) return -1;
    const j = st.jOf[s];
    const rem = st.remOf[s];
    return rem === 1 ? sepBase + j + 1 : runBase + runOff[j] + (rem - 2);
  }
  // SEP(j), j = s - sepBase
  const j = s - sepBase;
  if (v === 2) return j;
  return -1;
}

// DP inti: fwdC/bwdC = jumlah path (dibatasi COUNT_CAP) dari awal / ke akhir.
// Buffer dipakai ulang (lihat atas); pemanggil harus memakai hasil sebelum
// lineDP dipanggil lagi.
function lineDP(known, runs) {
  const n = known.length;
  const st = getStateMap(runs);
  const { k, S } = st;
  const gap0 = 0, gapK = k, sepK = (k + 1) + st.sumR + k;
  const W = S; // stride
  const need = (n + 1) * W;
  if (_fwd.length < need) {
    _fwd = new Float64Array(need * 2);
    _bwd = new Float64Array(need * 2);
  }
  const fwdC = _fwd.subarray(0, need);
  const bwdC = _bwd.subarray(0, need);
  fwdC.fill(0);
  bwdC.fill(0);
  fwdC[gap0] = 1;
  // forward
  for (let i = 0; i < n; i++) {
    const kn = known[i];
    const row = i * W, nxt = (i + 1) * W;
    for (let s = 0; s < S; s++) {
      const c = fwdC[row + s];
      if (c === 0) continue;
      if (kn !== 2) { // hitam diizinkan
        const s2 = trans(st, s, 1, runs);
        if (s2 >= 0) fwdC[nxt + s2] = Math.min(COUNT_CAP, fwdC[nxt + s2] + c);
      }
      if (kn !== 1) { // putih diizinkan
        const s2 = trans(st, s, 2, runs);
        if (s2 >= 0) fwdC[nxt + s2] = Math.min(COUNT_CAP, fwdC[nxt + s2] + c);
      }
    }
  }
  // backward: accept states di i=n adalah GAP(k) dan SEP(k)
  bwdC[n * W + gapK] = 1;
  bwdC[n * W + sepK] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const kn = known[i];
    const row = i * W, nxt = (i + 1) * W;
    for (let s = 0; s < S; s++) {
      let tot = 0;
      if (kn !== 2) {
        const s2 = trans(st, s, 1, runs);
        if (s2 >= 0) tot += bwdC[nxt + s2];
      }
      if (kn !== 1) {
        const s2 = trans(st, s, 2, runs);
        if (s2 >= 0) tot += bwdC[nxt + s2];
      }
      bwdC[row + s] = Math.min(COUNT_CAP, tot);
    }
  }
  return { n, st, fwdC, bwdC, W };
}

// Analisis satu baris: sel terpaksa + jumlah penempatan + fraksi hitam per sel.
export function analyzeLine(known, runs) {
  const n = known.length;
  const { st, fwdC, bwdC, W } = lineDP(known, runs);
  const { k, S, gapId, sepId } = st;
  const total = Math.min(COUNT_CAP, fwdC[n * W + gapId(k)] + fwdC[n * W + sepId(k)]);
  const forced = new Uint8Array(n);
  const blackFrac = new Float64Array(n);
  if (total === 0) return { contradiction: true, forced, placements: 0, blackFrac };
  for (let i = 0; i < n; i++) {
    const kn = known[i];
    const row = i * W, nxt = (i + 1) * W;
    let blackPos = false, whitePos = false;
    let blackVotes = 0, whiteVotes = 0;
    for (let s = 0; s < S; s++) {
      const c = fwdC[row + s];
      if (c === 0) continue;
      if (kn !== 2) {
        const s2 = trans(st, s, 1, runs);
        if (s2 >= 0 && bwdC[nxt + s2] > 0) {
          blackPos = true;
          blackVotes += c * bwdC[nxt + s2];
        }
      }
      if (kn !== 1) {
        const s2 = trans(st, s, 2, runs);
        if (s2 >= 0 && bwdC[nxt + s2] > 0) {
          whitePos = true;
          whiteVotes += c * bwdC[nxt + s2];
        }
      }
    }
    if (!blackPos && !whitePos) return { contradiction: true, forced, placements: 0, blackFrac };
    if (blackPos && !whitePos) forced[i] = 1;
    else if (whitePos && !blackPos) forced[i] = 2;
    else forced[i] = 0;
    const tot = blackVotes + whiteVotes;
    blackFrac[i] = tot > 0 ? blackVotes / tot : 0.5;
  }
  return { contradiction: false, forced, placements: total, blackFrac };
}

// Analisis satu baris HANYA untuk posisi pos: sel terpaksa + fraksi hitam di
// pos itu saja (tanpa loop semua sel — untuk lookahead murah).
// Mengembalikan { contradiction, forced (0/1/2), blackFrac, placements }.
export function analyzeLineCell(known, runs, pos) {
  const n = known.length;
  const { st, fwdC, bwdC, W } = lineDP(known, runs);
  const { k, S } = st;
  const total = Math.min(COUNT_CAP, fwdC[n * W + k] + fwdC[n * W + (k + 1) + st.sumR + k]);
  if (total === 0) return { contradiction: true, forced: 0, blackFrac: 0.5, placements: 0 };
  const kn = known[pos];
  const row = pos * W, nxt = (pos + 1) * W;
  let blackPos = false, whitePos = false;
  let blackVotes = 0, whiteVotes = 0;
  for (let s = 0; s < S; s++) {
    const c = fwdC[row + s];
    if (c === 0) continue;
    if (kn !== 2) {
      const s2 = trans(st, s, 1, runs);
      if (s2 >= 0 && bwdC[nxt + s2] > 0) {
        blackPos = true;
        blackVotes += c * bwdC[nxt + s2];
      }
    }
    if (kn !== 1) {
      const s2 = trans(st, s, 2, runs);
      if (s2 >= 0 && bwdC[nxt + s2] > 0) {
        whitePos = true;
        whiteVotes += c * bwdC[nxt + s2];
      }
    }
  }
  if (!blackPos && !whitePos) return { contradiction: true, forced: 0, blackFrac: 0.5, placements: 0 };
  const forced = blackPos && !whitePos ? 1 : whitePos && !blackPos ? 2 : 0;
  const tot = blackVotes + whiteVotes;
  return { contradiction: false, forced, blackFrac: tot > 0 ? blackVotes / tot : 0.5, placements: total };
}

// Enumerasi penempatan satu baris (DFS mengikuti state yang dapat mencapai akhir).
// Mengembalikan array Uint8Array (nilai 1/2), maksimal `cap` penempatan.
export function enumerateLine(known, runs, cap = 4096) {
  const n = known.length;
  const { st, fwdC, bwdC, W } = lineDP(known, runs);
  const { gapId } = st;
  const out = [];
  if (fwdC[n * W + gapId(st.k)] + fwdC[n * W + st.sepId(st.k)] === 0) return out;
  const assign = new Uint8Array(n);
  // DFS iteratif dengan stack eksplisit: [i, state, nextValueToTry]
  const stack = [{ i: 0, s: gapId(0), tried: 0 }];
  while (stack.length > 0 && out.length < cap) {
    const top = stack[stack.length - 1];
    const { i, s } = top;
    if (i === n) {
      out.push(assign.slice());
      stack.pop();
      continue;
    }
    const kn = known[i];
    // coba nilai berikutnya: tried = 1 hitam, 2 putih, 3 selesai
    let advanced = false;
    for (let v = top.tried === 0 ? 1 : top.tried; v <= 2; v++) {
      top.tried = v + 1;
      if (v === 1 && kn === 2) continue;
      if (v === 2 && kn === 1) continue;
      const s2 = trans(st, s, v, runs);
      if (s2 < 0) continue;
      if (fwdC[i * W + s] === 0 || bwdC[(i + 1) * W + s2] === 0) continue;
      assign[i] = v;
      stack.push({ i: i + 1, s: s2, tried: 0 });
      advanced = true;
      break;
    }
    if (!advanced) stack.pop();
  }
  return out;
}

// Sampling SATU penempatan valid yang dipandu bobot (crossFrac):
// di tiap sel, pilih hitam/putih dengan probabilitas ~ crossFrac, TAPI hanya
// di antara nilai yang masih bisa dilengkapi jadi penempatan valid (dicek via
// bwdC dari DP). Selalu menghasilkan penempatan valid (bila ada).
// crossFrac: Float64Array panjang n (fraksi hitam menurut garis bersilangan),
// rand: () => [0,1), epsilon: peluang eksplorasi.
export function samplePlacement(known, runs, crossFrac, rand, epsilon = 0.08) {
  const n = known.length;
  const { st, fwdC, bwdC, W } = lineDP(known, runs);
  const { gapId, sepId } = st;
  if (fwdC[n * W + gapId(st.k)] + fwdC[n * W + sepId(st.k)] === 0) return null;
  const out = new Uint8Array(n);
  let s = gapId(0);
  for (let i = 0; i < n; i++) {
    const kn = known[i];
    const opts = [];
    for (const v of [1, 2]) {
      if (v === 1 && kn === 2) continue;
      if (v === 2 && kn === 1) continue;
      const s2 = trans(st, s, v, runs);
      if (s2 < 0) continue;
      if (bwdC[(i + 1) * W + s2] === 0) continue;
      opts.push([v, s2]);
    }
    if (opts.length === 0) return null; // seharusnya tidak terjadi
    let chosen;
    if (opts.length === 1) {
      chosen = opts[0];
    } else {
      const f = crossFrac ? crossFrac[i] : 0.5;
      const wBlack = f * (1 - epsilon) + epsilon / 2;
      const wWhite = (1 - f) * (1 - epsilon) + epsilon / 2;
      const w0 = opts[0][0] === 1 ? wBlack : wWhite;
      const w1 = opts[1][0] === 1 ? wBlack : wWhite;
      chosen = rand() * (w0 + w1) < w0 ? opts[0] : opts[1];
    }
    out[i] = chosen[0];
    s = chosen[1];
  }
  return out;
}

// Validasi cepat: apakah grid penuh (1/2) memenuhi semua clue?
export function gridValid(grid, rowRuns, colRuns) {
  const H = rowRuns.length, Wd = colRuns.length;
  const runsOf = (arr) => {
    const out = [];
    let cur = 0;
    for (const v of arr) {
      if (v === 1) cur++;
      else if (cur > 0) { out.push(cur); cur = 0; }
    }
    if (cur > 0) out.push(cur);
    return out;
  };
  const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  for (let i = 0; i < H; i++) {
    if (!eq(runsOf(grid[i]), rowRuns[i])) return false;
  }
  for (let j = 0; j < Wd; j++) {
    const col = new Uint8Array(H);
    for (let i = 0; i < H; i++) col[i] = grid[i][j];
    if (!eq(runsOf(col), colRuns[j])) return false;
  }
  return true;
}
