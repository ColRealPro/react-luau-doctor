export type Mood = "scanning" | "happy" | "unsure" | "panicked";
export type NucleusSize = "big" | "small";

export type Glyphs = "sextants" | "quadrants";

export interface Cell {
  char: string;
  color: number;
  background?: number;
  reversed?: boolean;
}

export type Frame = Array<Array<Cell | undefined>>;

export interface SizeSpec {
  columns: number;
  rows: number;
  orbitLengths: [number, number, number];
  orbitWidth: number;
  squiggle: { end: number; height: number; waves: number };
  electron: number;
  fragment: number;
  tile: number;
  motion: number;
  turn: number;
}

export const SIZES: Record<NucleusSize, SizeSpec> = {
  big: {
    columns: 30,
    rows: 14,
    orbitLengths: [26.5, 28.5, 28.5],
    orbitWidth: 12,
    squiggle: { end: 59, height: 3.8, waves: 2.2 },
    electron: 2.1,
    fragment: 16,
    tile: 87.1,
    motion: 1,
    turn: 1,
  },
  small: {
    columns: 22,
    rows: 10,
    orbitLengths: [18.5, 20.5, 20.5],
    orbitWidth: 8.7,
    squiggle: { end: 43, height: 2.8, waves: 2 },
    electron: 1.5,
    fragment: 12,
    tile: 69.5,
    motion: 0.75,
    turn: 0.7,
  },
};

export function nucleusDimensions(size: NucleusSize): { columns: number; rows: number } {
  const { columns, rows } = SIZES[size];
  return { columns, rows };
}

export const CYAN = 0x61dafb;
export const GREEN = 0x4ade80;
export const YELLOW = 0xffc93c;
export const PINK = 0xff9db5;
export const RED = 0xff4b4b;
export const WHITE = 0xf4f6ff;

export const CELL_WIDTH = 12;
export const CELL_HEIGHT = 24;
export const BLOCK_WIDTH = CELL_WIDTH / 2;
export const BLOCK_ROWS: Record<Glyphs, number> = { sextants: 3, quadrants: 2 };

export const QUADRANTS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";

export const SHARED_SEXTANTS = new Map([
  [0, " "],
  [21, "▌"],
  [42, "▐"],
  [63, "█"],
]);

export function blockCharacter(bits: number, glyphs: Glyphs): string {
  if (glyphs === "quadrants") return QUADRANTS[bits];
  return SHARED_SEXTANTS.get(bits) ?? String.fromCodePoint(0x1fb00 + bits - 1 - (bits > 21 ? 1 : 0) - (bits > 42 ? 1 : 0));
}

export const REACTION_TICKS = 30;

export const WIND_DOWN_TICKS = 19;
export const TURN_TICKS = 3;

export const TAU = Math.PI * 2;
const { max, min, round } = Math;

export function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function modulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

export function ease(value: number): number {
  const clamped = max(0, min(1, value));
  return clamped * clamped * (3 - 2 * clamped);
}

export function mix(from: number, to: number, amount: number): number {
  const channel = (shift: number): number => {
    const start = (from >> shift) & 255;
    return round(start + (((to >> shift) & 255) - start) * amount) << shift;
  };
  return channel(16) | channel(8) | channel(0);
}

export function windDown(time: number): number {
  if (time <= WIND_DOWN_TICKS) return time;
  const length = REACTION_TICKS - WIND_DOWN_TICKS;
  const progress = min(1, (time - WIND_DOWN_TICKS) / length);
  return WIND_DOWN_TICKS + length * (progress - progress ** 2 / 2);
}
