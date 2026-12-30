import {
  BLOCK_ROWS, BLOCK_WIDTH, blockCharacter, CELL_HEIGHT, CYAN, ease, GREEN, mix, modulo, PINK, radians, REACTION_TICKS, RED,
  SIZES, TAU, TURN_TICKS, WHITE, windDown, YELLOW, type Cell, type Glyphs, type NucleusSize, type Mood, type SizeSpec,
} from "./shared";

const ORBIT = 0x3f68ff;
const ORBIT_DIM = 0x2a48c8;
const ORANGE = 0xff8a3d;
const VIOLET = 0xa06bff;
const MAGENTA = 0xff4fa3;

const { sin, cos, abs, floor, max, min } = Math;

const TILTS = [90, 30, -30].map(radians);
const BROKEN = 1;
const SQUIGGLE = 3;
const ELECTRON_SPEED: Record<Mood, number> = { scanning: 0.17, happy: 0.3, unsure: 0.1, panicked: 0.42 };

const ELECTRON_ENDS = [Math.PI + 0.5, 0.45, TAU - 0.05];

const TRAILS: Record<Mood, [number, number, number]> = {
  scanning: [CYAN, CYAN, CYAN],
  happy: [CYAN, YELLOW, GREEN],
  unsure: [CYAN, PINK, MAGENTA],
  panicked: [RED, RED, MAGENTA],
};

interface Point {
  x: number;
  y: number;
}

interface OrbitCell {
  index: number;
  orbit: number;
  bits: number;
  angle: number;
}

function blocksPerUnit(glyphs: Glyphs): number {
  return (BLOCK_WIDTH * BLOCK_ROWS[glyphs]) / CELL_HEIGHT;
}

function orbitPoint(spec: SizeSpec, glyphs: Glyphs, orbit: number, angle: number, offset = 0): Point {
  const x = (spec.orbitLengths[orbit] + offset) * cos(angle);
  const y = (spec.orbitWidth + offset) * sin(angle);
  const tilt = TILTS[orbit];
  return {
    x: spec.columns - 0.5 + x * cos(tilt) - y * sin(tilt),
    y: (spec.rows * BLOCK_ROWS[glyphs]) / 2 - 1 + (x * sin(tilt) + y * cos(tilt)) * blocksPerUnit(glyphs),
  };
}

function strokeAt(point: Point, next: Point): Point[] {
  const x = floor(point.x + 0.5);
  const y = floor(point.y + 0.5);
  const left = floor(point.x);
  const top = floor(point.y);
  return abs(next.x - point.x) > abs(next.y - point.y)
    ? [{ x, y: top }, { x, y: top + 1 }]
    : [{ x: left, y }, { x: left + 1, y }];
}

function isDot(x: number, y: number): boolean {
  return (x + y) % 2 === 0;
}

class CellBlocks {
  private readonly cells = new Map<number, { bits: number; x: number; y: number }>();

  constructor(
    private readonly spec: SizeSpec,
    private readonly glyphs: Glyphs,
  ) {}

  add(x: number, y: number, angle: number): void {
    const { columns, rows } = this.spec;
    const blockRows = BLOCK_ROWS[this.glyphs];
    if (x < 0 || y < 0 || x >= columns * 2 || y >= rows * blockRows) return;
    const index = floor(y / blockRows) * columns + (x >> 1);
    const cell = this.cells.get(index) ?? { bits: 0, x: 0, y: 0 };
    cell.bits |= 1 << ((y % blockRows) * 2 + (x & 1));
    cell.x += cos(angle);
    cell.y += sin(angle);
    this.cells.set(index, cell);
  }

  addDots(point: Point, next: Point, angle: number): void {
    for (const { x, y } of strokeAt(point, next)) if (isDot(x, y)) this.add(x, y, angle);
  }

  toCells(orbit: number): OrbitCell[] {
    return [...this.cells].map(([index, { bits, x, y }]) => ({
      index,
      orbit,
      bits,
      angle: modulo(Math.atan2(y, x), TAU),
    }));
  }
}

function blocksAround(index: number, width: number, height: number): number[] {
  const blockX = index % width;
  const blockY = floor(index / width);
  const around: number[] = [];
  for (let y = max(0, blockY - 1); y <= min(height - 1, blockY + 1); y += 1)
    for (let x = max(0, blockX - 1); x <= min(width - 1, blockX + 1); x += 1) around.push(y * width + x);
  return around;
}

function removeFragments(owners: Int8Array, width: number, height: number, smallest: number): void {
  const seen = new Uint8Array(owners.length);

  for (let start = 0; start < owners.length; start += 1) {
    if (seen[start] || owners[start] < 0) continue;

    const group = [start];
    seen[start] = 1;

    for (const index of group)
      for (const near of blocksAround(index, width, height)) {
        if (seen[near] || owners[near] !== owners[start]) continue;
        seen[near] = 1;
        group.push(near);
      }

    if (group.length < smallest) for (const index of group) owners[index] = -1;
  }
}

interface Weave {
  cells: OrbitCell[];
  owners: Map<number, number>;
  slack: number[][];
}

const ORBIT_STEPS = 360;

function stepAngle(step: number): number {
  return (step / ORBIT_STEPS) * TAU;
}

function measureSlack(spec: SizeSpec, glyphs: Glyphs, orbit: number, owners: Int8Array): number[] {
  const points = Array.from({ length: ORBIT_STEPS }, (_, step) => orbitPoint(spec, glyphs, orbit, stepAngle(step)));
  const isHidden = ({ x, y }: Point): boolean =>
    owners[floor(y + 0.5) * spec.columns * 2 + floor(x + 0.5)] !== orbit;
  const hidden = points.filter(isHidden);

  return points.map((point) => {
    if (isHidden(point)) return 0;
    let nearest = Infinity;
    for (const other of hidden) nearest = min(nearest, (other.x - point.x) ** 2 + (other.y - point.y) ** 2);
    return Math.sqrt(nearest);
  });
}

const weaves = new Map<string, Weave>();

function weaveOrbits(size: NucleusSize, glyphs: Glyphs, broken: boolean): Weave {
  const key = `${size}/${glyphs}/${broken}`;
  const existing = weaves.get(key);
  if (existing) return existing;

  const spec = SIZES[size];
  const width = spec.columns * 2;
  const blockRows = BLOCK_ROWS[glyphs];
  const height = spec.rows * blockRows;
  const owners = new Int8Array(width * height).fill(-1);
  const angles = new Float32Array(width * height);

  const layers = new Int8Array(width * height);
  let layer = 0;

  const stroke = (orbit: number, from = 0, to = TAU): void => {
    const blocks = new Map<number, number>();

    for (let step = 0; step < ORBIT_STEPS; step += 1) {
      const angle = stepAngle(step);
      if (angle < from || angle > to) continue;

      const point = orbitPoint(spec, glyphs, orbit, angle);
      const next = orbitPoint(spec, glyphs, orbit, angle + TAU / ORBIT_STEPS);
      for (const { x, y } of strokeAt(point, next))
        if (x >= 0 && y >= 0 && x < width && y < height) blocks.set(y * width + x, angle);
    }

    for (const index of blocks.keys())
      for (const near of blocksAround(index, width, height)) if (owners[near] !== orbit) owners[near] = -1;

    layer += 1;
    for (const [index, angle] of blocks) {
      layers[index] = layer;
      owners[index] = orbit;
      angles[index] = angle;
    }
  };

  const orbitOfLayer = (index: number): number => (index - 1) % 3;
  for (let orbit = 0; orbit < 3; orbit += 1) stroke(orbit);
  stroke(0, Math.PI / 2, Math.PI * 1.5);

  const cellOf = (index: number): number => floor(index / width / blockRows) * spec.columns + ((index % width) >> 1);

  const front = new Int8Array(spec.columns * spec.rows);
  owners.forEach((owner, index) => {
    if (owner >= 0) front[cellOf(index)] = max(front[cellOf(index)], layers[index]);
  });
  owners.forEach((owner, index) => {
    if (owner >= 0 && layers[index] !== front[cellOf(index)] && owner !== orbitOfLayer(front[cellOf(index)])) owners[index] = -1;
  });

  if (broken)
    owners.forEach((owner, index) => {
      if (owner === BROKEN && (angles[index] < 1 || angles[index] > TAU - 0.6)) owners[index] = -1;
    });

  removeFragments(owners, width, height, spec.fragment * blocksPerUnit(glyphs));

  const blocks = [0, 1, 2].map(() => new CellBlocks(spec, glyphs));
  const cellOwners = new Map<number, number>();
  owners.forEach((owner, index) => {
    if (owner < 0) return;
    if (isDot(index % width, floor(index / width)))
      blocks[owner].add(index % width, floor(index / width), angles[index]);
    cellOwners.set(cellOf(index), owner);
  });

  const slack = [0, 1, 2].map((orbit) => measureSlack(spec, glyphs, orbit, owners));
  const weave = { cells: blocks.flatMap((cells, orbit) => cells.toCells(orbit)), owners: cellOwners, slack };
  weaves.set(key, weave);
  return weave;
}

function electronAngle(mood: Mood, orbit: number, time: number, scannedFor: number): number {
  const start = orbit * 2.1 + ELECTRON_SPEED.scanning * (mood === "scanning" ? time : scannedFor);
  if (mood === "scanning") return modulo(start, TAU);

  const usual = ELECTRON_SPEED[mood] * windDown(REACTION_TICKS);
  const shortest = max(1.5, usual - Math.PI);
  const distance = shortest + modulo(ELECTRON_ENDS[orbit] - start - shortest, TAU);
  return modulo(start + (distance * windDown(time)) / windDown(REACTION_TICKS), TAU);
}

function squiggleCells(spec: SizeSpec, glyphs: Glyphs, flow: number): OrbitCell[] {
  const start = orbitPoint(spec, glyphs, BROKEN, 1);
  const { end, height: swing, waves } = spec.squiggle;
  const blocks = new CellBlocks(spec, glyphs);

  const squiggleAt = (along: number): Point => {
    const swung = swing * sin(along * waves * TAU - flow * 0.8) * min(1, along * 6) - along * 2;
    return { x: start.x + (end - start.x) * along, y: start.y + swung * blocksPerUnit(glyphs) };
  };

  for (let step = 0; step <= 160; step += 1)
    blocks.addDots(squiggleAt(step / 160), squiggleAt((step + 1) / 160), (step / 160) * 3);

  return blocks.toCells(SQUIGGLE);
}

interface Palette {
  colorAt(orbit: number, angle: number): number;
  hotColor(orbit: number): number;
}

function createPalette(mood: Mood, flow: number, arrival: number, trailLength: number, electrons: number[]): Palette {
  const baseColor = (orbit: number, angle: number): number => {
    const wave = 0.5 + 0.5 * sin(flow * 0.3 + angle);
    if (mood === "happy") return mix(ORBIT, GREEN, wave);
    if (mood === "unsure") return orbit === BROKEN ? mix(YELLOW, ORANGE, wave) : mix(ORBIT, VIOLET, wave * 0.8);
    if (mood === "panicked") return mix(ORBIT_DIM, VIOLET, wave * 0.8);
    return ORBIT;
  };

  const trailColor = (orbit: number): number => mix(CYAN, TRAILS[mood][orbit], arrival);
  const hotColor = (orbit: number): number => mix(trailColor(orbit), WHITE, 0.3 + 0.45 * arrival);

  const colorAt = (orbit: number, angle: number): number => {
    const base = mix(ORBIT, baseColor(orbit, angle), arrival);
    if (mood === "panicked" && orbit === BROKEN) return base;

    const behind = modulo(electrons[orbit] - angle, TAU) / trailLength;
    if (behind >= 1) return base;

    const trail = trailColor(orbit);
    return behind < 0.2 ? mix(hotColor(orbit), trail, behind / 0.2) : mix(trail, base, (behind - 0.2) / 0.8);
  };

  return { colorAt, hotColor };
}

export function drawOrbits(mood: Mood, time: number, scannedFor: number, size: NucleusSize, glyphs: Glyphs): Array<Cell | undefined> {
  const spec = SIZES[size];
  const flow = mood === "scanning" ? time : windDown(time);
  const arrival = mood === "scanning" ? 0 : ease(time / TURN_TICKS);

  const trailLength = mood === "scanning" ? 0.9 : 0.9 + 1.9 * ease((time - 10) / (REACTION_TICKS - 12));
  const weave = weaveOrbits(size, glyphs, mood === "panicked");
  const electrons = [0, 1, 2].map((orbit) => electronAngle(mood, orbit, time, scannedFor));

  const { colorAt, hotColor } = createPalette(mood, flow, arrival, trailLength, electrons);

  const grid = new Array<{ bits: number; color: number } | undefined>(spec.columns * spec.rows).fill(undefined);
  const place = ({ index, orbit, bits, angle }: OrbitCell): void => {
    grid[index] = { bits, color: colorAt(orbit, angle) };
  };

  const wobbles = mood === "unsure";
  for (const cell of weave.cells) if (!wobbles || cell.orbit !== BROKEN) place(cell);

  const wobbleAt = (step: number): number => {
    const angle = stepAngle(step);
    return spec.orbitWidth * 0.17 * arrival * min(1, weave.slack[BROKEN][step] / 7) * sin(angle * 9 + flow * 0.7);
  };

  if (wobbles) {
    const blocks = new CellBlocks(spec, glyphs);
    weave.slack[BROKEN].forEach((slack, step) => {
      if (slack === 0) return;
      const angle = stepAngle(step);
      const next = (step + 1) % ORBIT_STEPS;
      blocks.addDots(
        orbitPoint(spec, glyphs, BROKEN, angle, wobbleAt(step)),
        orbitPoint(spec, glyphs, BROKEN, stepAngle(next), wobbleAt(next)),
        angle,
      );
    });
    for (const cell of blocks.toCells(BROKEN)) if ((weave.owners.get(cell.index) ?? BROKEN) === BROKEN) place(cell);
  }

  electrons.forEach((angle, orbit) => {
    if (mood === "panicked" && orbit === BROKEN) return;

    const step = floor((angle / TAU) * ORBIT_STEPS) % ORBIT_STEPS;
    const center = orbitPoint(spec, glyphs, orbit, angle, wobbles && orbit === BROKEN ? wobbleAt(step) : 0);
    const blocks = new CellBlocks(spec, glyphs);

    const radius = min(spec.electron, weave.slack[orbit][step]);
    if (radius < 1) return;

    const centerX = floor(center.x + 0.5);
    const centerY = floor(center.y + 0.5);
    const radiusY = radius * blocksPerUnit(glyphs);
    for (let y = -floor(radiusY); y <= radiusY; y += 1)
      for (let x = -floor(radius); x <= radius; x += 1)
        if (Math.hypot(x / radius, y / radiusY) <= 1) blocks.add(centerX + x, centerY + y, angle);

    for (const { index, bits } of blocks.toCells(orbit)) {
      const near = grid[index];
      if (weave.owners.get(index) !== orbit && near) continue;
      grid[index] = { bits: bits | (near?.bits ?? 0), color: hotColor(orbit) };
    }
  });

  if (mood === "panicked")
    for (const { index, bits, angle } of squiggleCells(spec, glyphs, flow))
      if (!weave.owners.has(index) || weave.owners.get(index) === BROKEN)
        grid[index] = { bits, color: mix(RED, YELLOW, max(0, sin(angle * 2.5 - flow * 0.5)) ** 2) };

  return grid.map((cell) => cell && { char: blockCharacter(cell.bits, glyphs), color: cell.color });
}
