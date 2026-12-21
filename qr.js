/* qr.js: a small, self-contained QR code encoder for the printed property
 * sheet (app.js _pQrFill puts the listing's link on the paper).
 *
 * Byte mode (UTF-8), error correction level M, versions 1 to 10 (up to 213
 * bytes), all eight masks scored with the four standard penalty rules
 * (ISO/IEC 18004, section 7.8.3), format information always and version
 * information from version 7.
 *
 * window.QR.svg(text) returns an inline SVG string: black modules on a white
 * square that includes the 4-module quiet zone, drawn as one path of
 * horizontal runs so it prints crisp at any size. data-modules carries the
 * symbol's width in modules (without the quiet zone). Returns '' when the
 * text does not fit version 10-M.
 *
 * app.js loads this file lazily (_pQrLoad: once a listing has opened and the
 * browser is idle), never on page load.
 */
(function () {
  'use strict';

  // Level M, versions 1 to 10: [error correction codewords per block, blocks
  // in group 1, data codewords per group 1 block, blocks in group 2]. Group 2
  // blocks carry one more data codeword than group 1 blocks.
  var EC_M = [null,
    [10, 1, 16, 0], [16, 1, 28, 0], [26, 1, 44, 0], [18, 2, 32, 0], [24, 2, 43, 0],
    [16, 4, 27, 0], [18, 4, 31, 0], [22, 2, 38, 2], [22, 3, 36, 2], [26, 4, 43, 1]];
  // Alignment pattern centre coordinates by version.
  var ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  var FORMAT_M = 0; // error correction level bits: L 01, M 00, Q 11, H 10

  // GF(256) arithmetic, primitive polynomial x^8 + x^4 + x^3 + x^2 + 1.
  var EXP = [], LOG = [];
  (function () {
    var x = 1, i;
    for (i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11D; }
    for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  function mul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }

  function zeros(n) { var a = []; for (var i = 0; i < n; i++) a.push(0); return a; }

  // Reed-Solomon generator of degree n, highest power first: the product of
  // (x + a^i) for i = 0 .. n - 1. Element 0 is the leading 1.
  var GEN = {};
  function generator(n) {
    if (GEN[n]) return GEN[n];
    var g = [1];
    for (var i = 0; i < n; i++) {
      var next = zeros(g.length + 1);
      for (var j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= mul(g[j], EXP[i]); }
      g = next;
    }
    return (GEN[n] = g);
  }
  // The n error correction codewords for one block: data * x^n mod g(x).
  function rsRemainder(data, n) {
    var g = generator(n), rem = zeros(n);
    for (var i = 0; i < data.length; i++) {
      var f = data[i] ^ rem.shift();
      rem.push(0);
      for (var j = 0; j < n; j++) rem[j] ^= mul(g[j + 1], f);
    }
    return rem;
  }

  function utf8(text) {
    if (typeof TextEncoder !== 'undefined') return Array.prototype.slice.call(new TextEncoder().encode(text));
    var s = unescape(encodeURIComponent(text)), out = [];
    for (var i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
    return out;
  }
  function dataCapacity(v) { var e = EC_M[v]; return e[1] * e[2] + e[3] * (e[2] + 1); }
  // Smallest version whose level M data capacity holds the byte-mode segment.
  function pickVersion(len) {
    for (var v = 1; v <= 10; v++) {
      if (4 + (v < 10 ? 8 : 16) + 8 * len <= dataCapacity(v) * 8) return v;
    }
    return 0;
  }

  // Data codewords (mode, count, bytes, terminator, padding), split into
  // blocks, each followed by its error correction, then interleaved.
  function codewords(bytes, v) {
    var e = EC_M[v], cap = dataCapacity(v), bits = [], i, j;
    var put = function (val, n) { for (var k = n - 1; k >= 0; k--) bits.push((val >>> k) & 1); };
    put(4, 4);                              // byte mode
    put(bytes.length, v < 10 ? 8 : 16);     // character count
    for (i = 0; i < bytes.length; i++) put(bytes[i], 8);
    put(0, Math.min(4, cap * 8 - bits.length)); // terminator
    while (bits.length % 8) bits.push(0);
    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    for (var pad = 0xEC; data.length < cap; pad ^= 0xEC ^ 0x11) data.push(pad);

    var blocks = [], ecs = [], at = 0;
    for (i = 0; i < e[1] + e[3]; i++) {
      var len = e[2] + (i < e[1] ? 0 : 1), blk = data.slice(at, at + len);
      at += len;
      blocks.push(blk);
      ecs.push(rsRemainder(blk, e[0]));
    }
    var out = [];
    for (i = 0; i <= e[2]; i++) for (j = 0; j < blocks.length; j++) if (i < blocks[j].length) out.push(blocks[j][i]);
    for (i = 0; i < e[0]; i++) for (j = 0; j < ecs.length; j++) out.push(ecs[j][i]);
    return out;
  }

  // Grid helpers: m[y][x] is the module (true = dark), fn[y][x] marks
  // function modules (finders, timing, alignment, format, version).
  function grid(size, val) {
    var g = [];
    for (var y = 0; y < size; y++) { var row = []; for (var x = 0; x < size; x++) row.push(val); g.push(row); }
    return g;
  }

  function drawFunctionPatterns(q) {
    var size = q.size, v = q.version, x, y, dx, dy, i;
    var set = q.set;
    // Finder patterns with their light separators.
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (c) {
      for (dy = -4; dy <= 4; dy++) for (dx = -4; dx <= 4; dx++) {
        x = c[0] + dx; y = c[1] + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        var d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
    });
    // Timing patterns.
    for (i = 0; i < size; i++) {
      if (!q.fn[6][i]) set(i, 6, i % 2 === 0);
      if (!q.fn[i][6]) set(6, i, i % 2 === 0);
    }
    // Alignment patterns, except the three that would sit on the finders.
    var al = ALIGN[v], last = al.length - 1;
    for (var a = 0; a < al.length; a++) for (var b = 0; b < al.length; b++) {
      if ((a === 0 && b === 0) || (a === 0 && b === last) || (a === last && b === 0)) continue;
      for (dy = -2; dy <= 2; dy++) for (dx = -2; dx <= 2; dx++) {
        set(al[a] + dx, al[b] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
    drawFormat(q, 0); // reserves the format areas (drawn for real after masking)
    // Version information, versions 7 and up: 6 bits plus a BCH(18, 6) code.
    if (v >= 7) {
      var rem = v;
      for (i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
      var bits = (v << 12) | rem;
      for (i = 0; i < 18; i++) {
        var dark = ((bits >>> i) & 1) === 1, p = size - 11 + (i % 3), r = Math.floor(i / 3);
        set(p, r, dark);
        set(r, p, dark);
      }
    }
  }

  // Format information: level and mask, a BCH(15, 5) code, XOR 0x5412. Two
  // copies, plus the module that is always dark.
  function drawFormat(q, mask) {
    var size = q.size, set = q.set, data = (FORMAT_M << 3) | mask, rem = data, i;
    for (i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;
    var bit = function (k) { return ((bits >>> k) & 1) === 1; };
    for (i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  }

  // Codeword bits in the two-column zigzag, right to left, skipping the
  // vertical timing column. Leftover modules stay light (remainder bits).
  function drawCodewords(q, cw) {
    var size = q.size, i = 0, total = cw.length * 8;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      var upward = ((right + 1) & 2) === 0;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j, y = upward ? size - 1 - vert : vert;
          if (!q.fn[y][x] && i < total) {
            q.m[y][x] = ((cw[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
            i++;
          }
        }
      }
    }
  }

  var MASKS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x, y) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { return (x * y) % 2 + (x * y) % 3 === 0; },
    function (x, y) { return ((x * y) % 2 + (x * y) % 3) % 2 === 0; },
    function (x, y) { return ((x + y) % 2 + (x * y) % 3) % 2 === 0; }
  ];
  function applyMask(q, k) {
    var f = MASKS[k];
    for (var y = 0; y < q.size; y++) for (var x = 0; x < q.size; x++) {
      if (!q.fn[y][x] && f(x, y)) q.m[y][x] = !q.m[y][x];
    }
  }

  // The four penalty rules. N1: runs of five or more in a row or column.
  // N2: 2x2 blocks of one colour. N3: the 1:1:3:1:1 finder look-alike with
  // four light modules on either side (outside the symbol counts as light).
  // N4: distance of the dark share from 50%, in 5% steps.
  var N3_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0], N3_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  function lineScore(line) {
    var s = 0, i, run = 1;
    for (i = 1; i <= line.length; i++) {
      if (i < line.length && line[i] === line[i - 1]) run++;
      else { if (run >= 5) s += 3 + (run - 5); run = 1; }
    }
    var p = [0, 0, 0, 0].concat(line.map(function (b) { return b ? 1 : 0; }), [0, 0, 0, 0]);
    for (i = 0; i + 11 <= p.length; i++) {
      var a = true, b = true;
      for (var j = 0; j < 11 && (a || b); j++) {
        if (p[i + j] !== N3_A[j]) a = false;
        if (p[i + j] !== N3_B[j]) b = false;
      }
      if (a) s += 40;
      if (b) s += 40;
    }
    return s;
  }
  function penalty(q) {
    var size = q.size, m = q.m, s = 0, dark = 0, x, y;
    for (y = 0; y < size; y++) {
      s += lineScore(m[y]);
      var col = [];
      for (x = 0; x < size; x++) col.push(m[x][y]);
      s += lineScore(col);
    }
    for (y = 0; y < size - 1; y++) for (x = 0; x < size - 1; x++) {
      var c = m[y][x];
      if (c === m[y][x + 1] && c === m[y + 1][x] && c === m[y + 1][x + 1]) s += 3;
    }
    for (y = 0; y < size; y++) for (x = 0; x < size; x++) if (m[y][x]) dark++;
    s += 10 * Math.floor(Math.abs(dark * 100 / (size * size) - 50) / 5);
    return s;
  }

  // The finished symbol for the text, or null when it is too long.
  function matrix(text) {
    var bytes = utf8(String(text == null ? '' : text)), v = pickVersion(bytes.length);
    if (!v) return null;
    var size = 17 + 4 * v;
    var q = { version: v, size: size, m: grid(size, false), fn: grid(size, false) };
    q.set = function (x, y, dark) { q.m[y][x] = !!dark; q.fn[y][x] = true; };
    drawFunctionPatterns(q);
    drawCodewords(q, codewords(bytes, v));
    var best = 0, bestScore = Infinity;
    for (var k = 0; k < 8; k++) {
      applyMask(q, k);
      drawFormat(q, k);
      var sc = penalty(q);
      if (sc < bestScore) { best = k; bestScore = sc; }
      applyMask(q, k); // XOR again: back to unmasked
    }
    applyMask(q, best);
    drawFormat(q, best);
    return q.m;
  }

  function svg(text) {
    var m = matrix(text);
    if (!m) return '';
    var n = m.length, quiet = 4, w = n + 2 * quiet, d = '';
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        if (!m[y][x]) continue;
        var run = 1;
        while (x + run < n && m[y][x + run]) run++;
        d += 'M' + (x + quiet) + ' ' + (y + quiet) + 'h' + run + 'v1h-' + run + 'z';
        x += run - 1;
      }
    }
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + w + ' ' + w + '" width="' + w + '" height="' + w + '"' +
      ' shape-rendering="crispEdges" data-modules="' + n + '" aria-hidden="true" focusable="false">' +
      '<rect width="' + w + '" height="' + w + '" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
  }

  window.QR = { svg: svg };
})();
