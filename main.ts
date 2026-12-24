// Proud Cat, Obvious Crime Scene — a wordless picture, drawn in code.
// A smug orange tabby sits tall beside the flowerpot it has just knocked
// over, one paw still resting on the rim, wearing the serene face of a
// cat that has done nothing wrong. No text anywhere: the gag is the pose.
//
// The scene is rasterised by hand (scanline polygons, rotated ellipses,
// thick beziers) at 2x and box-downsampled for clean edges, then encoded
// as a PNG with node:zlib. Node stdlib only, no network, deterministic.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const W = 1024;
const H = 1024;
const SS = 2; // supersample factor

type RGBA = [number, number, number, number];
const rgb = (hex: string, a = 255): RGBA => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
  a,
];

// ---------- tiny rasteriser ----------
class Canvas {
  w = W * SS;
  h = H * SS;
  px = new Uint8ClampedArray(this.w * this.h * 4);

  blend(x: number, y: number, c: RGBA) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    const a = c[3] / 255;
    this.px[i] = c[0] * a + this.px[i] * (1 - a);
    this.px[i + 1] = c[1] * a + this.px[i + 1] * (1 - a);
    this.px[i + 2] = c[2] * a + this.px[i + 2] * (1 - a);
    this.px[i + 3] = 255;
  }

  // axis-aligned rectangle in scene coordinates
  rect(x: number, y: number, w: number, h: number, c: RGBA) {
    const x0 = Math.round(x * SS), y0 = Math.round(y * SS);
    const x1 = Math.round((x + w) * SS), y1 = Math.round((y + h) * SS);
    for (let yy = y0; yy < y1; yy++)
      for (let xx = x0; xx < x1; xx++) this.blend(xx, yy, c);
  }

  // filled polygon (scanline, even-odd)
  poly(pts: [number, number][], c: RGBA) {
    const p = pts.map(([x, y]) => [x * SS, y * SS] as [number, number]);
    let minY = Infinity, maxY = -Infinity;
    for (const [, y] of p) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
      const xs: number[] = [];
      for (let i = 0; i < p.length; i++) {
        const [x1, y1] = p[i];
        const [x2, y2] = p[(i + 1) % p.length];
        if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y))
          xs.push(x1 + ((y - y1) / (y2 - y1)) * (x2 - x1));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2)
        for (let x = Math.round(xs[k]); x <= Math.round(xs[k + 1]); x++)
          this.blend(x, y, c);
    }
  }

  // filled rotated ellipse
  ellipse(cx: number, cy: number, rx: number, ry: number, c: RGBA, rot = 0) {
    const cos = Math.cos(rot), sin = Math.sin(rot);
    const R = Math.max(rx, ry) * SS;
    const cxp = cx * SS, cyp = cy * SS;
    for (let y = Math.floor(cyp - R); y <= cyp + R; y++) {
      for (let x = Math.floor(cxp - R); x <= cxp + R; x++) {
        const dx = (x - cxp) / SS, dy = (y - cyp) / SS;
        const u = (dx * cos + dy * sin) / rx;
        const v = (-dx * sin + dy * cos) / ry;
        if (u * u + v * v <= 1) this.blend(x, y, c);
      }
    }
  }

  // thick stroked polyline with round caps/joins
  stroke(pts: [number, number][], width: number, c: RGBA) {
    const r = (width / 2) * SS;
    for (let s = 0; s + 1 < pts.length; s++) {
      const ax = pts[s][0] * SS, ay = pts[s][1] * SS;
      const bx = pts[s + 1][0] * SS, by = pts[s + 1][1] * SS;
      const minX = Math.floor(Math.min(ax, bx) - r), maxX = Math.ceil(Math.max(ax, bx) + r);
      const minY = Math.floor(Math.min(ay, by) - r), maxY = Math.ceil(Math.max(ay, by) + r);
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy || 1;
      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          let t = ((x - ax) * dx + (y - ay) * dy) / len2;
          t = Math.max(0, Math.min(1, t));
          const ex = ax + t * dx - x, ey = ay + t * dy - y;
          if (ex * ex + ey * ey <= r * r) this.blend(x, y, c);
        }
      }
    }
  }

  // cubic bezier as a thick stroke
  curve(p0: [number, number], p1: [number, number], p2: [number, number],
        p3: [number, number], width: number, c: RGBA) {
    const pts: [number, number][] = [];
    for (let i = 0; i <= 40; i++) {
      const t = i / 40, u = 1 - t;
      pts.push([
        u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
        u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
      ]);
    }
    this.stroke(pts, width, c);
  }

  // filled blob: closed bezier-ish ring from polar radii (for soil, fluff)
  blob(cx: number, cy: number, radii: number[], c: RGBA, squash = 1, rot = 0) {
    const pts: [number, number][] = [];
    const n = radii.length;
    for (let i = 0; i < n * 6; i++) {
      const t = i / (n * 6);
      const idx = t * n;
      const i0 = Math.floor(idx) % n, i1 = (i0 + 1) % n;
      const f = idx - Math.floor(idx);
      const r = radii[i0] * (1 - f) + radii[i1] * f;
      const a = t * Math.PI * 2 + rot;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r * squash]);
    }
    this.poly(pts, c);
  }
}

// deterministic rng for soil crumbs
let seed = 20261226;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

// ---------- palette ----------
const INK = rgb("#3a2418");        // warm dark outline
const WALL = rgb("#f6e3bd");
const WALL_SHADE = rgb("#eed3a4");
const FLOOR = rgb("#c07a45");
const FLOOR_DARK = rgb("#a86434");
const RUG = rgb("#2e7d7b");
const RUG_RING = rgb("#f2c14e");
const FUR = rgb("#f39c3c");        // orange tabby
const FUR_DARK = rgb("#d97c22");
const FUR_LIGHT = rgb("#ffb75e");
const CREAM = rgb("#fff3dd");
const PINK = rgb("#e87a8a");
const TERRA = rgb("#c1552f");
const TERRA_DARK = rgb("#9c3f20");
const TERRA_LIGHT = rgb("#d96f45");
const SOIL = rgb("#4a2e1c");
const SOIL_LIGHT = rgb("#654126");
const LEAF = rgb("#3e9b4f");
const LEAF_DARK = rgb("#2c7a3c");
const SUN = rgb("#ffe9a8", 64);

const cv = new Canvas();

// ---------- room ----------
cv.rect(0, 0, W, 668, WALL);
cv.rect(0, 668, W, H - 668, FLOOR);
// floor boards
for (let i = 0; i < 5; i++) cv.rect(0, 716 + i * 66, W, 5, FLOOR_DARK);
for (const x of [180, 520, 840]) cv.rect(x, 668, 5, 120, FLOOR_DARK);
for (const x of [340, 700]) cv.rect(x, 800, 5, 224, FLOOR_DARK);
// baseboard
cv.rect(0, 640, W, 30, rgb("#fff8ea"));
cv.rect(0, 640, W, 6, WALL_SHADE);

// window with daylight, top-left
cv.rect(64, 64, 252, 300, rgb("#fff8ea"));
cv.rect(82, 82, 216, 264, rgb("#bfe6f2"));
cv.ellipse(238, 150, 40, 40, rgb("#ffd94d"));            // sun disc
cv.ellipse(160, 300, 66, 30, rgb("#ffffff", 200));       // cloud
cv.ellipse(230, 316, 80, 28, rgb("#ffffff", 200));
cv.rect(182, 82, 12, 264, rgb("#fff8ea"));
cv.rect(82, 206, 216, 12, rgb("#fff8ea"));
cv.rect(52, 364, 276, 16, rgb("#e8d9b8"));               // sill
// light spill across the floor toward the crime scene
cv.poly([[330, 380], [620, 668], [980, 668], [700, 380]], SUN);

// crooked picture frame on the wall — it did not survive either (no words)
const frame: [number, number][] = [[700, 96], [928, 130], [904, 300], [676, 266]];
cv.poly(frame, rgb("#8a5a33"));
cv.poly([[722, 122], [902, 150], [884, 276], [700, 248]], rgb("#dcefe8"));
cv.ellipse(800, 196, 34, 34, rgb("#ffd94d"));            // little painted sun
cv.poly([[712, 250], [790, 190], [850, 252]], LEAF);     // painted hills
cv.poly([[790, 252], [852, 202], [884, 254]], LEAF_DARK);

// rug under the whole scene
cv.ellipse(500, 856, 470, 138, RUG);
cv.ellipse(500, 856, 420, 114, RUG_RING);
cv.ellipse(500, 856, 372, 94, RUG);

// soft shadow where cat and pot sit
cv.ellipse(392, 902, 250, 44, rgb("#000000", 52));
cv.ellipse(790, 892, 210, 40, rgb("#000000", 52));

// ---------- the crime scene: overturned pot, soil, plant ----------
// soil spill spreading from the pot mouth toward the viewer
cv.blob(806, 866, [190, 150, 210, 160, 120, 170, 205, 140], SOIL, 0.34);
cv.blob(770, 850, [130, 100, 140, 90, 110, 150], SOIL_LIGHT, 0.34);
for (let i = 0; i < 46; i++) {                            // crumbs
  const x = 580 + rnd() * 420, y = 806 + rnd() * 140;
  const r = 3 + rnd() * 8;
  cv.ellipse(x, y, r, r * 0.7, rnd() > 0.5 ? SOIL : SOIL_LIGHT);
}
// a trail of soil paw prints leading from the pot back to the cat
const pawPrint = (x: number, y: number, s: number, rot: number) => {
  cv.ellipse(x, y, 15 * s, 12 * s, SOIL, rot);
  for (const [ox, oy] of [[-17, -13], [-6, -19], [6, -19], [17, -13]] as const) {
    const c = Math.cos(rot), sn = Math.sin(rot);
    cv.ellipse(x + (ox * c - oy * sn) * s, y + (ox * sn + oy * c) * s,
               6 * s, 8 * s, SOIL, rot);
  }
};
pawPrint(768, 946, 1.0, -0.6);
pawPrint(676, 966, 0.95, -1.0);

// spilled plant: stems and leaves sprawling out of the pot mouth
const leaf = (x: number, y: number, len: number, rot: number, c: RGBA) => {
  cv.ellipse(x, y, len, len * 0.36, c, rot);
  const tip: [number, number] = [x + Math.cos(rot) * len, y + Math.sin(rot) * len];
  const base: [number, number] = [x - Math.cos(rot) * len, y - Math.sin(rot) * len];
  cv.stroke([base, tip], 4, LEAF_DARK);
};
cv.curve([700, 800], [640, 760], [580, 790], [520, 760], 10, LEAF_DARK);
cv.curve([716, 826], [660, 850], [600, 836], [548, 872], 10, LEAF_DARK);
leaf(512, 738, 66, -0.5, LEAF);
leaf(580, 806, 52, 0.35, LEAF_DARK);
leaf(560, 902, 72, 0.15, LEAF);
leaf(636, 742, 48, -1.0, LEAF);
leaf(700, 922, 66, 0.55, LEAF_DARK);
leaf(470, 820, 54, -0.15, LEAF);

// the pot itself, tipped on its side, mouth facing the cat
// body: a tapered quad rotated so the rim is on the left
cv.poly([[676, 682], [900, 730], [882, 884], [688, 902]], TERRA);
cv.poly([[676, 682], [900, 730], [894, 778], [682, 760]], TERRA_LIGHT);
cv.poly([[688, 902], [882, 884], [878, 846], [690, 862]], TERRA_DARK);
// rim band at the mouth
cv.ellipse(682, 792, 38, 112, TERRA_DARK, 0.06);
cv.ellipse(676, 792, 30, 98, rgb("#5e2a16"), 0.06);      // dark mouth
cv.ellipse(672, 792, 21, 78, SOIL, 0.06);                // soil still inside
// base ring at the far end
cv.ellipse(892, 808, 22, 78, TERRA_DARK, -0.1);
// crack lines on the pot
cv.stroke([[772, 762], [808, 802], [790, 844]], 5, TERRA_DARK);
cv.stroke([[808, 802], [848, 818]], 5, TERRA_DARK);
// a broken shard on the floor
cv.poly([[612, 896], [668, 884], [652, 922], [606, 924]], TERRA);
cv.poly([[612, 896], [668, 884], [660, 900], [614, 908]], TERRA_LIGHT);
// foreground leaves sprawled across the soil, drawn over the pot's shadow
leaf(596, 918, 64, 0.25, LEAF);
leaf(872, 916, 58, -0.35, LEAF_DARK);
leaf(648, 700, 50, -0.9, LEAF);

// ---------- the cat: sitting tall, chin up, innocent ----------
// haunches and pear-shaped body, with a darker rim so he pops off the wall
cv.ellipse(393, 668, 216, 264, FUR_DARK);
cv.ellipse(258, 792, 104, 128, FUR, 0.25);
cv.ellipse(528, 792, 104, 128, FUR, -0.25);
cv.ellipse(393, 664, 208, 258, FUR);
// (no side shading: flat fur reads cleaner and never looks like flippers)
// hind paws splayed neatly either side, toes up
cv.ellipse(216, 912, 62, 34, CREAM, 0.15);
cv.ellipse(574, 912, 62, 34, CREAM, -0.15);
for (const x of [196, 224, 554, 582])
  cv.stroke([[x, 894], [x, 916]], 5, FUR_DARK);
// cream chest fluff
cv.blob(393, 700, [96, 84, 100, 88, 104, 86, 98, 90], CREAM, 1.55);
cv.blob(393, 560, [78, 66, 84, 70, 80, 68], CREAM, 1.1);

// back stripes peeking at the shoulders
for (const [x, y, r] of [[262, 540, 0.7], [246, 616, 0.5], [524, 540, -0.7], [540, 616, -0.5]] as const)
  cv.ellipse(x, y, 44, 13, FUR_DARK, r);

// front leg planted straight down, paw neat and tidy — the picture of order
cv.stroke([[322, 700], [318, 866]], 62, FUR_DARK);
cv.stroke([[322, 700], [318, 866]], 50, FUR);
cv.ellipse(318, 888, 48, 30, CREAM);
cv.stroke([[302, 872], [302, 894]], 5, FUR_DARK);          // toe lines
cv.stroke([[332, 872], [332, 894]], 5, FUR_DARK);

// tail wrapped around the front of the body, tip flicking up with pride
cv.curve([548, 880], [470, 950], [300, 958], [196, 902], 56, FUR_DARK);
cv.curve([548, 874], [470, 942], [300, 950], [200, 896], 44, FUR);
cv.ellipse(548, 872, 34, 26, CREAM, -0.4);                // cream tail tip, resting by the hind paw
for (const [x, y, r] of [[452, 934, 0.15], [330, 946, -0.05], [222, 910, 0.7]] as const)
  cv.ellipse(x, y, 30, 11, FUR_DARK, r);                  // tail stripes

// the guilty leg: stretched out, paw still resting on the pot rim
cv.curve([492, 700], [580, 724], [636, 756], [672, 776], 66, FUR_DARK);
cv.curve([492, 700], [580, 724], [636, 756], [672, 776], 54, FUR);
cv.ellipse(680, 784, 46, 36, CREAM, 0.35);                // paw on the rim
cv.ellipse(666, 800, 32, 21, SOIL, 0.35);                 // soil on that paw
cv.stroke([[690, 762], [698, 784]], 5, FUR_DARK);
cv.stroke([[664, 766], [668, 790]], 5, FUR_DARK);

// soil paw print stamped on the chest fluff — the evidence, nice and big
pawPrint(452, 730, 1.15, 0.4);

// ears, tall and unbothered
cv.poly([[252, 330], [238, 168], [372, 248]], FUR);
cv.poly([[534, 330], [548, 168], [414, 248]], FUR);
cv.poly([[272, 302], [264, 208], [344, 256]], PINK);
cv.poly([[514, 302], [522, 208], [442, 256]], PINK);

// head: big, round, held high, darker rim separating it from the body
cv.ellipse(393, 390, 194, 174, FUR_DARK);
cv.ellipse(393, 384, 188, 168, FUR);
// cheek fluff
cv.blob(238, 452, [52, 40, 56, 42, 50], FUR, 1.15);
cv.blob(548, 452, [52, 40, 56, 42, 50], FUR, 1.15);
// cream muzzle
cv.ellipse(393, 472, 104, 72, CREAM);
// forehead tabby stripes
for (const [x, len] of [[330, 52], [393, 62], [456, 52]] as const)
  cv.stroke([[x, 238], [x, 238 + len]], 15, FUR_DARK);
// cheek stripes
cv.stroke([[232, 420], [288, 432]], 12, FUR_DARK);
cv.stroke([[554, 420], [498, 432]], 12, FUR_DARK);

// a single leaf stuck on top of the head — he has not noticed
leaf(478, 196, 52, -0.65, LEAF);

// the face: half-closed smug eyes glancing away from the mess
const eye = (cx: number) => {
  cv.ellipse(cx, 392, 42, 30, rgb("#ffffff"));            // eye white
  cv.ellipse(cx - 14, 386, 20, 24, rgb("#2f7a4d"));       // iris, looking left
  cv.ellipse(cx - 14, 386, 8, 17, INK);                   // pupil
  cv.ellipse(cx - 20, 376, 6, 6, rgb("#ffffff"));         // glint
  // heavy lowered lid covering the top half — pure smug
  cv.poly([[cx - 46, 392], [cx - 40, 352], [cx + 40, 352], [cx + 46, 392],
           [cx + 20, 378], [cx - 20, 378]], FUR);
  cv.curve([cx - 44, 384], [cx - 16, 372], [cx + 16, 372], [cx + 44, 384], 8, INK);
};
eye(318);
eye(468);
// raised, pleased eyebrows
cv.curve([272, 330], [300, 314], [338, 314], [362, 328], 9, FUR_DARK);
cv.curve([424, 328], [448, 314], [486, 314], [514, 330], 9, FUR_DARK);

// nose and the tiniest self-satisfied smile, offset to one side
cv.poly([[374, 452], [412, 452], [393, 474]], PINK);
cv.curve([393, 474], [393, 490], [380, 500], [362, 496], 7, INK);
cv.curve([393, 474], [396, 494], [414, 504], [436, 494], 7, INK);
// blush of pride
cv.ellipse(268, 474, 34, 18, rgb("#f2a18a", 150));
cv.ellipse(518, 474, 34, 18, rgb("#f2a18a", 150));

// whiskers, fanned with confidence
for (const [x1, y1, x2, y2] of [
  [300, 462, 168, 438], [302, 482, 176, 484], [306, 500, 196, 528],
  [486, 462, 618, 438], [484, 482, 610, 484], [480, 500, 590, 528],
] as const) cv.stroke([[x1, y1], [x2, y2]], 5, rgb("#ffffff", 230));

// a few stray soil specks on the cheek, for the record
cv.ellipse(512, 512, 7, 5, SOIL);
cv.ellipse(492, 530, 5, 4, SOIL);

// ---------- downsample + PNG encode ----------
const out = new Uint8Array(W * H * 4);
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    for (let ch = 0; ch < 4; ch++) {
      let sum = 0;
      for (let dy = 0; dy < SS; dy++)
        for (let dx = 0; dx < SS; dx++)
          sum += cv.px[((y * SS + dy) * cv.w + x * SS + dx) * 4 + ch];
      out[o + ch] = Math.round(sum / (SS * SS));
    }
  }
}

const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
const crc32 = (buf: Uint8Array) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++)
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Uint8Array) => {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, data.length);
  const body = new Uint8Array(4 + data.length);
  body.set([...type].map((ch) => ch.charCodeAt(0)), 0);
  body.set(data, 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(body));
  return [len, body, crc];
};

const ihdr = new Uint8Array(13);
const dv = new DataView(ihdr.buffer);
dv.setUint32(0, W);
dv.setUint32(4, H);
ihdr[8] = 8;  // bit depth
ihdr[9] = 6;  // RGBA

const raw = new Uint8Array(H * (1 + W * 4));
for (let y = 0; y < H; y++) {
  raw[y * (1 + W * 4)] = 0; // filter: none
  raw.set(out.subarray(y * W * 4, (y + 1) * W * 4), y * (1 + W * 4) + 1);
}

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  ...chunk("IHDR", ihdr).map((b) => Buffer.from(b)),
  ...chunk("IDAT", deflateSync(raw, { level: 9 })).map((b) => Buffer.from(b)),
  ...chunk("IEND", new Uint8Array(0)).map((b) => Buffer.from(b)),
]);

const target = "/output/entry.png";
try {
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, png);
} catch {
  mkdirSync("output", { recursive: true });
  writeFileSync("output/entry.png", png);
}
console.log(`wrote entry.png ${W}x${H} ${png.length} bytes`);
