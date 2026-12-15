/**
 * Render's own settings (Display → Render → settings): what the path tracer
 * traces and how its image is graded. Pure — no MuTracer, no store — so the
 * controls, the saved copy and the session agree on one checked shape.
 *
 * Two kinds of change, and the session treats them differently:
 *   - **grading** (tone mapping, exposure, contrast, saturation, white
 *     balance, vignette, bloom) is applied when the image is composed: the
 *     samples already traced are kept and the picture changes at once;
 *   - everything else changes what a ray sees, so tracing starts again.
 */

export const RENDER_QUALITIES = ["draft", "standard", "high", "final"] as const;
export type RenderQuality = (typeof RENDER_QUALITIES)[number];

export const RENDER_TONE_MAPPINGS = ["agx", "aces", "reinhard", "linear"] as const;
export type RenderToneMapping = (typeof RENDER_TONE_MAPPINGS)[number];

/** `lighting`: the sky of Display → Lighting's light conditions. `hdri`: an image the user opened. */
export const RENDER_ENVIRONMENTS = ["lighting", "hdri"] as const;
export type RenderEnvironment = (typeof RENDER_ENVIRONMENTS)[number];

/** `lighting`: the sun of Display → Lighting. `manual`: its own. `off`: environment only. */
export const RENDER_SUNS = ["lighting", "manual", "off"] as const;
export type RenderSun = (typeof RENDER_SUNS)[number];

/** `viewer`: the viewport's backdrop colour. `environment`: the sky or HDRI itself. `transparent`: none (PNGs keep the alpha). */
export const RENDER_BACKGROUNDS = ["viewer", "environment", "transparent"] as const;
export type RenderBackground = (typeof RENDER_BACKGROUNDS)[number];

/** `target`: the orbit target. `manual`: a distance, typed or picked on the model. */
export const RENDER_FOCUSES = ["target", "manual"] as const;
export type RenderFocus = (typeof RENDER_FOCUSES)[number];

export type RenderSettings = {
  quality: RenderQuality;
  toneMapping: RenderToneMapping;
  /** Exposure compensation in stops; 0 is neutral. */
  exposureEv: number;
  contrast: number;
  saturation: number;
  /** White balance: −1 cooler … +1 warmer. */
  temperature: number;
  vignette: number;
  bloom: number;
  environment: RenderEnvironment;
  environmentStrength: number;
  /** The HDRI turned about the vertical, degrees. */
  environmentRotation: number;
  sun: RenderSun;
  /** Manual sun, as Display's hand-set sun: degrees round the vertical from +Z toward +X, and above the horizon. */
  sunAzimuth: number;
  sunElevation: number;
  sunStrength: number;
  background: RenderBackground;
  /** An invisible ground under the models that shows their shadows. */
  ground: boolean;
  depthOfField: boolean;
  fStop: number;
  focus: RenderFocus;
  /** Metres from the camera. */
  focusDistance: number;
};

/**
 * Samples to the finished image and light bounces, per quality. The denoiser
 * runs on every one, so Draft is already smooth; more samples and bounces
 * resolve glass, soft shadows and light carried between surfaces.
 */
export const RENDER_QUALITY_PRESETS: Record<RenderQuality, { samples: number; bounces: number }> = {
  draft: { samples: 32, bounces: 3 },
  standard: { samples: 128, bounces: 5 },
  high: { samples: 512, bounces: 8 },
  final: { samples: 2048, bounces: 12 },
};

type Range = { min: number; max: number; step: number };

export const RENDER_RANGES = {
  exposureEv: { min: -3, max: 3, step: 0.1 },
  contrast: { min: 0.5, max: 1.5, step: 0.05 },
  saturation: { min: 0, max: 2, step: 0.05 },
  temperature: { min: -1, max: 1, step: 0.05 },
  vignette: { min: 0, max: 1, step: 0.05 },
  bloom: { min: 0, max: 1, step: 0.05 },
  environmentStrength: { min: 0, max: 4, step: 0.05 },
  environmentRotation: { min: 0, max: 355, step: 5 },
  sunAzimuth: { min: 0, max: 355, step: 5 },
  sunElevation: { min: 1, max: 90, step: 1 },
  sunStrength: { min: 0, max: 4, step: 0.05 },
  fStop: { min: 1.4, max: 22, step: 0.1 },
  focusDistance: { min: 0.1, max: 10_000, step: 0.1 },
} as const satisfies Partial<Record<keyof RenderSettings, Range>>;

export const DEFAULT_RENDER_SETTINGS: Readonly<RenderSettings> = Object.freeze({
  quality: "standard",
  toneMapping: "agx",
  exposureEv: 0,
  contrast: 1,
  saturation: 1,
  temperature: 0,
  vignette: 0,
  bloom: 0,
  environment: "lighting",
  environmentStrength: 1,
  environmentRotation: 0,
  sun: "lighting",
  sunAzimuth: 225,
  sunElevation: 35,
  sunStrength: 1,
  background: "viewer",
  ground: true,
  depthOfField: false,
  fStop: 5.6,
  focus: "target",
  focusDistance: 10,
});

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;

const within = (value: unknown, range: Range, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(range.max, Math.max(range.min, value)) : fallback;

const flag = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);

/**
 * Anything — a saved copy from an older version, a hand-edited one, garbage —
 * to complete settings in range. What cannot be read takes its default.
 */
export function readRenderSettings(input: unknown): RenderSettings {
  const raw = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  const d = DEFAULT_RENDER_SETTINGS;
  const r = RENDER_RANGES;
  return {
    quality: oneOf(raw.quality, RENDER_QUALITIES, d.quality),
    toneMapping: oneOf(raw.toneMapping, RENDER_TONE_MAPPINGS, d.toneMapping),
    exposureEv: within(raw.exposureEv, r.exposureEv, d.exposureEv),
    contrast: within(raw.contrast, r.contrast, d.contrast),
    saturation: within(raw.saturation, r.saturation, d.saturation),
    temperature: within(raw.temperature, r.temperature, d.temperature),
    vignette: within(raw.vignette, r.vignette, d.vignette),
    bloom: within(raw.bloom, r.bloom, d.bloom),
    environment: oneOf(raw.environment, RENDER_ENVIRONMENTS, d.environment),
    environmentStrength: within(raw.environmentStrength, r.environmentStrength, d.environmentStrength),
    environmentRotation: within(raw.environmentRotation, r.environmentRotation, d.environmentRotation),
    sun: oneOf(raw.sun, RENDER_SUNS, d.sun),
    sunAzimuth: within(raw.sunAzimuth, r.sunAzimuth, d.sunAzimuth),
    sunElevation: within(raw.sunElevation, r.sunElevation, d.sunElevation),
    sunStrength: within(raw.sunStrength, r.sunStrength, d.sunStrength),
    background: oneOf(raw.background, RENDER_BACKGROUNDS, d.background),
    ground: flag(raw.ground, d.ground),
    depthOfField: flag(raw.depthOfField, d.depthOfField),
    fStop: within(raw.fStop, r.fStop, d.fStop),
    focus: oneOf(raw.focus, RENDER_FOCUSES, d.focus),
    focusDistance: within(raw.focusDistance, r.focusDistance, d.focusDistance),
  };
}

/** MuTracer `Display` values: applied at composition, with no new samples. */
export function renderGrading(settings: RenderSettings) {
  return {
    toneMapping: settings.toneMapping,
    toneMappingExposure: 2 ** settings.exposureEv,
    contrast: settings.contrast,
    saturation: settings.saturation,
    temperature: settings.temperature,
    vignette: settings.vignette,
    bloomIntensity: settings.bloom * 0.3,
    bloomThreshold: 1,
  };
}

/** MuTracer `Render` values for the final image. */
export function renderQuality(settings: RenderSettings) {
  const preset = RENDER_QUALITY_PRESETS[settings.quality];
  return { maxSamples: preset.samples, bounces: preset.bounces };
}

/**
 * The camera's lens: no depth of field is an f-stop of 0. `targetDistance` is
 * the orbit target's distance, in metres.
 */
export function renderLens(settings: RenderSettings, targetDistance: number) {
  if (!settings.depthOfField) return { fStop: 0, focusDistance: Math.max(0.1, targetDistance) };
  const distance = settings.focus === "target" ? targetDistance : settings.focusDistance;
  return {
    fStop: settings.fStop,
    focusDistance: within(distance, RENDER_RANGES.focusDistance, DEFAULT_RENDER_SETTINGS.focusDistance),
  };
}
