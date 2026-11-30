"use client";

import { useFormatter, useTranslations } from "next-intl";
import { Download, Loader2, MousePointerClick, Play, RotateCcw, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { exportGeoreference, MAX_OPENING_WIDTH, useEnvelopeStore } from "@/lib/viewer/envelope-store";
import { useViewerStore } from "@/lib/viewer/store";

import { PanelHeader } from "./PanelHeader";

/**
 * The building envelope: the model's own triangles seen from outside
 * (`lib/viewer/envelope.ts`), with openings narrower than the slider's width
 * treated as closed so the inside does not show through windows and doors.
 */
export function EnvelopePanel() {
  const t = useTranslations("viewer.envelopePanel");
  const format = useFormatter();
  const hasModels = useViewerStore((s) => s.models.length > 0);
  const select = useViewerStore((s) => s.select);
  // The frame the export is written in: the first model shown (`exportAs`).
  const reference = useViewerStore((s) => s.models.find((m) => m.visible && m.hasGeometry));

  const openingWidth = useEnvelopeStore((s) => s.openingWidth);
  const showOnly = useEnvelopeStore((s) => s.showOnly);
  const status = useEnvelopeStore((s) => s.status);
  const progress = useEnvelopeStore((s) => s.progress);
  const minShare = useEnvelopeStore((s) => s.minShare);
  const straightEdges = useEnvelopeStore((s) => s.straightEdges);
  const simplify = useEnvelopeStore((s) => s.simplify);
  const result = useEnvelopeStore((s) => s.result);
  const computedWith = useEnvelopeStore((s) => s.computedWith);
  const error = useEnvelopeStore((s) => s.error);
  const exporting = useEnvelopeStore((s) => s.exporting);
  const { setOpeningWidth, setMinShare, setStraightEdges, setSimplify, setShowOnly, compute, cancel, clear, exportAs } =
    useEnvelopeStore.getState();

  if (!hasModels) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <PanelHeader tab="envelope" />
        <p className="text-muted-foreground p-3 text-xs">{t("loadModel")}</p>
      </div>
    );
  }

  const running = status === "running";
  const metres = (value: number) =>
    value === 0
      ? t("allOpen")
      : t("metres", { value: format.number(value, { maximumFractionDigits: 2, minimumFractionDigits: 2 }) });
  const percent = (value: number) => format.number(value, { style: "percent", maximumFractionDigits: 0 });
  const stale =
    result !== null &&
    (computedWith?.openingWidth !== openingWidth ||
      computedWith?.minShare !== minShare ||
      computedWith?.straightEdges !== straightEdges ||
      computedWith?.simplify !== simplify);
  /** Releasing a slider recomputes an envelope already shown, as a section plane follows its slider. */
  const recomputeIfShown = () => {
    const state = useEnvelopeStore.getState();
    const settings = state.computedWith;
    if (
      state.result &&
      (settings?.openingWidth !== state.openingWidth ||
        settings?.minShare !== state.minShare ||
        settings?.straightEdges !== state.straightEdges ||
        settings?.simplify !== state.simplify)
    ) {
      void compute();
    }
  };

  return (
    <div className="flex h-full flex-col">
      <PanelHeader tab="envelope" busy={running}>
        {result && !running && (
          <Button variant="ghost" size="sm" className="h-7" onClick={clear}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            {t("clear")}
          </Button>
        )}
      </PanelHeader>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        <p className="text-muted-foreground text-xs">{t("intro")}</p>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm">{t("openingWidthLabel")}</span>
            <span className="text-muted-foreground text-xs tabular-nums">{metres(openingWidth)}</span>
          </div>
          <Slider
            aria-label={t("openingWidthLabel")}
            aria-valuetext={metres(openingWidth)}
            min={0}
            max={MAX_OPENING_WIDTH}
            step={0.05}
            value={[openingWidth]}
            disabled={running}
            onValueChange={([value]) => setOpeningWidth(value)}
            // Radix calls this *before* onValueChange, so the store still
            // holds the previous value: set it first.
            onValueCommit={([value]) => {
              setOpeningWidth(value);
              recomputeIfShown();
            }}
          />
          <p className="text-muted-foreground text-xs">{t("openingWidthHint")}</p>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm">{t("minShareLabel")}</span>
            <span className="text-muted-foreground text-xs tabular-nums">
              {minShare === 0 ? t("noPatches") : percent(minShare)}
            </span>
          </div>
          <Slider
            aria-label={t("minShareLabel")}
            aria-valuetext={minShare === 0 ? t("noPatches") : percent(minShare)}
            min={0}
            max={1}
            step={0.05}
            value={[minShare]}
            disabled={running}
            onValueChange={([value]) => setMinShare(value)}
            onValueCommit={([value]) => {
              setMinShare(value);
              recomputeIfShown();
            }}
          />
          <p className="text-muted-foreground text-xs">{t("minShareHint")}</p>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm">{t("straightEdges")}</span>
            <Switch
              aria-label={t("straightEdges")}
              checked={straightEdges}
              disabled={running || minShare === 0}
              onCheckedChange={(on) => {
                setStraightEdges(on);
                recomputeIfShown();
              }}
            />
          </div>
          <p className="text-muted-foreground text-xs">{t("straightEdgesHint")}</p>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm">{t("simplify")}</span>
            <Switch
              aria-label={t("simplify")}
              checked={simplify}
              disabled={running}
              onCheckedChange={(on) => {
                setSimplify(on);
                recomputeIfShown();
              }}
            />
          </div>
          <p className="text-muted-foreground text-xs">{t("simplifyHint")}</p>
        </div>

        {running ? (
          <div className="space-y-2">
            <Progress value={Math.round(progress * 100)} aria-label={t("progress")} />
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground text-xs tabular-nums">
                {t("progressValue", { percent: Math.round(progress * 100) })}
              </span>
              <Button variant="ghost" size="sm" className="h-7" onClick={cancel}>
                <X className="h-3.5 w-3.5" aria-hidden />
                {t("cancel")}
              </Button>
            </div>
          </div>
        ) : (
          <Button size="sm" className="w-full" onClick={() => void compute()}>
            <Play className="h-3.5 w-3.5" aria-hidden />
            {result ? t("recompute") : t("compute")}
          </Button>
        )}

        {error && <p className="text-destructive text-xs" role="alert">{t("error", { message: error })}</p>}

        {result && (
          <div className="space-y-3 border-t pt-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm">{t("showOnly")}</span>
              <Switch aria-label={t("showOnly")} checked={showOnly} onCheckedChange={setShowOnly} />
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-xs" data-envelope-triangles={result.triangles}>
              <dt className="text-muted-foreground">{t("triangles")}</dt>
              <dd className="tabular-nums">
                {t("ofTotal", { count: format.number(result.triangles), total: format.number(result.totalTriangles) })}
              </dd>
              <dt className="text-muted-foreground">{t("replaced")}</dt>
              <dd className="tabular-nums" data-envelope-patches={result.patchTriangles}>
                {t("replacedValue", {
                  count: format.number(result.replacedTriangles),
                  pieces: format.number(result.patchTriangles),
                })}
              </dd>
              <dt className="text-muted-foreground">{t("drawn")}</dt>
              <dd className="tabular-nums" data-envelope-drawn={result.drawnAfter}>
                {result.drawnAfter === result.drawnBefore
                  ? format.number(result.drawnAfter)
                  : t("drawnValue", { before: format.number(result.drawnBefore), after: format.number(result.drawnAfter) })}
              </dd>
              <dt className="text-muted-foreground">{t("elements")}</dt>
              <dd className="tabular-nums">{format.number(result.elements.length)}</dd>
              <dt className="text-muted-foreground">{t("computedWith")}</dt>
              <dd className="tabular-nums">{metres(computedWith?.openingWidth ?? 0)}</dd>
              <dt className="text-muted-foreground">{t("computedShare")}</dt>
              <dd className="tabular-nums">
                {computedWith?.minShare ? percent(computedWith.minShare) : t("noPatches")}
              </dd>
            </dl>
            {stale && !running && <p className="text-muted-foreground text-xs">{t("stale")}</p>}
            <Button
              variant="secondary"
              size="sm"
              className="w-full"
              disabled={result.elements.length === 0}
              onClick={() => select(result.elements)}
            >
              <MousePointerClick className="h-3.5 w-3.5" aria-hidden />
              {t("selectElements")}
            </Button>
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-2">
                {(["ifc", "glb", "cityjson", "citygml"] as const).map((format) => (
                  <Button
                    key={format}
                    variant="secondary"
                    size="sm"
                    disabled={running || exporting !== null}
                    onClick={() => void exportAs(format)}
                  >
                    {exporting === format ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <Download className="h-3.5 w-3.5" aria-hidden />
                    )}
                    {t(EXPORT_LABELS[format])}
                  </Button>
                ))}
              </div>
              <p className="text-muted-foreground text-xs">{t("exportHint")}</p>
              {reference && <ExportGeoreferenceNote georef={exportGeoreference(reference)} />}
            </div>
          </div>
        )}

        <p className="text-muted-foreground text-xs">{t("visibilityHint")}</p>
      </div>
    </div>
  );
}

export default EnvelopePanel;

const EXPORT_LABELS = {
  ifc: "exportIfc",
  glb: "exportGlb",
  cityjson: "exportCityJson",
  citygml: "exportCityGml",
} as const;

/** Where the export will say the envelope is. */
function ExportGeoreferenceNote({ georef }: { georef: ReturnType<typeof exportGeoreference> }) {
  const t = useTranslations("viewer.envelopePanel");
  if (georef.source === "none") {
    return <p className="text-muted-foreground text-xs" data-export-georef="none">{t("georefNone")}</p>;
  }
  return (
    <p className="text-muted-foreground text-xs" data-export-georef={georef.source}>
      {t(georef.source === "mapConversion" ? "georefMapConversion" : "georefSite", {
        crs: georef.georeference.crs.name,
      })}
      {georef.assumedCrs && ` ${t("georefAssumedCrs")}`}
    </p>
  );
}
