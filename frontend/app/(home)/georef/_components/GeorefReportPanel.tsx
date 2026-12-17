"use client";

import { useTranslations } from "next-intl";
import { AlertTriangle, CheckCircle2, XCircle } from "lucide-react";

import type { GeoreferenceView, MapConversionView, ProjectedCrsView } from "@/lib/ifc/types";
import { findVerticalCrs, useCrsIndex } from "@/lib/georef/crs-index";
import {
  gradeGeoreferencing,
  mapUnitProblem,
  parseEpsgCode,
  resolveEpsgCode,
  siteDisagreement,
} from "@/lib/georef/logeoref";
import { gridRotation, isSupportedCrs } from "@/lib/georef/transform";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const LEVEL_TONE: Record<number, string> = {
  0: "border-destructive/40 text-destructive",
  20: "border-warning/40 text-warning",
  30: "border-warning/40 text-warning",
  40: "border-warning/40 text-warning",
  50: "border-success/40 text-success",
};

/**
 * The LoGeoRef report.
 *
 * Every check that is not a pass carries a remedy, because "IfcMapConversion:
 * fail" tells a modeller nothing they can act on. The level is shown as a
 * number *and* a sentence: LoGeoRef numbers are jargon outside the small group
 * of people who already know them.
 */
export function GeorefReportPanel({ view }: { view: GeoreferenceView }) {
  const t = useTranslations("viewer.georefPanel.reportPanel");
  const report = gradeGeoreferencing(view);
  const verticalDatum = view.projectedCRS?.verticalDatum?.trim() || undefined;
  // Projecting the map conversion needs the full EPSG index when the model's
  // CRS is not one of the curated systems.
  const declared = resolveEpsgCode(view.projectedCRS?.name);
  const needsIndex = declared !== null && !isSupportedCrs(declared);
  const ready = useCrsIndex(/^EPSG:\d{4,6}$/i.test(verticalDatum ?? "") || needsIndex);
  const disagreement = siteDisagreement(view);
  const unitProblem = mapUnitProblem(view);
  const verticalName = ready && verticalDatum ? findVerticalCrs(verticalDatum)?.name : undefined;

  return (
    <div className="flex flex-col">
      <div className="flex items-start gap-3 border-b p-3">
        <Badge
          variant="outline"
          className={cn("shrink-0 font-mono text-sm", LEVEL_TONE[report.level])}
        >
          {t("logeoref", { level: report.level })}
        </Badge>
        <div className="min-w-0">
          <p className="text-sm font-medium">{t(`levels.${report.level}`)}</p>
          {!report.isMappable && (
            <p className="text-muted-foreground mt-0.5 text-xs">
              {t("notMappableHint")}
            </p>
          )}
        </div>
      </div>

      <ul className="divide-y">
        {report.checks.map((check) => (
          <li key={check.id} className="flex items-start gap-2.5 px-3 py-2.5">
            <StatusIcon
              status={check.id === "projected-crs" && check.status === "pass" && unitProblem ? "warn" : check.status}
            />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
                {check.label}
                <span className="text-muted-foreground font-mono text-[11px]">
                  {t("logeoref", { level: check.level })}
                </span>
              </p>
              {/* A passing entity with its attributes listed needs no sentence repeating them. */}
              {!(check.status === "pass" && LISTED_CHECKS.has(check.id)) && (
                <p className="text-muted-foreground mt-0.5 text-xs">
                  {check.key && t.has(`checks.${check.key}.detail`)
                    ? t(`checks.${check.key}.detail`, check.params)
                    : check.detail}
                </p>
              )}
              {check.id === "map-conversion" && view.mapConversion && (
                <MapConversionAttributes conversion={view.mapConversion} />
              )}
              {check.id === "projected-crs" && view.projectedCRS && (
                <ProjectedCrsAttributes crs={view.projectedCRS} />
              )}
              {check.id === "projected-crs" && unitProblem && (
                <div className="mt-1 text-xs" data-map-unit-warning={unitProblem.kind}>
                  <p className="text-warning">
                    {t(`mapUnit.${unitProblem.kind}`, {
                      unit: unitProblem.kind === "other" ? unitProblem.unit : "",
                    })}
                  </p>
                  <p className="text-muted-foreground mt-1 italic">{t("mapUnit.remedy")}</p>
                </div>
              )}
              {check.remedy && (
                <p className="text-muted-foreground mt-1 text-xs italic">
                  {check.key && t.has(`checks.${check.key}.remedy`)
                    ? t(`checks.${check.key}.remedy`, check.params)
                    : check.remedy}
                </p>
              )}
            </div>
          </li>
        ))}
        <li
          className="flex items-start gap-2.5 px-3 py-2.5"
          data-vertical-datum-report
          data-filled={Boolean(verticalDatum)}
        >
          <StatusIcon status={verticalDatum ? "pass" : "warn"} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t("verticalDatum")}</p>
            <p className="text-muted-foreground mt-0.5 text-xs">
              {verticalDatum
                ? verticalName
                  ? `${verticalDatum} — ${verticalName}`
                  : verticalDatum
                : t("verticalDatumNotSet")}
            </p>
          </div>
        </li>
        {disagreement && (
          <li className="flex items-start gap-2.5 px-3 py-2.5" data-site-disagreement>
            <StatusIcon status="warn" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t("siteDisagreement")}</p>
              <p className="text-muted-foreground mt-0.5 text-xs">
                {t("siteDisagreementDetail", {
                  metres: Math.round(disagreement.metres),
                  direction: compass(disagreement.bearingDegrees),
                })}
              </p>
            </div>
          </li>
        )}
      </ul>
    </div>
  );
}

/** Checks whose entity is shown attribute by attribute. */
const LISTED_CHECKS = new Set(["map-conversion", "projected-crs"]);

/**
 * The map conversion's attributes by their IFC names, and the angle its two
 * rotation components make — nobody reads (0.98, 0.17) as 10°. The last three
 * are optional: one the file leaves out shows IFC's default marked as not set,
 * never as if it had been written.
 */
function MapConversionAttributes({ conversion }: { conversion: MapConversionView }) {
  const t = useTranslations("viewer.georefPanel.reportPanel.attributes");
  // Rounded to fit the narrow panel on one line; the exact value is the tooltip.
  const length = (label: string, value: number): AttributeRow => [label, value.toFixed(3), String(value)];
  const optional = (label: string, value: number | undefined, fallback: number): AttributeRow =>
    value === undefined
      ? [label, t("default", { value: fallback })]
      : [label, String(Number(value.toFixed(10))), String(value)];

  return (
    <>
      <AttributeList
        entity="IfcMapConversion"
        rows={[
          length("Eastings", conversion.eastings),
          length("Northings", conversion.northings),
          length("OrthogonalHeight", conversion.orthogonalHeight),
          optional("XAxisAbscissa", conversion.xAxisAbscissa, 1),
          optional("XAxisOrdinate", conversion.xAxisOrdinate, 0),
          [t("rotation"), `${gridRotation(conversion).degrees.toFixed(4)}°`],
          optional("Scale", conversion.scale, 1),
        ]}
      />
      <p className="text-muted-foreground mt-1 text-[11px]">{t("rotationHint")}</p>
    </>
  );
}

/** The projected CRS's attributes by their IFC names. */
function ProjectedCrsAttributes({ crs }: { crs: ProjectedCrsView }) {
  const t = useTranslations("viewer.georefPanel.reportPanel.attributes");
  const text = (label: string, value: string | undefined): AttributeRow => [label, value?.trim() || t("notSet")];
  // Only when the name does not already spell the code out.
  const recognised = parseEpsgCode(crs.name) === null ? resolveEpsgCode(crs.name) : null;

  return (
    <AttributeList
      entity="IfcProjectedCRS"
      rows={[
        text("Name", crs.name),
        ...(recognised === null ? [] : [["EPSG", String(recognised)] satisfies AttributeRow]),
        text("Description", crs.description),
        text("GeodeticDatum", crs.geodeticDatum),
        text("VerticalDatum", crs.verticalDatum),
        text("MapProjection", crs.mapProjection),
        text("MapZone", crs.mapZone),
        text("MapUnit", crs.mapUnitResolved === false ? t("notRecognised") : crs.mapUnit),
      ]}
    />
  );
}

type AttributeRow = [label: string, value: string, exact?: string];

function AttributeList({ entity, rows }: { entity: string; rows: AttributeRow[] }) {
  return (
    <dl
      className="text-muted-foreground mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs"
      data-attributes={entity}
    >
      {rows.map(([label, value, exact]) => (
        <div key={label} className="contents">
          <dt>{label}</dt>
          <dd className="text-right break-words tabular-nums" title={exact}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
const compass = (degrees: number) => COMPASS[Math.round(degrees / 45) % 8];

function StatusIcon({ status }: { status: "pass" | "fail" | "warn" }) {
  const t = useTranslations("viewer.georefPanel.reportPanel");
  if (status === "pass") {
    return <CheckCircle2 className="text-success mt-0.5 h-4 w-4 shrink-0" aria-label={t("pass")} />;
  }
  if (status === "warn") {
    return <AlertTriangle className="text-warning mt-0.5 h-4 w-4 shrink-0" aria-label={t("warning")} />;
  }
  return <XCircle className="text-destructive mt-0.5 h-4 w-4 shrink-0" aria-label={t("fail")} />;
}

export default GeorefReportPanel;
