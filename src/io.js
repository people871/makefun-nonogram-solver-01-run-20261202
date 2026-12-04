// NEON NONOGRAM SOLVER — io.js
// Parse puzzle.txt dan tulis grid jawaban.
// Format puzzle.txt (dari brief; bentuk persis dikonfirmasi dari kit saat bounty
// buka 19:00 WIB): baris pertama lebar + tinggi, lalu panjang blok tiap baris
// (atas ke bawah), lalu tiap kolom (kiri ke kanan). Baris clue kosong = run kosong.
// Parser ini toleran: menerima "W H" atau "H W" (diputuskan dari jumlah baris
// clue yang mengikuti), clue dipisah spasi/koma, baris kosong = [].
// Grid jawaban ditulis '#' (hitam) dan '.' (putih), satu baris per baris file.

export function parsePuzzleText(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  // Header = baris tak-kosong pertama. Setelah header, ambil TEPAT H+W baris
  // clue BERDASARKAN POSISI (baris kosong = clue kosong); jangan buang baris
  // kosong di akhir — itu bisa jadi clue kosong yang sah. Baris yang hilang
  // karena file berakhir dianggap clue kosong.
  let hi = 0;
  while (hi < lines.length && lines[hi] === '') hi++;
  if (hi >= lines.length) throw new Error('puzzle kosong');
  const head = lines[hi].split(/[\s,]+/).map(Number);
  if (head.length < 2 || head.some((x) => !Number.isFinite(x) || x <= 0)) {
    throw new Error(`header puzzle tidak valid: "${lines[hi]}"`);
  }
  const [a, b] = head;
  const rest = lines.slice(hi + 1, hi + 1 + a + b);
  while (rest.length < a + b) rest.push('');
  const parseClue = (s) => {
    if (s === '' || s === '0' || s === '-') return [];
    return s.split(/[\s,]+/).filter((x) => x !== '').map(Number);
  };
  const tryDims = (W, H) => {
    const rows = rest.slice(0, H).map(parseClue);
    const cols = rest.slice(H, H + W).map(parseClue);
    return { W, H, rows, cols };
  };
  // Clue harus muat: jumlah run + pemisah minimum <= panjang garis.
  const fits = (p) => {
    const need = (runs) => runs.reduce((s, x) => s + x, 0) + Math.max(0, runs.length - 1);
    return p.rows.every((r) => need(r) <= p.W) && p.cols.every((c) => need(c) <= p.H);
  };
  // Utamakan (W=a, H=b) sesuai brief ("width and height"); bila clue tidak
  // muat, coba (W=b, H=a).
  const p1 = tryDims(a, b);
  if (fits(p1)) return p1;
  const p2 = tryDims(b, a);
  if (fits(p2)) return p2;
  return p1;
}

export function parsePuzzleJSON(obj) {
  return { W: obj.w, H: obj.h, rows: obj.rows, cols: obj.cols };
}

export function gridToText(grid, W, H) {
  const out = [];
  for (let i = 0; i < H; i++) {
    let s = '';
    for (let j = 0; j < W; j++) s += grid[i * W + j] === 1 ? '#' : '.';
    out.push(s);
  }
  return out.join('\n') + '\n';
}

// Skor proxy per puzzle: 1000 jika grid memenuhi semua clue, selain itu
// 1000 * (baris+kolom yang cocok) / (H+W). (Mekanisme checker persis belum
// diketahui — ini hanya untuk benchmark lokal.)
export function proxyScore(grid, rows, cols) {
  const H = rows.length, W = cols.length;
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
  let ok = 0;
  for (let i = 0; i < H; i++) {
    const row = Array.from(grid.slice(i * W, (i + 1) * W));
    if (eq(runsOf(row), rows[i])) ok++;
  }
  for (let j = 0; j < W; j++) {
    const col = [];
    for (let i = 0; i < H; i++) col.push(grid[i * W + j]);
    if (eq(runsOf(col), cols[j])) ok++;
  }
  return Math.round((1000 * ok) / (H + W));
}
