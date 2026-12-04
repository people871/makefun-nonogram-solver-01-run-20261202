// NEON NONOGRAM SOLVER — entry kit (main.ts di root repo).
// Kontrak kit (program/v1, Node 22): baca /input/<id>/puzzle.txt, tulis
// /output/<id>/solution.txt ('#' hitam, '.' putih, satu baris per row).
// DETERMINISTIK: anggaran dipotong dari KERJA (lineSolves + probes), BUKAN
// jam dinding — dua eksekusi menulis byte yang sama. Tidak membaca jam,
// tidak memakai Math.random (RNG solver di-seed tetap per restart).
// Anggaran kerja per puzzle menurut ukuran (total ~228.000 unit ≈ 23 dtk di
// VM ini; dinding 60 dtk memberi margin >2x untuk CPU sandbox yang lambat).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NonogramSolver } from './src/solver.js';
import { parsePuzzleText, gridToText } from './src/io.js';
import { gridValid } from './src/line.js';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Anggaran kerja per puzzle menurut luas (sel): kecil selesai dalam <1.000
// unit; sedang ~20.000–50.000; besar 60–70 GAGAL di semua anggaran yang
// diuji (sampai 120 dtk / >1 jt unit) — anggarannya dikecilkan agar tidak
// membuang waktu, sisa dialihkan ke sedang (puzzle sedang di perbatasan
// kadang lolos dengan anggaran lebih besar).
function workBudgetFor(W, H) {
  const area = W * H;
  if (area <= 900) return 2000;
  if (area <= 2600) return 50000;
  return 30000;
}

const ids = readdirSync(I).sort();
const puzzles = [];
for (const id of ids) {
  const raw = readFileSync(join(I, id, 'puzzle.txt'), 'utf8');
  puzzles.push({ id, ...parsePuzzleText(raw) });
}
// Terkecil dulu: poin cepat diamankan, sisa kerja untuk yang besar.
puzzles.sort((a, b) => (a.W * a.H) - (b.W * b.H));

let solved = 0;
for (const p of puzzles) {
  const solver = new NonogramSolver(p.rows, p.cols, { workBudget: workBudgetFor(p.W, p.H) });
  const res = solver.solve();
  const valid = gridValid(
    Array.from({ length: p.H }, (_, i) => res.grid.slice(i * p.W, (i + 1) * p.W)),
    p.rows, p.cols,
  );
  if (res.solved && valid) solved++;
  mkdirSync(join(O, p.id), { recursive: true });
  writeFileSync(join(O, p.id, 'solution.txt'), gridToText(res.grid, p.W, p.H));
  console.error(`${p.id} ${p.W}x${p.H} solved=${res.solved} valid=${valid} work=${solver.workUsed()} nodes=${res.stats.nodes} probes=${res.stats.probes} restarts=${res.restarts ?? 0}`);
}
console.error(`TOTAL: ${solved}/${puzzles.length} solved, REAL SCORE=${solved * 100000}`);
