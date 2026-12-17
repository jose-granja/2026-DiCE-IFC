"use client";

import { useTranslations } from "next-intl";
import { AlertTriangle } from "lucide-react";

import { missingGeoreferencing } from "@/lib/georef/logeoref";
import type { GeoreferenceView } from "@/lib/ifc/types";

/**
 * Says the file has no `IfcProjectedCRS`, no `IfcMapConversion`, or neither.
 *
 * Above the Report, Place and Points tabs rather than inside the report: the
 * values Place starts from are then the app's, not the file's, and that is
 * where it matters most to know it.
 */
export function MissingGeorefWarning({ view }: { view: GeoreferenceView }) {
  const t = useTranslations("viewer.georefPanel.missing");
  const missing = missingGeoreferencing(view);
  if (missing.length === 0) return null;

  const situation =
    missing.length === 2 ? "both" : missing[0] === "IfcProjectedCRS" ? "projectedCrs" : "mapConversion";

  return (
    <div
      role="alert"
      data-missing-georef={missing.join(" ")}
      className="border-warning/40 bg-warning/10 mx-2 mt-2 flex items-start gap-2.5 rounded border p-2.5"
    >
      <AlertTriangle className="text-warning mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="text-sm font-medium">{t("title")}</p>
        <p className="text-muted-foreground mt-0.5 text-xs">{t(situation)}</p>
      </div>
    </div>
  );
}

export default MissingGeorefWarning;
