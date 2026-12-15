import { describe, expect, it } from "vitest";

import {
  DEFAULT_RENDER_SETTINGS,
  RENDER_QUALITY_PRESETS,
  readRenderSettings,
  renderGrading,
  renderLens,
  renderQuality,
} from "../settings";

describe("readRenderSettings", () => {
  it("gives the defaults for nothing, garbage or a non-object", () => {
    for (const input of [null, undefined, 42, "x", []]) {
      expect(readRenderSettings(input)).toEqual(DEFAULT_RENDER_SETTINGS);
    }
  });

  it("keeps what is valid, clamps numbers and drops unknown choices", () => {
    const read = readRenderSettings({
      quality: "high",
      toneMapping: "filmic",
      exposureEv: 99,
      saturation: -1,
      fStop: Number.NaN,
      ground: "yes",
      depthOfField: true,
      extra: "ignored",
    });
    expect(read.quality).toBe("high");
    expect(read.toneMapping).toBe(DEFAULT_RENDER_SETTINGS.toneMapping);
    expect(read.exposureEv).toBe(3);
    expect(read.saturation).toBe(0);
    expect(read.fStop).toBe(DEFAULT_RENDER_SETTINGS.fStop);
    expect(read.ground).toBe(DEFAULT_RENDER_SETTINGS.ground);
    expect(read.depthOfField).toBe(true);
    expect(read).not.toHaveProperty("extra");
  });
});

describe("renderGrading", () => {
  it("turns stops into a linear exposure", () => {
    expect(renderGrading({ ...DEFAULT_RENDER_SETTINGS, exposureEv: 1 }).toneMappingExposure).toBe(2);
    expect(renderGrading({ ...DEFAULT_RENDER_SETTINGS, exposureEv: -2 }).toneMappingExposure).toBe(0.25);
  });

  it("is neutral by default", () => {
    const grading = renderGrading(DEFAULT_RENDER_SETTINGS);
    expect(grading).toMatchObject({ toneMappingExposure: 1, contrast: 1, saturation: 1, temperature: 0, vignette: 0, bloomIntensity: 0 });
  });
});

describe("renderQuality", () => {
  it("takes samples and bounces from the preset", () => {
    expect(renderQuality({ ...DEFAULT_RENDER_SETTINGS, quality: "draft" })).toEqual({
      maxSamples: RENDER_QUALITY_PRESETS.draft.samples,
      bounces: RENDER_QUALITY_PRESETS.draft.bounces,
    });
  });
});

describe("renderLens", () => {
  it("has no aperture without depth of field", () => {
    expect(renderLens(DEFAULT_RENDER_SETTINGS, 25).fStop).toBe(0);
  });

  it("focuses on the orbit target or on the set distance", () => {
    const on = { ...DEFAULT_RENDER_SETTINGS, depthOfField: true, fStop: 2.8 };
    expect(renderLens(on, 25)).toEqual({ fStop: 2.8, focusDistance: 25 });
    expect(renderLens({ ...on, focus: "manual", focusDistance: 7.5 }, 25)).toEqual({ fStop: 2.8, focusDistance: 7.5 });
  });
});
