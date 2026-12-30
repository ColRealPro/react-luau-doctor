import { ease, REACTION_TICKS, WIND_DOWN_TICKS, type Mood } from "./shared";

const { sin, cos, exp, abs } = Math;

export const REST_ANGLE = (Math.atan(1 / 4) * 180) / Math.PI;

export interface Pose {
  angle: number;
  x: number;
  y: number;
  squash: number;
  lookX: number;
  lookY: number;
}

function bounce(time: number, strength: number): number {
  return strength * exp(-time / 3.2) * cos(time * 1.25);
}

export function poseFor(mood: Mood, time: number): Pose {
  if (mood === "scanning")
    return {
      angle: REST_ANGLE + 9 * sin(time * 0.24),
      x: 7 * sin(time * 0.24 - 0.3),
      y: 4 * sin(time * 0.48),
      squash: 0.035 * sin(time * 0.48 + 1),
      lookX: 8 * sin(time * 0.24 + 0.8),
      lookY: 0,
    };

  if (mood === "happy") {
    const hop = time * 0.42;
    const landing = (3 * Math.PI) / 0.42;

    if (time > landing) {
      const since = time - landing;
      const ring = exp(-since / 2.2) * (1 - ease(since / (REACTION_TICKS - landing)));
      const sway = -(0.42 / 1.1) * sin(since * 1.1) * ring;
      return { angle: REST_ANGLE + 12 * sway, x: 11 * sway, y: 0, squash: 0.2 * cos(since * 1.25) * ring, lookX: 0, lookY: 0 };
    }

    const height = abs(sin(hop));
    return {
      angle: REST_ANGLE + 12 * sin(hop),
      x: 11 * sin(hop),
      y: -20 * height,
      squash: bounce(time, 0.1) + 0.2 * (1 - height) ** 3 - 0.216 * height * (1 - height),
      lookX: 0,
      lookY: 0,
    };
  }

  if (mood === "unsure") {
    const lean = ease((time - 2) / 6) - 0.6 * ease((time - 14) / 4) - 0.4 * ease((time - 20) / 6);
    return {
      angle: REST_ANGLE + 11 * lean + 1.6 * sin(time * 1.7) * lean * (1 - ease((time - 20) / 10)),
      x: 5 * lean,
      y: 4 * lean,
      squash: bounce(time, 0.1) + 0.05 * lean,
      lookX: 7 * lean,
      lookY: 4 * lean,
    };
  }

  const flinch = exp(-(time < 13 ? time : time - 13) / 2.2);
  const shake = 1 - ease((time - WIND_DOWN_TICKS) / (REACTION_TICKS - WIND_DOWN_TICKS));
  return {
    angle: REST_ANGLE + 5 * sin(time * 2.3) * shake - 7 * flinch,
    x: 3.5 * sin(time * 3.1) * shake,
    y: -9 * flinch + 1.5 * sin(time * 2.6) * shake,
    squash: bounce(time, 0.14) - 0.13 * flinch + 0.02 * sin(time * 4) * shake,
    lookX: 0,
    lookY: 0,
  };
}

export const RESTING: Pose = { angle: REST_ANGLE, x: 0, y: 0, squash: 0, lookX: 0, lookY: 0 };

export function blendPoses(from: Pose, to: Pose, amount: number): Pose {
  const blend = (key: keyof Pose): number => from[key] + (to[key] - from[key]) * amount;
  return {
    angle: blend("angle"),
    x: blend("x"),
    y: blend("y"),
    squash: blend("squash"),
    lookX: blend("lookX"),
    lookY: blend("lookY"),
  };
}
