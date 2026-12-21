import { FileListSchema } from "@/config";
import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { z } from "zod";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

// Visible text of an HTML fragment (rich-text fields). Strips tags and decodes
// entities so we can count/validate the real character length, not the markup.
// Mirrors the backend's richtext.plain_text so client and server agree.
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  const withoutTags = html.replace(/<[^>]*>/g, "");
  let text = withoutTags;
  if (typeof document !== "undefined") {
    const el = document.createElement("textarea");
    el.innerHTML = withoutTags;
    text = el.value;
  } else {
    text = withoutTags
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }
  return text.trim();
}

export function toISODate(d?: Date) {
  return d ? new Date(d).toISOString().slice(0, 10) : "";
}
export function formatDateTimeInTZ(
  d?: Date | string | number,
  timeZone = "UTC"
): string {
  if (!d) return "";
  const date = d instanceof Date ? d : new Date(d);

  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);

  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find(p => p.type === type)?.value ?? "";

  return `${get("day")}-${get("month")}-${get("year")} ${get("hour")}:${get("minute")} ${timeZone}`;
}

export function isValidEmail(email: string): boolean {
  if (typeof email !== "string") return false;
  const trimmed = email.trim();

  // Overall length per RFC is max 254
  if (trimmed.length === 0 || trimmed.length > 254) return false;

  // Quick structural check
  const basic = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!basic.test(trimmed)) return false;

  const [local, domain] = trimmed.split("@");
  if (!local || !domain) return false;

  // Local part: ≤ 64 chars, allowed chars, no leading/trailing dot, no consecutive dots
  if (local.length > 64) return false;
  const localPartPattern = /^(?!\.)(?!.*\.\.)[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+(?<!\.)$/;
  if (!localPartPattern.test(local)) return false;

  // Domain: labels 1–63 chars, alnum+hyphen, no leading/trailing hyphen
  const labels = domain.split(".");
  if (labels.length < 2) return false; // need at least one dot
  if (labels.some(l => l.length === 0 || l.length > 63)) return false;

  const labelPattern = /^(?!-)[A-Za-z0-9-]+(?<!-)$/;
  if (labels.some(l => !labelPattern.test(l))) return false;

  // TLD should contain at least one letter (rejects pure-numeric TLDs)
  const tld = labels[labels.length - 1];
  if (!/[A-Za-z]/.test(tld)) return false;

  return true;

}





export const emptyStringToUndefined = (v: unknown) =>
  v === null || (typeof v === "string" && v.trim() === "") ? undefined : v;

export const emptyFileListToUndefined = (v: unknown) => {
  if (typeof FileList !== "undefined" && v instanceof FileList && v.length === 0) {
    return undefined;
  }
  return v;
};

// optional string with min when present
export const optionalString = (min: number, max: number) =>
  z.preprocess(
    emptyStringToUndefined,
    z.string().min(min).max(max).optional()
  );


  // optional number when present; "" -> undefined
export const optionalNumber = (min: number, max: number) => z.preprocess(
  (v) => (v === "" || v === null ? undefined : v),
  z.coerce.number().min(min).max(max).optional()
);

// accept a non-empty FileList, or a URL string, or undefined
export const UrlString = z.string().url();
export const FileOrUrlOptional = z.preprocess(
  (v) => emptyStringToUndefined(emptyFileListToUndefined(v)),
  z.union([/* your */ FileListSchema, UrlString]).optional()
);


export const OptionalEnum = <T extends readonly [string, ...string[]]>(vals: T) =>
  z.preprocess(
    (v) => (v === "" || v == null ? undefined : v),
    z.enum(vals).optional()
  )

export function isZodIssueArray(v: unknown): v is z.ZodIssue[] {
  return Array.isArray(v) && v.every(
    (i) => i && typeof i === "object" && "message" in (i as never) && "code" in (i as never)
  );
}

export function toMessages(v: unknown): string[] {
  if (isZodIssueArray(v)) return v.map((i) => {return `${i.path}: ${i.message}`});
  if (typeof v === "string") return [v];
  if (v == null) return ["Unknown error"];
  try { return [JSON.stringify(v)]; } catch { return ["Unknown error"]; }
}

/**
 * Peel the wrappers a form field may carry — optional, nullable, default,
 * catch, readonly, and the pipe `z.preprocess()` builds — to reach the schema
 * that holds the checks. Zod 4 keeps `.refine()` on the schema itself, so
 * there is no ZodEffects layer to unwrap any more.
 */
function unwrapField(schema: z.ZodType): z.ZodType {
  let current: z.ZodType = schema;
  for (let depth = 0; depth < 32; depth++) {
    if (
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodDefault ||
      current instanceof z.ZodPrefault ||
      current instanceof z.ZodCatch ||
      current instanceof z.ZodReadonly
    ) {
      current = current._zod.def.innerType as z.ZodType;
    } else if (current instanceof z.ZodPipe) {
      // `z.preprocess(fn, schema)` is a pipe from a transform into the schema.
      const { in: input, out } = current._zod.def;
      current = (input instanceof z.ZodTransform ? out : input) as z.ZodType;
    } else {
      break;
    }
  }
  return current;
}

/**
 * The value of a number check, read from the check definitions: only an
 * explicit `.min()` / `.max()` / `.multipleOf()` (and their aliases) counts,
 * never the safe-integer range `.int()` implies, which `minValue` reports.
 */
function numberCheck(schema: z.ZodNumber, check: "greater_than" | "less_than" | "multiple_of"): number | undefined {
  for (const entry of schema._zod.def.checks ?? []) {
    const def = entry._zod.def as { check: string; value?: unknown };
    if (def.check === check && typeof def.value === "number") return def.value;
  }
  return undefined;
}

export function getMaxLength(schema: z.ZodType): number | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodString ? (base.maxLength ?? undefined) : undefined;
}

export function getMinLength(schema: z.ZodType): number | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodString ? (base.minLength ?? undefined) : undefined;
}

export function getMin(schema: z.ZodType): number | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodNumber ? numberCheck(base, "greater_than") : undefined;
}

export function getMax(schema: z.ZodType): number | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodNumber ? numberCheck(base, "less_than") : undefined;
}

export function getStep(schema: z.ZodType): number | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodNumber ? numberCheck(base, "multiple_of") : undefined;
}

export function getEnumValues(schema: z.ZodType): readonly string[] | undefined {
  const base = unwrapField(schema);
  if (base instanceof z.ZodEnum) return base.options.map(String);
  return undefined;
}

export function getSchemaForPath(root: z.ZodType, path: string): z.ZodType | undefined {
  // degree[0].degree_type -> ["degree", "0", "degree_type"]
  const parts = path
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".");

  let current: z.ZodType | undefined = root;

  for (const part of parts) {
    if (!current) return undefined;

    if (current instanceof z.ZodObject) {
      current = current.shape[part] as z.ZodType | undefined;
    } else if (current instanceof z.ZodArray) {
      // ignore numeric index; just go to element type
      current = current.element as z.ZodType;
    } else {
      return undefined;
    }
  }
  return current;
}

export function getMinDate(schema: z.ZodType): Date | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodDate && base.minDate ? new Date(base.minDate) : undefined;
}

export function getMaxDate(schema: z.ZodType): Date | undefined {
  const base = unwrapField(schema);
  return base instanceof z.ZodDate && base.maxDate ? new Date(base.maxDate) : undefined;
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const hasErrors = (errorObj: Record<string, any>): boolean => {
  return Object.keys(errorObj).length > 0;
};