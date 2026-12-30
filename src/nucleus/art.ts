import { drawOrbits } from "./orbits";
import { blendPoses, poseFor, RESTING } from "./pose";
import {
  CELL_HEIGHT, CELL_WIDTH, CYAN, ease, GREEN, PINK, REACTION_TICKS, RED, SIZES, TURN_TICKS, windDown, YELLOW,
  type Cell, type Frame, type Glyphs, type NucleusSize, type Mood,
} from "./shared";
import { drawCell, drawTile, SLIVER } from "./tile";

const { floor, min } = Math;

const SPARKLES: Array<[number, number, number]> = [
  [1, 1, YELLOW],
  [28, 1, CYAN],
  [1, 12, PINK],
  [28, 12, GREEN],
];

export interface NucleusState {
  mood: Mood;
  time: number;
  scannedFor?: number;
  sparkles?: boolean;
  resting?: boolean;
}

export function drawNucleus(state: NucleusState, size: NucleusSize, glyphs: Glyphs): Frame {
  const { mood, scannedFor = 0 } = state;
  const reacting = mood !== "scanning";
  const time = reacting ? windDown(state.time) : state.time;

  let pose = poseFor(mood, state.time);
  if (state.resting) pose = RESTING;
  else if (reacting) pose = blendPoses(poseFor("scanning", scannedFor + state.time), pose, ease(state.time / TURN_TICKS));

  const spec = SIZES[size];
  const frame: Frame = Array.from({ length: spec.rows }, () => new Array<Cell | undefined>(spec.columns).fill(undefined));

  const orbits = drawOrbits(mood, state.time, scannedFor, size, glyphs);

  const tileGlyphs = size === "big" ? "quadrants" : glyphs;
  const pixels = drawTile(mood, state.resting ? 0 : time, pose, size, tileGlyphs);
  const stride = spec.columns * CELL_WIDTH;

  for (let row = 0; row < spec.rows; row += 1)
    for (let column = 0; column < spec.columns; column += 1) {
      const orbit = orbits[row * spec.columns + column];
      const tile = drawCell(pixels, stride, column * CELL_WIDTH, row * CELL_HEIGHT, tileGlyphs, orbit ? SLIVER : 0);
      frame[row][column] = tile ?? orbit;
    }

  if (size === "small") return frame;

  const tick = floor(time);
  if (mood === "happy" && state.sparkles)
    SPARKLES.forEach(([column, row, color], index) => {
      const age = (tick + index * 5) % 14;
      const char = state.time > REACTION_TICKS - 5 ? "✦" : age < 9 ? "·+✦+·"[min(4, age >> 1)] : undefined;
      if (char) frame[row][column] ??= { char, color };
    });

  if (mood === "panicked" && tick % 6 < 4) for (const column of [3, 26]) frame[1][column] ??= { char: "!", color: RED };

  return frame;
}
