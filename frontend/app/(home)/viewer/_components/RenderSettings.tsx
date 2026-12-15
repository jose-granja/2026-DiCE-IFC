"use client";

import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Crosshair, Download, ImageUp, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { getActivePathTrace } from "@/lib/viewer/path-trace/active";
import { HdriError, readHdri } from "@/lib/viewer/path-trace/hdri";
import {
  RENDER_BACKGROUNDS,
  RENDER_ENVIRONMENTS,
  RENDER_FOCUSES,
  RENDER_QUALITIES,
  RENDER_QUALITY_PRESETS,
  RENDER_RANGES,
  RENDER_SUNS,
  RENDER_TONE_MAPPINGS,
  type RenderSettings as Settings,
} from "@/lib/viewer/path-trace/settings";
import { useRenderSettingsStore } from "@/lib/viewer/path-trace/settings-store";
import { usePathTraceStore } from "@/lib/viewer/path-trace/store";
import { getActiveRenderer } from "@/lib/viewer/active-renderer";
import type { CameraProjection } from "@/lib/viewer/camera";

type NumberKey = keyof typeof RENDER_RANGES;

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="space-y-2.5">
      <h4 className="text-muted-foreground text-[11px] font-semibold uppercase tracking-wide">{title}</h4>
      {children}
    </div>
  );
}

function Choice<T extends string>({
  label, value, options, optionLabel, onChange, name,
}: {
  label: string;
  value: T;
  options: readonly T[];
  optionLabel: (option: T) => string;
  onChange: (value: T) => void;
  name: string;
}) {
  return (
    <label className="flex items-center justify-between gap-3 text-sm">
      {label}
      <select
        className="border-input bg-background h-8 max-w-40 rounded-md border px-2 text-sm"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
        data-render-setting={name}
      >
        {options.map((option) => <option key={option} value={option}>{optionLabel(option)}</option>)}
      </select>
    </label>
  );
}

/** The viewer camera's projection, followed as it changes (depth of field needs a perspective). */
function useProjection(): CameraProjection {
  return useSyncExternalStore(
    (changed) => {
      const stop = getActiveRenderer()?.onProjectionChange(changed);
      return () => void stop?.();
    },
    () => getActiveRenderer()?.projection ?? "perspective",
    () => "perspective",
  );
}

/**
 * Render's own controls, as ifclite.com's Render panel offers them: quality,
 * grading, environment (the light conditions' sky or an HDRI), sun,
 * background, a shadow ground and depth of field. Grading changes the image
 * at once; the rest starts the trace again. Kept in this browser
 * (`settings-store.ts`); "Reset" puts the defaults back.
 */
export function RenderSettings() {
  const t = useTranslations("viewer.displaySettings.renderSettings");
  const settings = useRenderSettingsStore((s) => s.settings);
  const hdri = useRenderSettingsStore((s) => s.hdri);
  const pickingFocus = useRenderSettingsStore((s) => s.pickingFocus);
  const store = useRenderSettingsStore.getState();
  const status = usePathTraceStore((s) => s.status);
  const projection = useProjection();
  const hdriInput = useRef<HTMLInputElement>(null);
  const [opening, setOpening] = useState(false);
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<Settings>) => store.set(patch);

  const slider = (key: NumberKey, label: string, format: (value: number) => string, disabled = false) => {
    const range = RENDER_RANGES[key];
    return (
      <div className="space-y-1.5" key={key}>
        <div className="flex items-center justify-between">
          <span className="text-sm">{label}</span>
          <span className="text-muted-foreground text-xs tabular-nums">{format(settings[key])}</span>
        </div>
        <Slider
          aria-label={label}
          min={range.min}
          max={range.max}
          step={range.step}
          value={[settings[key]]}
          disabled={disabled}
          onValueChange={([value]) => set({ [key]: value } as Partial<Settings>)}
          data-render-setting={key}
        />
      </div>
    );
  };
  const signed = (digits: number) => (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
  const times = (value: number) => `${value.toFixed(2)}×`;
  const degrees = (value: number) => `${Math.round(value)}°`;

  const openHdri = async (file: File | undefined) => {
    if (!file) return;
    setOpening(true);
    try {
      store.setHdri(await readHdri(file));
      set({ environment: "hdri" });
    } catch (error) {
      toast.error(t(error instanceof HdriError && error.reason === "tooLarge" ? "hdriTooLarge" : "hdriUnreadable"));
    } finally {
      setOpening(false);
      if (hdriInput.current) hdriInput.current.value = "";
    }
  };

  const savePng = async () => {
    const session = getActivePathTrace();
    if (!session) return;
    setSaving(true);
    try {
      const blob = await session.toPng();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
      link.href = url;
      link.download = `render-${stamp}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      toast.error(t("saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const orthographic = projection === "orthographic";
  const tracing = status !== "starting" && status !== "error" && status !== "off";

  return (
    <div className="space-y-4 rounded-md border p-3" data-render-settings>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="xs"
          className="flex-1"
          onClick={savePng}
          disabled={!tracing || saving}
          data-render-save-png
        >
          <Download className="h-3.5 w-3.5" aria-hidden />
          {t("savePng")}
        </Button>
        <Button variant="ghost" size="xs" onClick={() => store.reset()}>
          {t("reset")}
        </Button>
      </div>

      <Group title={t("qualityHeading")}>
        <Choice
          name="quality"
          label={t("qualityLabel")}
          value={settings.quality}
          options={RENDER_QUALITIES}
          optionLabel={(q) => t(`quality.${q}`)}
          onChange={(quality) => set({ quality })}
        />
        <p className="text-muted-foreground text-xs" data-render-quality-hint>
          {t("qualityHint", RENDER_QUALITY_PRESETS[settings.quality])}
        </p>
      </Group>

      <Group title={t("imageHeading")}>
        <Choice
          name="toneMapping"
          label={t("toneMappingLabel")}
          value={settings.toneMapping}
          options={RENDER_TONE_MAPPINGS}
          optionLabel={(m) => t(`toneMapping.${m}`)}
          onChange={(toneMapping) => set({ toneMapping })}
        />
        {slider("exposureEv", t("exposureLabel"), (v) => `${signed(1)(v)} EV`)}
        {slider("contrast", t("contrastLabel"), times)}
        {slider("saturation", t("saturationLabel"), times)}
        {slider("temperature", t("temperatureLabel"), signed(2))}
        {slider("vignette", t("vignetteLabel"), (v) => v.toFixed(2))}
        {slider("bloom", t("bloomLabel"), (v) => v.toFixed(2))}
      </Group>

      <Group title={t("environmentHeading")}>
        <Choice
          name="environment"
          label={t("environmentLabel")}
          value={settings.environment}
          options={RENDER_ENVIRONMENTS}
          optionLabel={(e) => t(`environment.${e}`)}
          onChange={(environment) => {
            if (environment === "hdri" && !hdri) hdriInput.current?.click();
            else set({ environment });
          }}
        />
        <input
          ref={hdriInput}
          type="file"
          accept=".hdr"
          className="hidden"
          onChange={(event) => openHdri(event.target.files?.[0])}
          data-render-hdri-input
        />
        {settings.environment === "hdri" && (
          <div className="flex items-center gap-1.5 text-xs">
            <span className="min-w-0 flex-1 truncate" title={hdri?.name} data-render-hdri-name>
              {hdri ? hdri.name : t("hdriNone")}
            </span>
            <Button variant="outline" size="xs" onClick={() => hdriInput.current?.click()} disabled={opening}>
              <ImageUp className="h-3.5 w-3.5" aria-hidden />
              {t(opening ? "hdriOpening" : "hdriOpen")}
            </Button>
            {hdri && (
              <Button
                variant="ghost"
                size="xs"
                aria-label={t("hdriRemove")}
                title={t("hdriRemove")}
                onClick={() => {
                  store.setHdri(null);
                  set({ environment: "lighting" });
                }}
              >
                <X className="h-3.5 w-3.5" aria-hidden />
              </Button>
            )}
          </div>
        )}
        {settings.environment === "hdri" && hdri && slider("environmentRotation", t("environmentRotationLabel"), degrees)}
        {slider("environmentStrength", t("environmentStrengthLabel"), times)}
        <p className="text-muted-foreground text-xs">{t("environmentHint")}</p>
      </Group>

      <Group title={t("sunHeading")}>
        <Choice
          name="sun"
          label={t("sunLabel")}
          value={settings.sun}
          options={RENDER_SUNS}
          optionLabel={(s) => t(`sun.${s}`)}
          onChange={(sun) => set({ sun })}
        />
        {settings.sun === "manual" && (
          <>
            {slider("sunAzimuth", t("sunAzimuthLabel"), degrees)}
            {slider("sunElevation", t("sunElevationLabel"), degrees)}
          </>
        )}
        {settings.sun !== "off" && slider("sunStrength", t("sunStrengthLabel"), times)}
      </Group>

      <Group title={t("sceneHeading")}>
        <Choice
          name="background"
          label={t("backgroundLabel")}
          value={settings.background}
          options={RENDER_BACKGROUNDS}
          optionLabel={(b) => t(`background.${b}`)}
          onChange={(background) => set({ background })}
        />
        <div className="flex items-center justify-between">
          <span className="text-sm">{t("groundLabel")}</span>
          <Switch
            aria-label={t("groundLabel")}
            checked={settings.ground}
            onCheckedChange={(ground) => set({ ground })}
            data-render-setting="ground"
          />
        </div>
      </Group>

      <Group title={t("cameraHeading")}>
        <div className="flex items-center justify-between">
          <span className="text-sm">{t("depthOfFieldLabel")}</span>
          <Switch
            aria-label={t("depthOfFieldLabel")}
            checked={settings.depthOfField && !orthographic}
            disabled={orthographic}
            onCheckedChange={(depthOfField) => set({ depthOfField })}
            data-render-setting="depthOfField"
          />
        </div>
        {orthographic && <p className="text-muted-foreground text-xs">{t("depthOfFieldOrthographic")}</p>}
        {settings.depthOfField && !orthographic && (
          <>
            {slider("fStop", t("fStopLabel"), (v) => `f/${v.toFixed(1)}`)}
            <Choice
              name="focus"
              label={t("focusLabel")}
              value={settings.focus}
              options={RENDER_FOCUSES}
              optionLabel={(f) => t(`focus.${f}`)}
              onChange={(focus) => set({ focus })}
            />
            {settings.focus === "manual" && (
              <label className="flex items-center justify-between gap-3 text-sm">
                {t("focusDistanceLabel")}
                <span className="flex items-center gap-1">
                  <input
                    type="number"
                    className="border-input bg-background h-8 w-24 rounded-md border px-2 text-right text-sm tabular-nums"
                    min={RENDER_RANGES.focusDistance.min}
                    max={RENDER_RANGES.focusDistance.max}
                    step={RENDER_RANGES.focusDistance.step}
                    value={settings.focusDistance}
                    onChange={(event) => {
                      const value = event.target.valueAsNumber;
                      if (Number.isFinite(value)) set({ focusDistance: value });
                    }}
                    data-render-setting="focusDistance"
                  />
                  <span className="text-muted-foreground text-xs">m</span>
                </span>
              </label>
            )}
            <Button
              variant={pickingFocus ? "secondary" : "outline"}
              size="xs"
              className="w-full"
              onClick={() => store.setPickingFocus(!pickingFocus)}
              disabled={!tracing}
              data-render-pick-focus
            >
              <Crosshair className="h-3.5 w-3.5" aria-hidden />
              {t(pickingFocus ? "focusPicking" : "focusPick")}
            </Button>
          </>
        )}
      </Group>
    </div>
  );
}

export default RenderSettings;
