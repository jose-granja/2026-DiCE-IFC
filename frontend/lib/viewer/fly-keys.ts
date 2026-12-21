/**
 * Moving through the model with the keyboard: W/S forward and back, A/D left
 * and right, Q/E down and up; Shift goes faster. The arithmetic, apart from the
 * renderer, which calls `flyStep` once a frame while a key is down.
 *
 * Keys are read by their place on the keyboard (`event.code`), as games do, so
 * the same four keys work on any layout. The camera and its orbit target move
 * together, as a pan does, so dragging still orbits about what was in front.
 */

import type { Vec3 } from "@/lib/ifc/types";

export type FlyKey = "forward" | "back" | "left" | "right" | "down" | "up";

const CODES: Record<string, FlyKey> = {
  KeyW: "forward",
  KeyS: "back",
  KeyA: "left",
  KeyD: "right",
  KeyQ: "down",
  KeyE: "up",
};

/** How much faster Shift moves. */
export const FLY_FAST = 3;

/**
 * The distance to the orbit target crossed per second: close in, slow enough
 * to stop at a door; far out, fast enough to cross the site.
 */
export const FLY_SPEED_PER_DISTANCE = 0.6;

/** The slowest speed, in metres per second, so a target at the camera still moves it. */
export const FLY_MIN_SPEED = 0.5;

/** The movement a key asks for, or null: not one of ours, or held with Ctrl, Alt or ⌘ (Ctrl+S, ⌘W). */
export function flyKeyFor(event: { code: string; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): FlyKey | null {
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  return CODES[event.code] ?? null;
}

/**
 * Widgets that use letter keys themselves: a field being typed in, and a menu,
 * list or tree whose typeahead jumps to an item by its first letter. A dialog
 * is someone else's keyboard altogether.
 */
const OWN_KEYS = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='menu']",
  "[role='menubar']",
  "[role='listbox']",
  "[role='combobox']",
  "[role='tree']",
  "[role='grid']",
  "[role='textbox']",
  "[role='dialog']",
  "[role='alertdialog']",
].join(",");

/** Whether a key pressed on `target` belongs to it rather than to the camera. */
export function keyBelongsToTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  const element = target as Element;
  if ((element as HTMLElement).isContentEditable) return true;
  return element.closest(OWN_KEYS) !== null;
}

/** Metres per second, from the distance to the orbit target. */
export function flySpeed(targetDistance: number, fast: boolean): number {
  const speed = Math.max(targetDistance * FLY_SPEED_PER_DISTANCE, FLY_MIN_SPEED);
  return fast ? speed * FLY_FAST : speed;
}

/**
 * How far to move the camera (and its target) for the keys held, over
 * `seconds`. Forward is where the camera looks; left and right are level
 * (along the horizon, so strafing never climbs); down and up are the world's
 * vertical (render +Y). Diagonals are no faster than a straight line.
 * `forward` must be unit length.
 */
export function flyStep(keys: ReadonlySet<FlyKey>, forward: Vec3, speed: number, seconds: number): Vec3 {
  const along = (keys.has("forward") ? 1 : 0) - (keys.has("back") ? 1 : 0);
  const side = (keys.has("right") ? 1 : 0) - (keys.has("left") ? 1 : 0);
  const lift = (keys.has("up") ? 1 : 0) - (keys.has("down") ? 1 : 0);

  // Right, level: forward × up, flattened. Looking straight down there is no
  // horizon to follow, so no sideways step.
  let right: Vec3 = [-forward[2], 0, forward[0]];
  const level = Math.hypot(right[0], right[2]);
  right = level > 1e-6 ? [right[0] / level, 0, right[2] / level] : [0, 0, 0];

  const move: Vec3 = [
    forward[0] * along + right[0] * side,
    forward[1] * along + lift,
    forward[2] * along + right[2] * side,
  ];
  const length = Math.hypot(move[0], move[1], move[2]);
  if (length < 1e-9 || !(seconds > 0)) return [0, 0, 0];
  const scale = (speed * seconds) / length;
  return [move[0] * scale, move[1] * scale, move[2] * scale];
}
