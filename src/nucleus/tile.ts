import { REST_ANGLE, type Pose } from "./pose";
import {
  BLOCK_ROWS, BLOCK_WIDTH, blockCharacter, CELL_HEIGHT, CELL_WIDTH, mix, QUADRANTS, radians, SHARED_SEXTANTS, SIZES, WHITE,
  type Cell, type Glyphs, type NucleusSize, type Mood, type SizeSpec,
} from "./shared";

const { sin, cos, abs, floor, round, max, min } = Math;

const EMPTY = 0;
const TILE = 1;
const EYE = 2;
const PUPIL = 3;
const TILE_COLOR = 0x4a72ff;
const PUPIL_COLOR = 0x10163a;

const BACKDROP = 0x101117;

interface Feature {
  x: number;
  y: number;
  shape: string[] | "bar" | "wide bar" | "shocked eyes";
}

function faceFor(mood: Mood, time: number, size: NucleusSize, glyphs: Glyphs): Feature[] {
  const tick = floor(time);
  const blinking = (mood === "scanning" || (mood === "unsure" && tick >= 14)) && [12, 13].includes(tick % 19);
  const grinning = tick % 8 < 4;

  if (size === "small") {
    if (mood === "panicked") return [{ x: -6, y: 12, shape: "shocked eyes" }];

    const fine = glyphs === "sextants";

    const withMouth = (eyes: Feature[], mouth: Feature): Feature[] => (fine ? [...eyes, mouth] : eyes);

    if (mood === "happy")
      return withMouth(
        [
          { x: -21, y: 3, shape: [".#.", "#.#"] },
          { x: 11, y: 18, shape: [".#.", "#.#"] },
        ],
        { x: grinning ? -16 : -13, y: 24, shape: grinning ? ["###"] : ["##"] },
      );

    const open = fine ? ["##", "##"] : ["##"];
    const closed = ["##"];

    if (mood === "unsure")
      return withMouth(
        [
          { x: -20, y: 7, shape: closed },
          { x: 11, y: blinking ? 22 : 18, shape: blinking ? closed : open },
        ],
        { x: -8, y: 23, shape: ["#"] },
      );

    return withMouth(
      [
        { x: -20, y: blinking ? 7 : 3, shape: blinking ? closed : open },
        { x: 11, y: blinking ? 22 : 18, shape: blinking ? closed : open },
      ],
      { x: -11, y: 23, shape: closed },
    );
  }

  if (mood === "panicked") return [{ x: -5, y: 11, shape: "shocked eyes" }];

  if (mood === "happy")
    return [
      { x: -23, y: -5, shape: [".#.", "#.#"] },
      { x: 14, y: 13, shape: [".#.", "#.#"] },
      { x: -12, y: 25, shape: grinning ? "wide bar" : "bar" },
    ];

  return [
    { x: -23, y: 5, shape: blinking || mood === "unsure" ? "bar" : ["##"] },
    { x: 13, y: 13, shape: blinking ? "bar" : ["##"] },
    { x: -7, y: 25, shape: "bar" },
  ];
}

const HOLE = 24;
const HOLE_LEAN = BLOCK_WIDTH;
const HOLE_RIM = 11;

const SLACK_X = 2;
const SLACK_Y = 3;

function clamp(value: number, limit: number): number {
  return max(-limit, min(limit, value));
}

interface Placement {
  angle: number;
  stretchX: number;
  stretchY: number;
  centerX: number;
  centerY: number;
  lean: number;
  holeLeft: number;
  holeTop: number;
  holeOffset: { x: number; y: number };
}

function placeTile(pose: Pose, spec: SizeSpec): Placement {
  const angle = radians(REST_ANGLE + (pose.angle - REST_ANGLE) * spec.turn);
  const rest = radians(REST_ANGLE);
  const stretchX = 1 + pose.squash;
  const stretchY = 1 - pose.squash;
  const lean = angle > radians(7) ? HOLE_LEAN : 0;

  const corner = spec.tile / 2 - HOLE_RIM - HOLE / 2;
  const holeX = (at: number): number => corner * (cos(at) + sin(at)) * stretchX;
  const holeY = (at: number): number => corner * (sin(at) - cos(at)) * stretchY;
  const snapX = (x: number): number => round((x - (HOLE + lean) / 2) / BLOCK_WIDTH) * BLOCK_WIDTH + (HOLE + lean) / 2;
  const snapY = (y: number): number => floor(y / CELL_HEIGHT) * CELL_HEIGHT + HOLE / 2;

  const homeX = snapX((spec.columns * CELL_WIDTH) / 2 + holeX(rest)) - holeX(rest);
  const homeY = snapY((spec.rows / 2) * CELL_HEIGHT + holeY(rest)) - holeY(rest);
  const targetX = homeX + pose.x * spec.motion + holeX(angle);
  const targetY = homeY + pose.y * spec.motion + spec.tile * 0.5 * pose.squash + holeY(angle);
  const hole = { x: snapX(targetX), y: snapY(targetY) };

  return {
    angle,
    stretchX,
    stretchY,
    lean,
    holeLeft: hole.x - (HOLE + lean) / 2,
    holeTop: hole.y - HOLE / 2,
    holeOffset: { x: holeX(angle), y: holeY(angle) },
    centerX: hole.x + clamp(targetX - hole.x, SLACK_X) - holeX(angle),
    centerY: hole.y + clamp(targetY - hole.y, SLACK_Y) - holeY(angle),
  };
}

export function drawTile(mood: Mood, time: number, pose: Pose, size: NucleusSize, glyphs: Glyphs): Uint8Array {
  const spec = SIZES[size];
  const width = spec.columns * CELL_WIDTH;
  const height = spec.rows * CELL_HEIGHT;
  const pixels = new Uint8Array(width * height);

  const { angle, stretchX, stretchY, centerX, centerY, lean, holeLeft, holeTop, holeOffset } = placeTile(pose, spec);
  const rest = radians(REST_ANGLE);

  for (let pixelY = 0; pixelY < height; pixelY += 1)
    for (let pixelX = 0; pixelX < width; pixelX += 1) {
      const x = (pixelX + 0.5 - centerX) / stretchX / spec.tile;
      const y = (pixelY + 0.5 - centerY) / stretchY / spec.tile;
      const u = x * cos(angle) + y * sin(angle);
      const v = y * cos(angle) - x * sin(angle);
      if (abs(u) <= 0.5 && abs(v) <= 0.5) pixels[pixelY * width + pixelX] = TILE;
    }

  const fill = (left: number, top: number, fillWidth: number, fillHeight: number, value: number): void => {
    for (let y = max(0, top); y < min(height, top + fillHeight); y += 1)
      pixels.fill(value, y * width + max(0, left), y * width + min(width, left + fillWidth));
  };

  const blockHeight = CELL_HEIGHT / BLOCK_ROWS[glyphs];
  const tick = floor(time);

  const locate = (feature: { x: number; y: number }): { x: number; y: number } => {
    const u = feature.x * cos(rest) + feature.y * sin(rest);
    const v = feature.y * cos(rest) - feature.x * sin(rest);
    return {
      x: centerX + (u * cos(angle) - v * sin(angle)) * stretchX,
      y: centerY + (u * sin(angle) + v * cos(angle)) * stretchY,
    };
  };

  const snap = (x: number, y: number, shape: string[]): { column: number; row: number } => ({
    column: holeLeft / BLOCK_WIDTH + round((x - centerX - holeOffset.x + (HOLE + lean) / 2) / BLOCK_WIDTH - shape[0].length / 2),
    row: holeTop / blockHeight + round((y - centerY - holeOffset.y + HOLE / 2) / blockHeight - shape.length / 2),
  });

  const touchesEdge = (shape: string[], column: number, row: number): boolean => {
    const bottom = Math.ceil(((row + shape.length) * blockHeight) / CELL_HEIGHT) * CELL_HEIGHT;
    let empty = 0;
    for (let x = column * BLOCK_WIDTH; x < (column + shape[0].length) * BLOCK_WIDTH; x += 1)
      for (let y = bottom - CELL_HEIGHT; y < bottom; y += 1) if (pixels[y * width + x] === EMPTY) empty += 1;
    return empty > CELL_HEIGHT * BLOCK_WIDTH * shape[0].length * 0.3;
  };

  const stamp = (shape: string[], column: number, row: number, value: number): void =>
    shape.forEach((line, y) => {
      for (let x = 0; x < line.length; x += 1)
        if (line[x] === "#") fill((column + x) * BLOCK_WIDTH, (row + y) * blockHeight, BLOCK_WIDTH, blockHeight, value);
    });

  for (const feature of faceFor(mood, time, size, glyphs)) {
    const position = locate(feature);
    const x = position.x + pose.lookX * spec.motion;
    const y = position.y + pose.lookY * spec.motion;

    if (feature.shape === "shocked eyes") {
      const cells = size === "small" ? 1 : 2;
      const left = round(x / CELL_WIDTH - cells - 0.5) * CELL_WIDTH;
      const top = round(y / CELL_HEIGHT - 0.5) * CELL_HEIGHT;
      const glance = (tick + 2) % 6;

      for (const eye of [left, left + (cells + 1) * CELL_WIDTH]) {
        fill(eye, top, cells * CELL_WIDTH, CELL_HEIGHT, EYE);
        const pupilX = eye + (cells - 1 + (glance >= 3 ? 1 : 0)) * BLOCK_WIDTH;
        fill(pupilX, top + (glance % 3 ? blockHeight : 0), BLOCK_WIDTH, blockHeight, PUPIL);
      }
      continue;
    }

    if (feature.shape === "bar" || feature.shape === "wide bar") {
      const cells = feature.shape === "bar" ? 1 : 2;
      const thickness = CELL_HEIGHT / 4;
      const row = floor(y / CELL_HEIGHT);
      const offset = y - row * CELL_HEIGHT < CELL_HEIGHT / 2 ? 0 : CELL_HEIGHT - thickness;
      fill(round(x / CELL_WIDTH - cells / 2) * CELL_WIDTH, row * CELL_HEIGHT + offset, cells * CELL_WIDTH, thickness, EYE);
      continue;
    }

    const { column, row } = snap(x, y, feature.shape);
    stamp(feature.shape, column, touchesEdge(feature.shape, column, row) ? row - 1 : row, EYE);
  }

  const cellsLeft = floor(holeLeft / CELL_WIDTH) * CELL_WIDTH;
  const cellsRight = Math.ceil((holeLeft + HOLE + lean) / CELL_WIDTH) * CELL_WIDTH;
  for (let y = holeTop; y < holeTop + HOLE; y += 1) {
    const left = holeLeft + lean * (1 - (y + 0.5 - holeTop) / HOLE);
    for (let x = cellsLeft; x < cellsRight; x += 1)
      pixels[y * width + x] = x + 0.5 > left && x + 0.5 < left + HOLE ? EMPTY : TILE;
  }

  return pixels;
}

type CellBits = Uint32Array;

const CELL_PIXELS = CELL_WIDTH * CELL_HEIGHT;

const FAINT = 0.2;

export const SLIVER = CELL_PIXELS * 0.2;

function createBits(covers: (x: number, y: number) => boolean): CellBits {
  const bits = new Uint32Array(CELL_PIXELS / 32);
  for (let y = 0; y < CELL_HEIGHT; y += 1)
    for (let x = 0; x < CELL_WIDTH; x += 1) {
      const index = y * CELL_WIDTH + x;
      if (covers(x, y)) bits[index >> 5] |= 1 << (index & 31);
    }
  return bits;
}

function countBits(value: number): number {
  let count = value - ((value >>> 1) & 0x55555555);
  count = (count & 0x33333333) + ((count >>> 2) & 0x33333333);
  return Math.imul((count + (count >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

function createMask(covers: (x: number, y: number) => boolean): CellBits {
  return createBits((x, y) => covers(x + 0.5, y + 0.5));
}

function blockMask(bits: number, rows: number): CellBits {
  return createMask((x, y) => {
    const block = floor((y * rows) / CELL_HEIGHT) * 2 + (x > BLOCK_WIDTH ? 1 : 0);
    return ((bits >> block) & 1) === 1;
  });
}

const characters = new Map<Glyphs, Array<{ char: string; mask: CellBits; area: number }>>();

function charactersFor(glyphs: Glyphs): Array<{ char: string; mask: CellBits; area: number }> {
  const existing = characters.get(glyphs);
  if (existing) return existing;

  const list = [...QUADRANTS].map((char, bits) => ({ char, mask: blockMask(bits, 2) }));
  [..."▁▂▃▄▅▆▇"].forEach((char, index) =>
    list.push({ char, mask: createMask((_, y) => y > CELL_HEIGHT - (CELL_HEIGHT / 8) * (index + 1)) }),
  );
  [..."▏▎▍▌▋▊▉"].forEach((char, index) =>
    list.push({ char, mask: createMask((x) => x < (CELL_WIDTH / 8) * (index + 1)) }),
  );

  if (glyphs === "sextants")
    for (let bits = 0; bits < 64; bits += 1)
      if (!SHARED_SEXTANTS.has(bits)) list.push({ char: blockCharacter(bits, glyphs), mask: blockMask(bits, 3) });

  const measured = list.map((entry) => ({
    ...entry,
    area: entry.mask.reduce((sum, word) => sum + countBits(word), 0),
  }));
  characters.set(glyphs, measured);
  return measured;
}

interface Fit {
  char: string;
  inside: number;
  outside: number;
  error: number;
}

function fitCharacter(shape: CellBits, glyphs: Glyphs): Fit {
  const total = shape.reduce((sum, word) => sum + countBits(word), 0);
  let best: Fit = { char: "█", inside: total / CELL_PIXELS, outside: 0, error: (total * (CELL_PIXELS - total)) / CELL_PIXELS };
  if (best.error === 0) return best;

  for (const { char, mask, area } of charactersFor(glyphs)) {
    if (area === 0 || area === CELL_PIXELS) continue;

    let covered = 0;
    for (let word = 0; word < shape.length; word += 1) covered += countBits(shape[word] & mask[word]);

    const rest = total - covered;
    const restArea = CELL_PIXELS - area;
    const error = (covered * (area - covered)) / area + (rest * (restArea - rest)) / restArea;
    if (error < best.error - 0.01) best = { char, inside: covered / area, outside: rest / restArea, error };
  }

  return best;
}

function shade(coverage: number): number | undefined {
  if (coverage < FAINT) return undefined;
  return coverage > 1 - FAINT ? TILE_COLOR : mix(BACKDROP, TILE_COLOR, coverage);
}

export function drawCell(pixels: Uint8Array, stride: number, left: number, top: number, glyphs: Glyphs, smallest: number): Cell | undefined {
  const at = (x: number, y: number): number => pixels[(top + y) * stride + left + x];
  const totals = [0, 0, 0, 0];
  for (let y = 0; y < CELL_HEIGHT; y += 1) for (let x = 0; x < CELL_WIDTH; x += 1) totals[at(x, y)] += 1;

  if (totals[EMPTY] === CELL_PIXELS || CELL_PIXELS - totals[EMPTY] < smallest) return undefined;
  if (totals[TILE] === CELL_PIXELS) return { char: "█", color: TILE_COLOR };

  const face = totals[EYE] > 0 ? EYE : totals[PUPIL] > 0 ? PUPIL : undefined;
  const { char, inside, outside } = fitCharacter(createBits((x, y) => at(x, y) === (face ?? TILE)), glyphs);

  if (face) {
    const color = face === EYE ? WHITE : PUPIL_COLOR;
    const isPlain = totals[TILE] + totals[EMPTY] === 0;
    const around = isPlain ? PUPIL_COLOR : totals[TILE] * 2 > totals[EMPTY] ? TILE_COLOR : undefined;
    if (inside < 0.5) return { char, color: around ?? BACKDROP, background: color };
    return { char, color, background: around };
  }

  const ink = shade(inside);
  const paper = shade(outside);
  if (ink !== undefined) return { char, color: ink, background: paper };
  return paper === undefined ? undefined : { char, color: paper, reversed: true };
}
