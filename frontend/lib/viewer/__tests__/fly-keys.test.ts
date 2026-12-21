// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { FLY_FAST, FLY_MIN_SPEED, flyKeyFor, flySpeed, flyStep, keyBelongsToTarget, type FlyKey } from "../fly-keys";
import type { Vec3 } from "@/lib/ifc/types";

const key = (code: string, mods: Partial<{ ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) =>
  flyKeyFor({ code, ctrlKey: false, altKey: false, metaKey: false, ...mods });

const close = (actual: Vec3, expected: Vec3) =>
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 9));

describe("flyKeyFor", () => {
  it("reads W A S D Q E by their place on the keyboard", () => {
    expect(["KeyW", "KeyS", "KeyA", "KeyD", "KeyQ", "KeyE"].map((code) => key(code))).toEqual([
      "forward", "back", "left", "right", "down", "up",
    ]);
    expect(key("KeyZ")).toBeNull();
    expect(key("ArrowUp")).toBeNull();
  });

  it("leaves shortcuts alone", () => {
    expect(key("KeyS", { ctrlKey: true })).toBeNull();
    expect(key("KeyW", { metaKey: true })).toBeNull();
    expect(key("KeyD", { altKey: true })).toBeNull();
  });
});

describe("keyBelongsToTarget", () => {
  it("gives fields, menus, trees and dialogs their own keys", () => {
    document.body.innerHTML = `
      <input id="field" />
      <textarea id="area"></textarea>
      <div role="menu"><div role="menuitem" id="item">x</div></div>
      <ul role="tree"><li role="treeitem" id="node">x</li></ul>
      <div role="dialog"><button id="inDialog">x</button></div>
      <button id="plain">x</button>
      <canvas id="canvas"></canvas>`;
    const by = (id: string) => document.getElementById(id);
    for (const id of ["field", "area", "item", "node", "inDialog"]) expect(keyBelongsToTarget(by(id))).toBe(true);
    for (const id of ["plain", "canvas"]) expect(keyBelongsToTarget(by(id))).toBe(false);
    expect(keyBelongsToTarget(document.body)).toBe(false);
    expect(keyBelongsToTarget(window)).toBe(false);
    expect(keyBelongsToTarget(null)).toBe(false);
  });
});

describe("flySpeed", () => {
  it("goes with the distance to the target, never stops, and Shift is faster", () => {
    expect(flySpeed(10, false)).toBeGreaterThan(flySpeed(1, false));
    expect(flySpeed(0, false)).toBe(FLY_MIN_SPEED);
    expect(flySpeed(10, true)).toBeCloseTo(flySpeed(10, false) * FLY_FAST);
  });
});

describe("flyStep", () => {
  const keys = (...names: FlyKey[]) => new Set(names);
  // Looking along −Z (north), level.
  const north: Vec3 = [0, 0, -1];

  it("moves where the camera looks, by speed × time", () => {
    close(flyStep(keys("forward"), north, 2, 0.5), [0, 0, -1]);
    close(flyStep(keys("back"), north, 2, 0.5), [0, 0, 1]);
  });

  it("follows the view down a slope, as flying does", () => {
    const down: Vec3 = [0, -Math.SQRT1_2, -Math.SQRT1_2];
    close(flyStep(keys("forward"), down, 1, 1), down);
  });

  it("strafes along the horizon, whatever the pitch", () => {
    close(flyStep(keys("right"), north, 1, 1), [1, 0, 0]);
    close(flyStep(keys("left"), north, 1, 1), [-1, 0, 0]);
    const pitched: Vec3 = [0, -0.6, -0.8];
    close(flyStep(keys("right"), pitched, 1, 1), [1, 0, 0]);
  });

  it("goes down and up the world's vertical", () => {
    close(flyStep(keys("up"), north, 1, 1), [0, 1, 0]);
    close(flyStep(keys("down"), north, 1, 1), [0, -1, 0]);
  });

  it("is no faster on a diagonal", () => {
    const step = flyStep(keys("forward", "right"), north, 1, 1);
    expect(Math.hypot(...step)).toBeCloseTo(1);
  });

  it("does nothing for opposite keys, no time, or a sideways step looking straight down", () => {
    close(flyStep(keys("forward", "back"), north, 1, 1), [0, 0, 0]);
    close(flyStep(keys("forward"), north, 1, 0), [0, 0, 0]);
    close(flyStep(keys("right"), [0, -1, 0], 1, 1), [0, 0, 0]);
  });
});
